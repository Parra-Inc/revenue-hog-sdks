package com.revenuehog.android

import android.content.Context
import org.json.JSONObject
import java.io.IOException

/**
 * Seam over Play Integrity so the enrollment state machine is testable on
 * the JVM. The real implementation is [PlayIntegrityService]; tests inject
 * a fake.
 */
internal interface IntegrityService {
    val isSupported: Boolean

    /**
     * A classic integrity token bound to [nonce]. Blocks, so it is never
     * called on the main thread. Throws [IntegrityError] for the failures
     * the state machine reacts to.
     */
    fun requestToken(nonce: String, cloudProjectNumber: Long): String
}

/**
 * Errors the state machine reacts to. [PlayIntegrityService] maps Google's
 * error codes onto these so nothing else references Play Integrity.
 */
internal class IntegrityError(val kind: Kind, message: String? = null) : Exception(message) {
    enum class Kind {
        /** Google or the network is temporarily failing. Retry with a fresh challenge. */
        TRANSIENT,

        /** This device cannot attest at all (no Play Store, outdated Play services). */
        UNSUPPORTED,

        /** Retrying now would not help. Try again next launch. */
        PERMANENT,
    }
}

/**
 * Why a request is going out without a device token. Sent as the value of
 * `X-RevenueHog-Unattested` so the server can label the write.
 */
internal enum class UnattestedReason(val wire: String) {
    PENDING("pending"),
    UNSUPPORTED("unsupported"),
    SIMULATOR("simulator"),
    ENROLL_FAILED("enroll-failed"),
}

/** How enrollment resolved for this session. */
internal sealed class AttestationOutcome {
    data class Enrolled(val deviceToken: String) : AttestationOutcome()

    data class Unattested(val reason: UnattestedReason) : AttestationOutcome()
}

/**
 * One-time Play Integrity enrollment: challenge, integrity token, device
 * token. Run once per install by [HogClient], off the SDK thread; every
 * outcome is final for the session and nothing is thrown to the caller.
 */
internal class Attestation(
    private val service: IntegrityService,
    private val transport: Transport,
    private val baseUrl: String,
    private val bundleId: String,
    private val installId: () -> String,
    private val store: KeyValueStore,
    private val log: Logger,
    private val isEmulator: Boolean,
    private val now: () -> Long,
    /** ms before retry n (0-indexed). Shared with [HogClient]. */
    private val backoffMs: (Int) -> Long,
    private val sleep: (Long) -> Unit,
) {
    private class ServerRejected(val status: Int, val path: String) : Exception("HTTP $status")

    /**
     * The outcome when it is already known without the network: a stored
     * token, an emulator, no Play Integrity, or a backoff still running.
     * Null means enrollment has to run. [HogClient] asks on its own thread
     * first, so an enrolled install never sends a request as `pending`.
     */
    fun settled(): AttestationOutcome? {
        store.get(KEY_DEVICE_TOKEN)?.let { return AttestationOutcome.Enrolled(it) }
        // Emulators never pass device integrity, so the API is not called.
        if (isEmulator) return unattested(UnattestedReason.SIMULATOR)
        if (!service.isSupported) return unattested(UnattestedReason.UNSUPPORTED)
        val until = store.get(KEY_BACKOFF_UNTIL)?.toLongOrNull()
        if (until != null && until > now()) {
            log.debug("enrollment backing off until $until")
            return unattested(UnattestedReason.ENROLL_FAILED)
        }
        return null
    }

    fun enroll(): AttestationOutcome {
        settled()?.let { return it }
        for (attempt in 0 until MAX_ATTEMPTS) {
            try {
                return attemptEnrollment()
            } catch (e: IntegrityError) {
                when (e.kind) {
                    IntegrityError.Kind.TRANSIENT -> {
                        log.warn("Play Integrity temporarily unavailable (${e.message}), retrying")
                        if (attempt < MAX_ATTEMPTS - 1) {
                            try {
                                sleep(backoffMs(attempt))
                            } catch (_: InterruptedException) {
                                Thread.currentThread().interrupt()
                                return unattested(UnattestedReason.ENROLL_FAILED)
                            }
                        }
                    }
                    IntegrityError.Kind.UNSUPPORTED -> {
                        log.info("Play Integrity is not available on this device (${e.message})")
                        return unattested(UnattestedReason.UNSUPPORTED)
                    }
                    IntegrityError.Kind.PERMANENT -> {
                        log.warn("enrollment failed (${e.message}), will retry next launch")
                        return unattested(UnattestedReason.ENROLL_FAILED)
                    }
                }
            } catch (e: ServerRejected) {
                if (e.status == 404 || e.status == 409) {
                    // App not connected to any org yet. Back off a day so a
                    // pre-launch install does not hammer the endpoint.
                    log.warn("${e.status} from enrollment, app not connected yet, backing off 24h")
                    store.put(KEY_BACKOFF_UNTIL, (now() + BACKOFF_MS).toString())
                } else if (e.status == 401 && e.path == Payloads.ATTEST_PATH) {
                    // The verdict did not pass (a debug or sideloaded build,
                    // a modified device). It will not pass on the next
                    // launch either, and every try spends a Play Integrity
                    // request from a limited daily quota.
                    log.warn("this build or device did not pass verification, backing off 24h")
                    store.put(KEY_BACKOFF_UNTIL, (now() + BACKOFF_MS).toString())
                } else {
                    log.warn("enrollment failed (${e.message}), will retry next launch")
                }
                return unattested(UnattestedReason.ENROLL_FAILED)
            } catch (t: Throwable) {
                log.warn("enrollment failed (${t.message}), will retry next launch")
                return unattested(UnattestedReason.ENROLL_FAILED)
            }
        }
        return unattested(UnattestedReason.ENROLL_FAILED)
    }

    /** A 401 means the server no longer accepts the token (see [HogClient]). */
    fun forgetDeviceToken() = store.put(KEY_DEVICE_TOKEN, null)

    private fun attemptEnrollment(): AttestationOutcome {
        // Challenges are single use, so every attempt fetches a fresh one.
        val answer = post(Payloads.ATTEST_CHALLENGE_PATH, "{}")
        val challenge = answer.optString("challenge")
        if (challenge.isEmpty()) throw IOException("no challenge in the response")
        val playIntegrity = answer.optJSONObject("playIntegrity")
        if (playIntegrity == null) {
            // The server has no Play Integrity set up for this app. Nothing
            // is persisted, so the next launch asks again.
            log.info("the server has no Play Integrity configured, running unattested")
            return unattested(UnattestedReason.UNSUPPORTED)
        }
        val projectNumber = playIntegrity.optString("cloudProjectNumber").toLongOrNull()
            ?: throw IOException("no cloud project number in the response")
        // The challenge is URL-safe base64 without padding, which is what
        // Play Integrity takes as a nonce, so it goes in verbatim.
        val integrityToken = service.requestToken(challenge, projectNumber)
        val body = Payloads.attest(bundleId, challenge, integrityToken, installId())
        val deviceToken = post(Payloads.ATTEST_PATH, body.toString()).optString("deviceToken")
        if (deviceToken.isEmpty()) throw IOException("no device token in the response")
        store.put(KEY_DEVICE_TOKEN, deviceToken)
        log.info("device enrolled")
        return AttestationOutcome.Enrolled(deviceToken)
    }

    private fun post(path: String, body: String): JSONObject {
        val response = transport.postForBody(
            baseUrl.trimEnd('/') + path,
            body,
            mapOf("Content-Type" to "application/json"),
            TIMEOUT_MS,
        )
        if (response.status !in 200..299) throw ServerRejected(response.status, path)
        return JSONObject(response.body)
    }

    private fun unattested(reason: UnattestedReason) = AttestationOutcome.Unattested(reason)

    companion object {
        /** In-session attempts when Play Integrity is temporarily failing. */
        const val MAX_ATTEMPTS = 3
        const val BACKOFF_MS = 24L * 60 * 60 * 1000
        private const val TIMEOUT_MS = 15_000

        /** Server-minted `dt_...` credential. It identifies the install, so `reset()` keeps it. */
        private const val KEY_DEVICE_TOKEN = "rh_device_token"

        /** Enrollment is not retried before this instant (epoch ms). */
        private const val KEY_BACKOFF_UNTIL = "rh_attest_backoff_until"
    }
}

/**
 * Stand-in for a host app that excludes the Play Integrity dependency.
 * [isSupported] is false, so enrollment resolves unattested immediately.
 */
internal object UnsupportedIntegrityService : IntegrityService {
    override val isSupported: Boolean get() = false

    override fun requestToken(nonce: String, cloudProjectNumber: Long): String =
        throw IntegrityError(IntegrityError.Kind.UNSUPPORTED)
}

internal object PlatformIntegrityService {
    /**
     * [PlayIntegrityService] is only loaded once the library is known to be
     * on the classpath: a host app may exclude the dependency, and loading
     * the class without it would fail to link.
     */
    fun make(context: Context): IntegrityService = try {
        Class.forName("com.google.android.play.core.integrity.IntegrityManagerFactory")
        PlayIntegrityService(context)
    } catch (_: Throwable) {
        // ClassNotFoundException, or a LinkageError from a partial library
        UnsupportedIntegrityService
    }
}

/**
 * Cheap detection from `android.os.Build` values. An emulator, or the machine
 * Google Play opens every upload on: that one calls itself "OnePlus8Pro", while
 * the real phone reports IN2020, IN2021, IN2023 or IN2025.
 */
internal object Emulator {
    fun matches(fingerprint: String?, hardware: String?, model: String?): Boolean {
        val print = fingerprint.orEmpty().lowercase()
        val board = hardware.orEmpty().lowercase()
        val name = model.orEmpty().lowercase()
        return print.startsWith("generic") ||
            print.contains("sdk_gphone") ||
            board.contains("goldfish") ||
            board.contains("ranchu") ||
            name.contains("sdk_gphone") ||
            name.contains("emulator") ||
            name.contains("android sdk built for") ||
            name == "oneplus8pro"
    }
}

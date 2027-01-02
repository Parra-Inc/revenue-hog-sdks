package com.revenuehog.android

import com.revenuehog.android.messages.MessageFiles
import org.json.JSONObject
import java.io.IOException

/**
 * Ends a client for good. From then on nothing of it goes out and nothing is
 * written down, also by work that was in the middle of something.
 */
internal class StopSwitch {
    @get:Synchronized
    var isStopped = false
        private set

    /** Waits for a write under way, so whoever erases afterwards gets it too. */
    @Synchronized
    fun stop() {
        isStopped = true
    }

    /** Null once it was stopped. */
    @Synchronized
    fun <T> unlessStopped(work: () -> T): T? = if (isStopped) null else work()
}

/** Sends until the switch is used. */
internal class StoppableTransport(private val inner: Transport, private val stopSwitch: StopSwitch) : Transport {
    private fun check() {
        if (stopSwitch.isStopped) throw IOException("the SDK was stopped")
    }

    override fun post(url: String, body: String, headers: Map<String, String>): Int {
        check()
        return inner.post(url, body, headers)
    }

    override fun postForBody(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
    ): TransportResponse {
        check()
        return inner.postForBody(url, body, headers, timeoutMs)
    }

    override fun get(url: String, headers: Map<String, String>): TransportResponse {
        check()
        return inner.get(url, headers)
    }
}

/** Keeps things until the switch is used, and is empty after that. */
internal class StoppableStore(private val inner: KeyValueStore, private val stopSwitch: StopSwitch) : KeyValueStore {
    override fun get(key: String): String? = stopSwitch.unlessStopped { inner.get(key) }

    override fun put(key: String, value: String?) {
        stopSwitch.unlessStopped { inner.put(key, value) }
    }
}

/** A store that can be emptied. */
internal interface ErasableStore : KeyValueStore {
    fun eraseAllBut(keys: Set<String>)
}

/**
 * An install that is not tracked: what an earlier client left on the device
 * goes, and the server hears once that there is such an install. It hears
 * nothing about it, and not why.
 */
internal class UntrackedInstall(
    private val baseUrl: String,
    private val bundleId: String,
    private val store: ErasableStore,
    private val messages: MessageFiles,
    private val log: Logger,
    transport: Transport = HttpUrlConnectionTransport(),
) {
    private val transport = SdkHeaderTransport(transport)

    /**
     * Takes everything off the device that the SDK keeps, except that the app
     * switched automatic events off, and that the server knows of this install.
     */
    fun erase() {
        store.eraseAllBut(setOf(AutomaticGate.KEY_SWITCHED_OFF, KEY_SENT))
        messages.erase()
    }

    /** One attempt. After a failure the next launch tries again. Never throws. */
    fun report() {
        if (store.get(KEY_SENT) != null) return
        try {
            val body = JSONObject().put("bundleId", bundleId).put("platform", "android").toString()
            val status = transport.post(baseUrl.trimEnd('/') + PATH, body, HEADERS)
            if (status in 200..299) {
                store.put(KEY_SENT, "1")
            } else {
                log.debug("the count of untracked installs answered $status, the next launch tries again")
            }
        } catch (t: Throwable) {
            log.debug("the count of untracked installs was not reached, the next launch tries again")
        }
    }

    companion object {
        const val PATH = "/api/sdk/v1/untracked"
        const val KEY_SENT = "rh_untracked_sent"

        /**
         * The system would put in its own version and the model of the device.
         * Saying something else is the only way to leave them out.
         */
        private val HEADERS = mapOf("Content-Type" to "application/json", "User-Agent" to "RevenueHog")
    }
}

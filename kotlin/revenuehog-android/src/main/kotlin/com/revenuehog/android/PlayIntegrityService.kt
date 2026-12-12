package com.revenuehog.android

import android.content.Context
import com.google.android.gms.tasks.Tasks
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityServiceException
import com.google.android.play.core.integrity.IntegrityTokenRequest
import com.google.android.play.core.integrity.model.IntegrityErrorCode
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The real thing: a classic Play Integrity request. This is the ONLY class
 * that references the Play Integrity library, and it is only loaded after
 * [PlatformIntegrityService] has found the library on the classpath.
 * Google's error codes are mapped so the state machine stays free of it.
 */
internal class PlayIntegrityService(context: Context) : IntegrityService {
    private val context = context.applicationContext

    override val isSupported: Boolean get() = true

    override fun requestToken(nonce: String, cloudProjectNumber: Long): String = try {
        val request = IntegrityTokenRequest.builder()
            .setNonce(nonce)
            .setCloudProjectNumber(cloudProjectNumber)
            .build()
        val task = IntegrityManagerFactory.create(context).requestIntegrityToken(request)
        // Enrollment runs on its own background thread, so blocking is fine
        // here (Tasks.await refuses to run on the main thread).
        Tasks.await(task, TIMEOUT_SECONDS, TimeUnit.SECONDS).token()
    } catch (e: ExecutionException) {
        throw mapped(e.cause ?: e)
    } catch (e: IntegrityServiceException) {
        throw mapped(e)
    } catch (e: TimeoutException) {
        throw IntegrityError(IntegrityError.Kind.TRANSIENT, "timed out")
    } catch (e: LinkageError) {
        throw IntegrityError(IntegrityError.Kind.UNSUPPORTED, "library not linked")
    }

    private fun mapped(error: Throwable): Throwable {
        val code = (error as? IntegrityServiceException)?.errorCode ?: return error
        return IntegrityError(kindFor(code), "Play Integrity error $code")
    }

    companion object {
        private const val TIMEOUT_SECONDS = 20L

        /** What the state machine does about a classic `IntegrityErrorCode`. */
        fun kindFor(errorCode: Int): IntegrityError.Kind = when (errorCode) {
            IntegrityErrorCode.NETWORK_ERROR,
            IntegrityErrorCode.TOO_MANY_REQUESTS,
            IntegrityErrorCode.GOOGLE_SERVER_UNAVAILABLE,
            IntegrityErrorCode.CLIENT_TRANSIENT_ERROR,
            IntegrityErrorCode.INTERNAL_ERROR,
            -> IntegrityError.Kind.TRANSIENT
            IntegrityErrorCode.API_NOT_AVAILABLE,
            IntegrityErrorCode.PLAY_STORE_NOT_FOUND,
            IntegrityErrorCode.PLAY_SERVICES_NOT_FOUND,
            IntegrityErrorCode.PLAY_STORE_VERSION_OUTDATED,
            IntegrityErrorCode.PLAY_SERVICES_VERSION_OUTDATED,
            -> IntegrityError.Kind.UNSUPPORTED
            else -> IntegrityError.Kind.PERMANENT
        }
    }
}

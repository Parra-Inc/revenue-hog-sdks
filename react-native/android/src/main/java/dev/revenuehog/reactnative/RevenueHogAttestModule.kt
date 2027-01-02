package dev.revenuehog.reactnative

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.module.annotations.ReactModule
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityServiceException
import com.google.android.play.core.integrity.IntegrityTokenRequest
import com.google.android.play.core.integrity.model.IntegrityErrorCode
import dev.revenuehog.reactnative.capture.GuestAccounts
import java.util.concurrent.Executors

/**
 * Play Integrity primitives for the SDK. The enrollment protocol lives in
 * TypeScript (src/attestation.ts), where it is tested without a device.
 * Rejections carry a stable code (`transient`, `unsupported`, `failed`) so
 * that state machine can react.
 */
@ReactModule(name = RevenueHogAttestModule.NAME)
class RevenueHogAttestModule(reactContext: ReactApplicationContext) :
    NativeRevenueHogAttestSpec(reactContext) {

  override fun getName(): String = NAME

  @ReactMethod
  override fun isSupported(promise: Promise) {
    promise.resolve(playIntegrityPresent())
  }

  @ReactMethod
  override fun isSimulator(promise: Promise) {
    promise.resolve(isEmulator(Build.FINGERPRINT, Build.HARDWARE, Build.MODEL))
  }

  @ReactMethod
  override fun generateKey(promise: Promise) {
    promise.reject(UNSUPPORTED, "App Attest is iOS only.")
  }

  @ReactMethod
  override fun attestKey(keyId: String, challenge: String, promise: Promise) {
    promise.reject(UNSUPPORTED, "App Attest is iOS only.")
  }

  @ReactMethod
  override fun requestIntegrityToken(nonce: String, cloudProjectNumber: String, promise: Promise) {
    if (!playIntegrityPresent()) {
      promise.reject(UNSUPPORTED, "Play Integrity is not linked into this app.")
      return
    }
    try {
      PlayIntegrity.requestToken(
          reactApplicationContext.applicationContext, nonce, cloudProjectNumber.toLong(), promise)
    } catch (error: Throwable) {
      // A project number that is not a number, or a library that only half links.
      promise.reject(if (error is LinkageError) UNSUPPORTED else FAILED, error.toString(), error)
    }
  }

  /**
   * Device and app context for the daily open ping. Mirrors the Kotlin SDK
   * (kotlin/.../SdkContext.kt). Every field is best-effort and left out when
   * unknown. Storefront is iOS only: Play needs the Billing library for it.
   */
  @ReactMethod
  override fun getDeviceContext(promise: Promise) {
    val app = reactApplicationContext.applicationContext
    val out = Arguments.createMap()
    for ((key, value) in DeviceContext.read(app)) out.putString(key, value)
    promise.resolve(out)
  }

  /**
   * Why this launch looks like a test, or `""` for an ordinary one.
   * Synchronous: configure() has to know before its first request. The
   * answer is weighed in src/automatedRun.ts.
   */
  @ReactMethod(isBlockingSynchronousMethod = true)
  override fun automatedRun(): String =
      try {
        AutomatedRun.reason(AutomatedRun.liveSignals(reactApplicationContext.applicationContext))
      } catch (_: Throwable) {
        ""
      }

  /** Watches the system for automatic events. See src/capture.ts. */
  private val automaticEvents by lazy {
    (reactApplicationContext.applicationContext as? Application)?.let {
      AutomaticEvents(it, { reactApplicationContext.currentActivity }, ::emit)
    }
  }

  /** React Native's activity keeps new intents from AndroidX's listeners, and tells its own. */
  private val newIntents = object : BaseActivityEventListener() {
    override fun onNewIntent(intent: Intent) = quietly {
      automaticEvents?.newIntent(reactApplicationContext.currentActivity, intent)
    }
  }

  @ReactMethod
  override fun automaticEventsSupported(promise: Promise) {
    promise.resolve(true)
  }

  /** Nothing is wrapped on Android, so [methodWrapping] changes nothing. */
  @ReactMethod
  override fun startAutomaticEvents(
      names: ReadableArray,
      methodWrapping: Boolean,
      statuses: String,
  ) = quietly {
    reactApplicationContext.addActivityEventListener(newIntents)
    automaticEvents?.start(names.toArrayList().filterIsInstance<String>(), statuses)
  }

  @ReactMethod
  override fun stopAutomaticEvents() = quietly {
    reactApplicationContext.removeActivityEventListener(newIntents)
    automaticEvents?.stop()
  }

  @ReactMethod
  override fun reviewPromptRequested() = quietly { automaticEvents?.reviewPromptRequested() }

  @ReactMethod
  override fun configured(at: Double) = quietly { automaticEvents?.configured(at.toLong()) }

  /** Only iOS sees which links an app opens. */
  @ReactMethod
  override fun setOwnPages(pages: ReadableArray) {}

  @ReactMethod(isBlockingSynchronousMethod = true)
  override fun isReload(): Boolean = automaticEvents?.isReload == true

  /** Only iOS is asked. Here the links are read by [AutomaticEvents], which finds out by itself. */
  @ReactMethod(isBlockingSynchronousMethod = true)
  override fun isBrowser(): Boolean = false

  @ReactMethod
  override fun isGuestAccount(userId: String, promise: Promise) {
    promise.resolve(GuestAccounts.isGuest(userId))
  }

  @ReactMethod
  override fun messageKeys(promise: Promise) = withKeys(promise) { read() }

  @ReactMethod
  override fun keepMessageKeys(text: String, promise: Promise) = withKeys(promise) {
    keep(text)
    null
  }

  @ReactMethod
  override fun newMessageKey(promise: Promise) = withKeys(promise) { MessageKeys.random() }

  /** The Keystore takes its time, and every other module waits for the thread of this call. */
  private fun withKeys(promise: Promise, work: MessageKeys.() -> String?) {
    keyThread.execute {
      try {
        promise.resolve(MessageKeys.of(reactApplicationContext.applicationContext).work())
      } catch (error: Throwable) {
        promise.reject(FAILED, error.toString(), error)
      }
    }
  }

  /** JavaScript is reloaded, or React Native goes away. */
  override fun invalidate() {
    stopAutomaticEvents()
    super.invalidate()
  }

  /** Reaches JavaScript's `DeviceEventEmitter` on the old and the new architecture. */
  private fun emit(event: String, payload: Any) = quietly {
    if (reactApplicationContext.hasActiveReactInstance()) {
      @Suppress("UNCHECKED_CAST")
      val body = if (payload is Map<*, *>) Arguments.makeNativeMap(payload as Map<String, Any>) else payload
      reactApplicationContext.emitDeviceEvent(event, body)
    }
  }

  /** Nothing about automatic events may ever reach the app. */
  private inline fun quietly(work: () -> Unit) {
    try {
      work()
    } catch (_: Throwable) {}
  }

  companion object {
    const val NAME = "RevenueHogAttest"
    internal const val TRANSIENT = "transient"
    internal const val UNSUPPORTED = "unsupported"
    internal const val FAILED = "failed"

    /** One after the other, also for a module that JavaScript has just reloaded. */
    private val keyThread by lazy { Executors.newSingleThreadExecutor() }

    /** A host app may exclude the dependency; nothing below touches it before this says yes. */
    internal fun playIntegrityPresent(): Boolean =
        try {
          Class.forName("com.google.android.play.core.integrity.IntegrityManagerFactory")
          true
        } catch (_: Throwable) {
          false
        }

    /**
     * Cheap detection from `android.os.Build` values. An emulator, or the machine Google Play
     * opens every upload on: that one calls itself "OnePlus8Pro", while the real phone reports
     * IN2020, IN2021, IN2023 or IN2025. The Kotlin SDK has the same (Attestation.kt).
     */
    internal fun isEmulator(fingerprint: String?, hardware: String?, model: String?): Boolean {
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
}

/**
 * The only code that calls into the Play Integrity library, kept apart so
 * the module still loads in an app that excluded it.
 */
private object PlayIntegrity {
  /** The classic API: one token per request, bound to the server's nonce. */
  fun requestToken(context: Context, nonce: String, cloudProjectNumber: Long, promise: Promise) {
    val request =
        IntegrityTokenRequest.builder()
            .setNonce(nonce)
            .setCloudProjectNumber(cloudProjectNumber)
            .build()
    IntegrityManagerFactory.create(context)
        .requestIntegrityToken(request)
        .addOnSuccessListener { response -> promise.resolve(response.token()) }
        .addOnFailureListener { error ->
          promise.reject(codeFor(error), error.toString(), error)
        }
  }

  /** What the state machine should do about a classic `IntegrityErrorCode`. */
  private fun codeFor(error: Throwable): String =
      when ((error as? IntegrityServiceException)?.errorCode) {
        IntegrityErrorCode.NETWORK_ERROR,
        IntegrityErrorCode.TOO_MANY_REQUESTS,
        IntegrityErrorCode.GOOGLE_SERVER_UNAVAILABLE,
        IntegrityErrorCode.CLIENT_TRANSIENT_ERROR,
        IntegrityErrorCode.INTERNAL_ERROR -> RevenueHogAttestModule.TRANSIENT
        IntegrityErrorCode.API_NOT_AVAILABLE,
        IntegrityErrorCode.PLAY_STORE_NOT_FOUND,
        IntegrityErrorCode.PLAY_SERVICES_NOT_FOUND,
        IntegrityErrorCode.PLAY_STORE_VERSION_OUTDATED,
        IntegrityErrorCode.PLAY_SERVICES_VERSION_OUTDATED -> RevenueHogAttestModule.UNSUPPORTED
        else -> RevenueHogAttestModule.FAILED
      }
}

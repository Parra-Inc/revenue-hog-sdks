package com.revenuehog.android

import com.revenuehog.android.capture.ShortLink
import org.json.JSONArray
import org.json.JSONObject

/**
 * Device context sent with identify. Nothing here is an identifier — no
 * advertising id, no fingerprinting. Just enough for a customer profile.
 */
data class DeviceInfo(
    val bundleId: String,
    val platform: String = "android",
    val osVersion: String? = null,
    val deviceModel: String? = null,
    val locale: String? = null,
    /** versionName, sent with feedback and the daily open ping. */
    val appVersion: String? = null,
    /**
     * True for a debuggable build. Paywall fetches and the daily open ping
     * then declare a non-production environment, so `forceVariant` previews
     * work and dev traffic stays out of experiment results and user counts.
     */
    val debuggable: Boolean = false,
    /** versionCode (longVersionCode), so builds sharing a versionName can be told apart. */
    val buildNumber: String? = null,
    /** `phone`, `tablet`, `foldable`, `desktop`, `tv` or `watch`. */
    val deviceClass: String? = null,
    /** The installer's package name ("com.android.vending"), or `sideload`. */
    val installSource: String? = null,
)

/** Builds the JSON bodies for the SDK's endpoints. Null fields are omitted. */
internal object Payloads {
    const val IDENTIFY_PATH = "/api/sdk/v1/identify"
    const val ATTRIBUTE_PATH = "/api/sdk/v1/attribute"
    const val PAYWALL_PATH = "/api/sdk/v1/paywall"
    const val IMPRESSION_PATH = "/api/sdk/v1/paywall/impression"
    const val OPEN_PATH = "/api/sdk/v1/open"
    const val CHURN_SURVEY_PATH = "/api/sdk/v1/churn-survey"
    const val CHURN_RESPONSE_PATH = "/api/sdk/v1/churn-survey/response"
    const val EVENTS_PATH = "/api/sdk/v1/events"
    const val FEEDBACK_PATH = "/api/sdk/v1/feedback"
    const val PROPERTIES_PATH = "/api/sdk/v1/properties"
    const val LINK_DOMAINS_PATH = "/api/sdk/v1/links"
    const val LINK_TAP_PATH = "/api/sdk/v1/links/open"
    const val ATTEST_CHALLENGE_PATH = "/api/sdk/v1/attest/challenge"
    const val ATTEST_PATH = "/api/sdk/v1/attest"

    /**
     * The enrollment exchange: the Play Integrity token Google issued for
     * [challenge], which the server verifies before minting a device token.
     */
    fun attest(
        bundleId: String,
        challenge: String,
        integrityToken: String,
        installId: String,
    ): JSONObject = JSONObject()
        .put("platform", "android")
        .put("bundleId", bundleId)
        .put("challenge", challenge)
        .put("integrityToken", integrityToken)
        .put("installId", installId)

    fun paywall(
        appUserId: String,
        bundleId: String,
        installId: String,
        entitlement: String,
        forceVariant: String? = null,
        environment: String? = null,
    ): JSONObject {
        val json = JSONObject()
            .put("appUserId", appUserId)
            .put("bundleId", bundleId)
            .put("installId", installId)
            .put("entitlement", entitlement)
            // Tells the server to resolve the Google Play app, not an App
            // Store app that shares the package name.
            .put("platform", "android")
        forceVariant?.let { json.put("forceVariant", it) }
        environment?.let { json.put("environment", it) }
        return json
    }

    fun impression(
        bundleId: String,
        installId: String,
        experimentId: String,
        renderedSkus: List<String>,
    ): JSONObject = JSONObject()
        .put("bundleId", bundleId)
        .put("installId", installId)
        .put("experimentId", experimentId)
        .put("platform", "android")
        .put("renderedSkus", org.json.JSONArray(renderedSkus.take(50)))

    /**
     * [installId] is the one that paywall requests carry. By it the server finds
     * the ad install of a user and of a purchase.
     */
    fun identify(
        appUserId: String,
        device: DeviceInfo,
        attributes: Map<String, String>? = null,
        userHash: String? = null,
        installId: String? = null,
    ): JSONObject {
        val json = JSONObject()
            .put("appUserId", appUserId)
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            // Both leave the key out when there is none.
            .put("userHash", userHash)
            .put("installId", installId)
        device.osVersion?.let { json.put("osVersion", it) }
        device.deviceModel?.let { json.put("deviceModel", it) }
        device.locale?.let { json.put("locale", it) }
        if (attributes != null) {
            val attrs = JSONObject()
            for ((key, value) in attributes) attrs.put(key, value)
            json.put("attributes", attrs)
        }
        return json
    }

    /**
     * The daily open ping: the identify body plus what the active-user
     * counts need. `appVersion` splits users by version; `environment` keeps
     * debug builds out of production counts. Play has no store environment
     * to read, so a release build says nothing rather than claim Production.
     * The rest is device and app context for the dashboard's audience
     * breakdowns; unknown values are omitted.
     */
    fun open(
        appUserId: String,
        device: DeviceInfo,
        context: OpenContext = OpenContext(),
        installId: String? = null,
    ): JSONObject {
        val json = identify(appUserId, device, installId = installId)
        device.appVersion?.let { json.put("appVersion", it) }
        if (device.debuggable) json.put("environment", "Sandbox")
        ContextMappers.nonEmpty(device.buildNumber)?.let { json.put("buildNumber", it) }
        ContextMappers.nonEmpty(context.timeZone)?.let { json.put("timeZone", it) }
        ContextMappers.nonEmpty(context.appLanguage)?.let { json.put("appLanguage", it) }
        ContextMappers.nonEmpty(context.pushPermission)?.let { json.put("pushPermission", it) }
        ContextMappers.nonEmpty(device.deviceClass)?.let { json.put("deviceClass", it) }
        ContextMappers.nonEmpty(device.installSource)?.let { json.put("installSource", it) }
        return json
    }

    /**
     * A batch of events, with the session totals that wait to be sent. Says
     * as little about a release build as [open] does.
     */
    fun events(
        device: DeviceInfo,
        events: List<JSONObject>,
        sessions: List<SessionTotals> = emptyList(),
    ): JSONObject {
        val json = JSONObject()
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            .put("events", JSONArray(events))
        if (device.debuggable) json.put("environment", "Sandbox")
        if (sessions.isNotEmpty()) json.put("sessions", JSONArray(sessions.map { it.toJson() }))
        return json
    }

    /**
     * A tap on one of the app's own short links. It does not say who it was,
     * and the server counts it once, however often it hears of [id].
     */
    fun linkTap(device: DeviceInfo, link: ShortLink, id: String, openedAt: String): JSONObject {
        val json = JSONObject()
            .put("bundleId", device.bundleId)
            .put("platform", device.platform)
            .put("host", link.host)
            .put("key", link.key)
            .put("id", id)
            .put("openedAt", openedAt)
        link.clickId?.let { json.put("clickId", it) }
        if (device.debuggable) json.put("environment", "Sandbox")
        ContextMappers.nonEmpty(device.installSource)?.let { json.put("installSource", it) }
        ContextMappers.nonEmpty(device.deviceModel)?.let { json.put("deviceModel", it) }
        return json
    }

    fun attribute(
        appUserId: String,
        bundleId: String,
        originalTransactionId: String,
        productId: String? = null,
        installId: String? = null,
    ): JSONObject {
        val json = JSONObject()
            .put("appUserId", appUserId)
            .put("bundleId", bundleId)
            // Tells the server the id is a Play purchase token, so it links the
            // purchase to the Google Play app's subscription lineage.
            .put("platform", "android")
            .put("originalTransactionId", originalTransactionId)
            .put("installId", installId)
        productId?.let { json.put("productId", it) }
        return json
    }
}

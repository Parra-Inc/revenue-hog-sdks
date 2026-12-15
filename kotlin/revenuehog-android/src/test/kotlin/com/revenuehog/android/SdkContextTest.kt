package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SdkContextTest {
    private val fullDevice = DeviceInfo(
        bundleId = "com.example.app",
        osVersion = "14",
        deviceModel = "Pixel 8",
        locale = "en_US",
        appVersion = "2.1.0",
        buildNumber = "79",
        deviceClass = "foldable",
        installSource = "com.android.vending",
    )

    private fun openBody(transport: FakeTransport): JSONObject =
        transport.requests.first { it.url.endsWith(Payloads.OPEN_PATH) }.json

    // ── header ──────────────────────────────────────────────────────────────

    @Test
    fun `the header names the android sdk and its gradle version`() {
        assertEquals("android/${BuildConfig.SDK_VERSION}", SdkInfo.HEADER_VALUE)
        assertEquals("0.10.0", RevenueHog.sdkVersion)
    }

    @Test
    fun `every request carries the sdk header`() {
        val transport = FakeTransport().apply { getBodies.add("{}") }
        val client = TestSupport.makeClient(transport)
        client.sendDailyOpen()
        client.identify("user_1")
        client.churnSurvey(automatic = false) { }
        assertTrue(transport.requests.size >= 3)
        for (request in transport.requests) {
            assertEquals(request.url, "android/0.10.0", request.headers["X-RevenueHog-SDK"])
        }
    }

    @Test
    fun `attestation requests carry the sdk header`() {
        val transport = FakeTransport().apply {
            bodies.add(JSONObject().put("challenge", "BwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSY")
                .put("playIntegrity", JSONObject().put("cloudProjectNumber", "123456789012")).toString())
            bodies.add(JSONObject().put("deviceToken", "dt_abc").toString())
        }
        val client = TestSupport.makeClient(transport, integrity = FakeIntegrityService())
        client.identify("user_1")
        val attest = transport.requests.filter { it.url.contains("/attest") }
        assertEquals(2, attest.size)
        assertTrue(attest.all { it.headers["X-RevenueHog-SDK"] == "android/0.10.0" })
    }

    // ── open ping ───────────────────────────────────────────────────────────

    @Test
    fun `the open ping carries the new fields`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(
            transport,
            device = fullDevice,
            openContext = { OpenContext("Europe/Berlin", "de-DE", "denied") },
        )
        client.sendDailyOpen()
        val body = openBody(transport)
        assertEquals("79", body.getString("buildNumber"))
        assertEquals("Europe/Berlin", body.getString("timeZone"))
        assertEquals("de-DE", body.getString("appLanguage"))
        assertEquals("denied", body.getString("pushPermission"))
        assertEquals("foldable", body.getString("deviceClass"))
        assertEquals("com.android.vending", body.getString("installSource"))
        assertFalse(body.has("storefront"))
        assertFalse(body.has("framework"))
    }

    @Test
    fun `the open ping omits unknown and blank fields`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(
            transport,
            openContext = { OpenContext(timeZone = " ", appLanguage = null, pushPermission = "") },
        )
        client.sendDailyOpen()
        val body = openBody(transport)
        for (key in listOf("buildNumber", "storefront", "timeZone", "appLanguage", "pushPermission", "deviceClass", "installSource", "framework")) {
            assertFalse(key, body.has(key))
        }
        assertEquals("2.1.0", body.getString("appVersion"))
    }

    @Test
    fun `a context read that throws still sends the ping`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, device = fullDevice, openContext = { throw IllegalStateException("boom") })
        client.sendDailyOpen()
        val body = openBody(transport)
        assertEquals("79", body.getString("buildNumber"))
        assertFalse(body.has("timeZone"))
    }

    // ── mappers ─────────────────────────────────────────────────────────────

    @Test
    fun `device class rules`() {
        fun cls(watch: Boolean = false, tv: Boolean = false, chromeOs: Boolean = false, hinge: Boolean = false, sw: Int = 411) =
            ContextMappers.deviceClass(watch, tv, chromeOs, hinge, sw)
        assertEquals("phone", cls())
        assertEquals("tablet", cls(sw = 600))
        assertEquals("phone", cls(sw = 599))
        assertEquals("foldable", cls(hinge = true, sw = 673))
        assertEquals("desktop", cls(chromeOs = true, hinge = true, sw = 800))
        assertEquals("tv", cls(tv = true, sw = 960))
        assertEquals("watch", cls(watch = true, sw = 200))
    }

    @Test
    fun `install source mapping`() {
        assertEquals("com.android.vending", ContextMappers.installSource("com.android.vending"))
        assertEquals("com.amazon.venezia", ContextMappers.installSource("com.amazon.venezia"))
        assertEquals("sideload", ContextMappers.installSource(null))
        assertEquals("sideload", ContextMappers.installSource(" "))
    }

    @Test
    fun `push permission mapping`() {
        assertEquals("authorized", ContextMappers.pushPermission(true))
        assertEquals("denied", ContextMappers.pushPermission(false))
        assertNull(ContextMappers.pushPermission(null))
    }
}

package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Enrollment state machine, driven end to end through [HogClient] with a
 * fake IntegrityService and a scripted transport. The challenges are 43
 * characters of base64url, as the server sends them.
 */
class AttestationTest {
    private val first = "BwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSY"
    private val second = "KCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4_QEFCQ0RFRkc"
    private val third = "UFFSU1RVVldYWVpbXF1eX2BhYmNkZWZnaGlqa2xtbm8"

    /** Enrollment on its own thread, as in production. */
    private val background = Executor { Thread(it).apply { isDaemon = true }.start() }

    private fun challengeResponse(challenge: String = first, project: String? = "123456789012"): String {
        val json = JSONObject().put("challenge", challenge)
        project?.let { json.put("playIntegrity", JSONObject().put("cloudProjectNumber", it)) }
        return json.toString()
    }

    private fun tokenResponse(token: String = "dt_new") =
        JSONObject().put("deviceToken", token).toString()

    private fun enrolledStore(token: String = "dt_old") =
        MemoryStore().apply { put("rh_device_token", token) }

    private fun paths(transport: FakeTransport) =
        transport.requests.map { it.url.removePrefix("https://example.test").substringBefore('?') }

    private fun challenges(transport: FakeTransport) =
        paths(transport).count { it == Payloads.ATTEST_CHALLENGE_PATH }

    // ── happy path ──────────────────────────────────────────────────────────

    @Test
    fun `enrolls then sends authorized requests`() {
        val store = MemoryStore()
        val integrity = FakeIntegrityService()
        val transport = FakeTransport().apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_abc"))
        }
        val client = TestSupport.makeClient(transport, store, integrity = integrity)

        client.identify("user_42")
        client.setAttributes(mapOf("plan" to "pro"))

        assertEquals(
            listOf(
                "/api/sdk/v1/attest/challenge",
                "/api/sdk/v1/attest",
                "/api/sdk/v1/identify",
                "/api/sdk/v1/identify",
            ),
            paths(transport),
        )
        val challenge = transport.requests[0]
        assertEquals("{}", challenge.body)
        assertEquals("application/json", challenge.headers["Content-Type"])
        val attest = transport.requests[1].json
        assertEquals("android", attest.getString("platform"))
        assertEquals("com.example.app", attest.getString("bundleId"))
        assertEquals(first, attest.getString("challenge"))
        assertEquals(FakeIntegrityService.TOKEN, attest.getString("integrityToken"))
        assertEquals(client.installId(), attest.getString("installId"))
        // the nonce is the challenge verbatim, with the server's project number
        assertEquals(listOf(first to 123456789012L), integrity.calls)
        for (request in transport.requests.drop(2)) {
            assertEquals("Bearer dt_abc", request.headers["Authorization"])
            assertNull(request.headers["X-RevenueHog-Unattested"])
        }
        assertEquals("dt_abc", store.get("rh_device_token"))
    }

    @Test
    fun `a stored token skips enrollment entirely`() {
        val integrity = FakeIntegrityService()
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, enrolledStore("dt_kept"), integrity = integrity)

        client.identify("user_42")

        assertEquals(listOf("/api/sdk/v1/identify"), paths(transport))
        assertEquals("Bearer dt_kept", transport.requests[0].headers["Authorization"])
        assertTrue(integrity.calls.isEmpty())
    }

    @Test
    fun `reset keeps the device token`() {
        val store = enrolledStore("dt_kept")
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

        client.reset()
        client.setAttributes(mapOf("a" to "b"))

        assertEquals("dt_kept", store.get("rh_device_token"))
        assertEquals("Bearer dt_kept", transport.requests.last().headers["Authorization"])
    }

    @Test
    fun `the churn survey fetch carries the token too`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, enrolledStore("dt_kept"))

        client.churnSurvey(automatic = false) { }

        assertEquals("Bearer dt_kept", transport.requests.single().headers["Authorization"])
    }

    // ── unattested sessions ─────────────────────────────────────────────────

    @Test
    fun `a challenge without playIntegrity resolves unsupported and persists nothing`() {
        val store = MemoryStore()
        val integrity = FakeIntegrityService()
        val transport = FakeTransport().apply { bodies.add(challengeResponse(project = null)) }
        val client = TestSupport.makeClient(transport, store, integrity = integrity)

        client.identify("u")
        client.setAttributes(mapOf("a" to "b"))

        // one challenge for the session, then nothing more
        assertEquals(
            listOf("/api/sdk/v1/attest/challenge", "/api/sdk/v1/identify", "/api/sdk/v1/identify"),
            paths(transport),
        )
        for (request in transport.requests.drop(1)) {
            assertNull(request.headers["Authorization"])
            assertEquals("unsupported", request.headers["X-RevenueHog-Unattested"])
        }
        assertTrue(integrity.calls.isEmpty())
        assertNull(store.get("rh_device_token"))
        assertNull(store.get("rh_attest_backoff_until"))
    }

    @Test
    fun `an emulator resolves simulator with no network call`() {
        val integrity = FakeIntegrityService()
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, integrity = integrity, isEmulator = true)

        client.identify("u")

        assertEquals(listOf("/api/sdk/v1/identify"), paths(transport))
        assertNull(transport.requests[0].headers["Authorization"])
        assertEquals("simulator", transport.requests[0].headers["X-RevenueHog-Unattested"])
        assertTrue(integrity.calls.isEmpty())
    }

    @Test
    fun `no Play Integrity library sends the unsupported header`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, integrity = UnsupportedIntegrityService)

        client.identify("u")

        assertEquals(listOf("/api/sdk/v1/identify"), paths(transport))
        assertNull(transport.requests[0].headers["Authorization"])
        assertEquals("unsupported", transport.requests[0].headers["X-RevenueHog-Unattested"])
    }

    // ── Play Integrity errors ───────────────────────────────────────────────

    @Test
    fun `a transient integrity error retries with a fresh challenge then succeeds`() {
        val integrity = FakeIntegrityService().apply {
            failures.add(IntegrityError(IntegrityError.Kind.TRANSIENT))
        }
        val transport = FakeTransport().apply {
            bodies.add(challengeResponse(first))
            bodies.add(challengeResponse(second))
            bodies.add(tokenResponse("dt_ok"))
        }
        val client = TestSupport.makeClient(transport, integrity = integrity)

        client.identify("u")

        assertEquals(
            listOf(
                "/api/sdk/v1/attest/challenge",
                "/api/sdk/v1/attest/challenge",
                "/api/sdk/v1/attest",
                "/api/sdk/v1/identify",
            ),
            paths(transport),
        )
        assertEquals(listOf(first, second), integrity.calls.map { it.first })
        assertEquals(second, transport.requests[2].json.getString("challenge"))
        assertEquals("Bearer dt_ok", transport.requests.last().headers["Authorization"])
    }

    @Test
    fun `transient integrity errors give up after three attempts`() {
        val store = MemoryStore()
        val integrity = FakeIntegrityService().apply {
            repeat(3) { failures.add(IntegrityError(IntegrityError.Kind.TRANSIENT)) }
        }
        val transport = FakeTransport().apply {
            bodies.add(challengeResponse(first))
            bodies.add(challengeResponse(second))
            bodies.add(challengeResponse(third))
        }
        val client = TestSupport.makeClient(transport, store, integrity = integrity)

        client.identify("u")

        assertEquals(listOf(first, second, third), integrity.calls.map { it.first })
        assertEquals(4, transport.requests.size)
        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        // no backoff: the next launch tries again
        assertNull(store.get("rh_attest_backoff_until"))
    }

    @Test
    fun `a permanent integrity error resolves enroll-failed until the next launch`() {
        val store = MemoryStore()
        val integrity = FakeIntegrityService().apply {
            failures.add(IntegrityError(IntegrityError.Kind.PERMANENT))
        }
        val transport = FakeTransport().apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, store, integrity = integrity)

        client.identify("u")
        client.setAttributes(mapOf("a" to "b"))

        assertEquals(1, integrity.calls.size)
        assertEquals(1, challenges(transport))
        assertNull(transport.requests.last().headers["Authorization"])
        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])

        // "next launch": nothing was persisted, so enrollment runs again
        transport.bodies.add(challengeResponse(second))
        transport.bodies.add(tokenResponse("dt_ok"))
        val next = TestSupport.makeClient(transport, store, integrity = integrity)
        next.setAttributes(mapOf("a" to "b"))
        assertEquals(2, challenges(transport))
        assertEquals("Bearer dt_ok", transport.requests.last().headers["Authorization"])
    }

    @Test
    fun `an unexpected integrity failure resolves enroll-failed`() {
        val integrity = FakeIntegrityService().apply { failures.add(IllegalStateException("boom")) }
        val transport = FakeTransport().apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, integrity = integrity)

        client.identify("u")

        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
    }

    @Test
    fun `a device without the Play Store resolves unsupported`() {
        val integrity = FakeIntegrityService().apply {
            failures.add(IntegrityError(IntegrityError.Kind.UNSUPPORTED))
        }
        val transport = FakeTransport().apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, integrity = integrity)

        client.identify("u")

        assertEquals(1, integrity.calls.size)
        assertEquals("unsupported", transport.requests.last().headers["X-RevenueHog-Unattested"])
    }

    @Test
    fun `Play Integrity error codes map onto what the state machine does`() {
        // Google's documented classic codes, as literals on purpose.
        for (code in listOf(-3, -8, -12, -17, -100)) {
            assertEquals("code $code", IntegrityError.Kind.TRANSIENT, PlayIntegrityService.kindFor(code))
        }
        for (code in listOf(-1, -2, -6, -14, -15)) {
            assertEquals("code $code", IntegrityError.Kind.UNSUPPORTED, PlayIntegrityService.kindFor(code))
        }
        for (code in listOf(-4, -5, -7, -9, -10, -11, -13, -16, 12345)) {
            assertEquals("code $code", IntegrityError.Kind.PERMANENT, PlayIntegrityService.kindFor(code))
        }
    }

    // ── server rejections ───────────────────────────────────────────────────

    @Test
    fun `a 404 from attest backs off for twenty-four hours`() {
        var clock = 1_700_000_000_000L
        val store = MemoryStore()
        val integrity = FakeIntegrityService()
        val transport = FakeTransport(200, 404).apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, store, now = { clock }, integrity = integrity)

        client.identify("u")

        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        assertEquals(1, challenges(transport))
        assertEquals((clock + 24 * 3_600_000L).toString(), store.get("rh_attest_backoff_until"))
        assertNull(store.get("rh_device_token"))

        // "next launch" one hour later: still inside the window, so
        // enrollment makes no network call at all
        clock += 3_600_000L
        val before = transport.requests.size
        val second = TestSupport.makeClient(transport, store, now = { clock }, integrity = integrity)
        second.setAttributes(mapOf("a" to "b"))
        assertEquals(before + 1, transport.requests.size)
        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        assertEquals(1, integrity.calls.size)

        // 25 hours later the window has passed and enrollment retries
        clock += 25 * 3_600_000L
        transport.bodies.clear()
        transport.bodies.add(challengeResponse(this.second))
        transport.bodies.add(tokenResponse("dt_ok"))
        val third = TestSupport.makeClient(transport, store, now = { clock }, integrity = integrity)
        third.setAttributes(mapOf("a" to "b"))
        assertEquals(2, challenges(transport))
        assertEquals("Bearer dt_ok", transport.requests.last().headers["Authorization"])
    }

    @Test
    fun `a 409 from attest backs off too`() {
        val store = MemoryStore()
        val transport = FakeTransport(200, 409).apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, store, now = { 1_000L }, integrity = FakeIntegrityService())

        client.identify("u")

        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        assertEquals((1_000L + 24 * 3_600_000L).toString(), store.get("rh_attest_backoff_until"))
    }

    @Test
    fun `a failed verification backs off too, so it does not spend quota every launch`() {
        val store = MemoryStore()
        val transport = FakeTransport(200, 401).apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(transport, store, now = { 1_000L }, integrity = FakeIntegrityService())

        client.identify("u")

        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        assertEquals((1_000L + 24 * 3_600_000L).toString(), store.get("rh_attest_backoff_until"))
    }

    @Test
    fun `a 401 for the challenge itself does not back off`() {
        val store = MemoryStore()
        val transport = FakeTransport(401)
        val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

        client.identify("u")

        assertNull(store.get("rh_attest_backoff_until"))
    }

    @Test
    fun `a server error retries next launch without a backoff`() {
        for (status in listOf(503, 400)) {
            val store = MemoryStore()
            val transport = FakeTransport(200, status).apply { bodies.add(challengeResponse()) }
            val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

            client.identify("u")

            assertEquals(
                "status $status",
                listOf("/api/sdk/v1/attest/challenge", "/api/sdk/v1/attest", "/api/sdk/v1/identify"),
                paths(transport),
            )
            assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
            assertNull(store.get("rh_attest_backoff_until"))
            assertNull(store.get("rh_device_token"))
        }
    }

    @Test
    fun `a network error during enrollment resolves enroll-failed`() {
        val integrity = FakeIntegrityService()
        val transport = FakeTransport(TestSupport.NETWORK_ERROR)
        val client = TestSupport.makeClient(transport, integrity = integrity)

        client.identify("u")

        assertEquals(listOf("/api/sdk/v1/attest/challenge", "/api/sdk/v1/identify"), paths(transport))
        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
        assertTrue(integrity.calls.isEmpty())
    }

    // ── waiting for enrollment ──────────────────────────────────────────────

    @Test(timeout = 10_000)
    fun `a request waits for in-flight enrollment`() {
        val hold = CountDownLatch(1)
        val integrity = FakeIntegrityService().apply { this.hold = hold }
        val transport = FakeTransport().apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_late"))
        }
        val client = TestSupport.makeClient(
            transport,
            integrity = integrity,
            enrollmentWaitMs = 60_000,
            enrollmentExecutor = background,
        )

        client.start()
        assertTrue(integrity.entered.await(5, TimeUnit.SECONDS))
        // Enrollment finishes while identify is parked waiting for it.
        Thread {
            Thread.sleep(100)
            hold.countDown()
        }.start()
        client.identify("u")

        val identify = transport.requests.last()
        assertTrue(identify.url.endsWith("/identify"))
        assertEquals("Bearer dt_late", identify.headers["Authorization"])
    }

    @Test(timeout = 10_000)
    fun `slow enrollment goes out pending and a later request picks up the token`() {
        val hold = CountDownLatch(1)
        val done = CountDownLatch(1)
        val integrity = FakeIntegrityService().apply { this.hold = hold }
        val transport = FakeTransport().apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_late"))
        }
        val client = TestSupport.makeClient(
            transport,
            integrity = integrity,
            enrollmentWaitMs = 50,
            enrollmentExecutor = Executor { task ->
                background.execute {
                    task.run()
                    done.countDown()
                }
            },
        )

        client.identify("u")

        val identify = transport.requests.first { it.url.endsWith("/identify") }
        assertNull(identify.headers["Authorization"])
        assertEquals("pending", identify.headers["X-RevenueHog-Unattested"])

        hold.countDown()
        assertTrue(done.await(5, TimeUnit.SECONDS))
        client.setAttributes(mapOf("a" to "b"))
        assertEquals("Bearer dt_late", transport.requests.last().headers["Authorization"])
    }

    @Test(timeout = 10_000)
    fun `the paywall request does not wait for enrollment`() {
        val hold = CountDownLatch(1)
        val integrity = FakeIntegrityService().apply { this.hold = hold }
        val transport = FakeTransport().apply { bodies.add(challengeResponse()) }
        val client = TestSupport.makeClient(
            transport,
            integrity = integrity,
            enrollmentWaitMs = 60_000,
            enrollmentExecutor = background,
        )

        try {
            client.start()
            assertTrue(integrity.entered.await(5, TimeUnit.SECONDS))
            var result: Paywall? = null
            client.paywall("pro", listOf("fb_monthly")) { result = it }

            // answered while enrollment is still stuck in Play Integrity
            assertTrue(requireNotNull(result).isFallback)
            val paywall = transport.requests.last()
            assertTrue(paywall.url.endsWith(Payloads.PAYWALL_PATH))
            assertNull(paywall.headers["Authorization"])
            assertEquals("pending", paywall.headers["X-RevenueHog-Unattested"])
        } finally {
            hold.countDown()
        }
    }

    @Test(timeout = 10_000)
    fun `a paywall fetch queued behind a request cuts its enrollment wait short`() {
        val hold = CountDownLatch(1)
        val answered = CountDownLatch(1)
        val integrity = FakeIntegrityService().apply { this.hold = hold }
        val transport = FakeTransport().apply { bodies.add(challengeResponse()) }
        val sdkThread = Executors.newSingleThreadExecutor()
        val client = TestSupport.makeClient(
            transport,
            integrity = integrity,
            enrollmentWaitMs = 60_000,
            enrollmentExecutor = background,
            executor = sdkThread,
        )

        try {
            client.start()
            assertTrue(integrity.entered.await(5, TimeUnit.SECONDS))
            client.setAttributes(mapOf("a" to "b")) // parks the SDK thread for enrollment
            client.paywall("pro", listOf("fb_monthly")) { answered.countDown() }

            assertTrue(answered.await(5, TimeUnit.SECONDS))
            assertEquals(
                listOf("/api/sdk/v1/attest/challenge", "/api/sdk/v1/identify", "/api/sdk/v1/paywall"),
                paths(transport),
            )
            for (request in transport.requests.drop(1)) {
                assertEquals("pending", request.headers["X-RevenueHog-Unattested"])
            }
        } finally {
            hold.countDown()
            sdkThread.shutdownNow()
        }
    }

    @Test
    fun `the paywall request carries the token once enrolled`() {
        val transport = FakeTransport()
        val client = TestSupport.makeClient(transport, enrolledStore("dt_kept"))

        client.paywall("pro", listOf("fb_monthly")) { }

        assertEquals("Bearer dt_kept", transport.requests.single().headers["Authorization"])
    }

    // ── 401 handling ────────────────────────────────────────────────────────

    @Test
    fun `a 401 with a token clears it and re-enrolls once`() {
        val store = enrolledStore("dt_old")
        val transport = FakeTransport(401).apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_new"))
        }
        val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

        client.identify("u")

        assertEquals(
            listOf(
                "/api/sdk/v1/identify",
                "/api/sdk/v1/attest/challenge",
                "/api/sdk/v1/attest",
                "/api/sdk/v1/identify",
            ),
            paths(transport),
        )
        assertEquals("Bearer dt_old", transport.requests[0].headers["Authorization"])
        assertEquals("Bearer dt_new", transport.requests[3].headers["Authorization"])
        assertEquals("dt_new", store.get("rh_device_token"))
        assertTrue(RequestQueue(store).load().isEmpty())
    }

    @Test
    fun `a second 401 goes unattested for the session`() {
        val store = enrolledStore("dt_old")
        val transport = FakeTransport(401, 200, 200, 401).apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_new"))
        }
        val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

        client.identify("u")

        val last = transport.requests.last()
        assertTrue(last.url.endsWith("/identify"))
        assertNull(last.headers["Authorization"])
        assertEquals("enroll-failed", last.headers["X-RevenueHog-Unattested"])
        assertNull(store.get("rh_device_token"))

        // later calls in the same session stay unattested, no more enrolling
        client.setAttributes(mapOf("a" to "b"))
        assertEquals(1, challenges(transport))
        assertEquals("enroll-failed", transport.requests.last().headers["X-RevenueHog-Unattested"])
    }

    @Test
    fun `a 401 while unattested is dropped, not queued`() {
        val store = MemoryStore()
        val transport = FakeTransport(401)
        val client = TestSupport.makeClient(transport, store, isEmulator = true)

        client.setAttributes(mapOf("a" to "b"))

        assertEquals(1, transport.requests.size) // no retries on 401
        assertTrue(RequestQueue(store).load().isEmpty())
    }

    @Test
    fun `a queued request replayed after a 401 goes out with the new token`() {
        val store = enrolledStore("dt_old")
        val net = TestSupport.NETWORK_ERROR
        // three network errors queue the request; its replay gets the 401
        val transport = FakeTransport(net, net, net, 401).apply {
            bodies.add(challengeResponse())
            bodies.add(tokenResponse("dt_new"))
        }
        val client = TestSupport.makeClient(transport, store, integrity = FakeIntegrityService())

        client.setAttributes(mapOf("a" to "b"))
        assertEquals(1, RequestQueue(store).load().size)
        client.flush()

        assertTrue(RequestQueue(store).load().isEmpty())
        assertEquals("Bearer dt_new", transport.requests.last().headers["Authorization"])
    }

    // ── emulator detection ──────────────────────────────────────────────────

    @Test
    fun `emulator builds are recognized and real devices are not`() {
        assertTrue(
            Emulator.matches(
                "google/sdk_gphone64_arm64/emu64a:14/UE1A.230829.036/10763433:userdebug/dev-keys",
                "ranchu",
                "sdk_gphone64_arm64",
            ),
        )
        assertTrue(Emulator.matches("generic/sdk/generic:4.4/KK/1:eng/test-keys", null, null))
        assertTrue(Emulator.matches(null, "goldfish", null))
        assertTrue(Emulator.matches(null, null, "Android SDK built for x86"))
        assertTrue(Emulator.matches(null, null, "Emulator"))
        assertFalse(
            Emulator.matches(
                "google/shiba/shiba:14/UQ1A.240205.002/11224170:user/release-keys",
                "shiba",
                "Pixel 8",
            ),
        )
        assertFalse(
            Emulator.matches(
                "samsung/dm1qxxx/dm1q:14/UP1A.231005.007/S911BXXS3CXE3:user/release-keys",
                "qcom",
                "SM-S911B",
            ),
        )
        assertFalse(Emulator.matches(null, null, null))
    }

    @Test
    fun `Google Play's robot is not taken for the phone it is named after`() {
        val build = "OnePlus/OnePlus8Pro_EEA/OnePlus8Pro:11/RP1A.201005.001/2106301932:user/release-keys"
        assertTrue(Emulator.matches(build, "qcom", "OnePlus8Pro"))
        assertFalse(Emulator.matches(build, "qcom", "IN2023"))
    }
}

package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The hash that an app's server signs a user ID with, for an app that has identity verification switched on. */
class IdentityVerificationTest {
    private val net = TestSupport.NETWORK_ERROR
    private val store = MemoryStore()
    private val lines = mutableListOf<String>()
    private val first = "a1".repeat(32)
    private val second = "B2".repeat(32)

    private fun client(transport: Transport) = TestSupport.makeClient(transport, store, logSink = { lines.add(it) })

    /** What each request about a user says, in order: the endpoint, the ID and the hash. */
    private fun FakeTransport.said() = requests.map {
        val hash = if (it.json.has("userHash")) it.json.getString("userHash") else null
        Triple(it.url.substringAfterLast('/'), it.json.getString("appUserId"), hash)
    }

    @Test
    fun `everything that writes the profile carries the hash, at the next launch too`() {
        val transport = FakeTransport()
        client(transport).run {
            identify("user_42", userHash = first)
            setUserProperties(mapOf("plan" to "pro"))
            setAttributes(mapOf("team" to "red"))
        }
        client(transport).run {
            identify("user_42")
            setUserProperties(mapOf("plan" to "free"))
        }
        assertEquals(
            listOf("identify", "properties", "identify", "identify", "properties").map { Triple(it, "user_42", first) },
            transport.said(),
        )
    }

    @Test
    fun `nothing else carries it`() {
        val transport = FakeTransport()
        client(transport).run {
            identify("user_42", userHash = first)
            sendDailyOpen()
            attributePurchase("token", "pro")
            track("tap")
            flush()
        }
        val others = transport.requests.filterNot { it.url.endsWith("/identify") }
        assertEquals(listOf("open", "attribute", "events"), others.map { it.url.substringAfterLast('/') })
        assertFalse(others.any { first in it.json.toString() })
    }

    @Test
    fun `a new hash for the same user replaces the old one`() {
        val transport = FakeTransport()
        client(transport).run {
            identify("user_42", userHash = first)
            identify("user_42", userHash = " $second\n")
            setUserProperties(mapOf("plan" to "pro"))
        }
        assertEquals(listOf(first, second, second), transport.said().map { it.third })
    }

    @Test
    fun `nobody gets the hash of somebody else`() {
        val transport = FakeTransport()
        client(transport).run {
            identify("guest_1", Guest.YES, userHash = first)
            identify("user_42")
            setUserProperties(mapOf("plan" to "pro"))
            // An ID this person had before says nothing about the one they have now.
            identify("guest_1", Guest.YES, userHash = first)
            identify("user_42", userHash = second)
            reset()
            setUserProperties(mapOf("plan" to "free"))
        }
        assertEquals(listOf(first, null, null, null, second, null), transport.said().map { it.third })
    }

    @Test
    fun `a login that waited brings its hash along`() {
        val offline = FakeTransport(*IntArray(40) { net })
        var ended: MemoryStore? = null
        offline.onPost = { if (ended == null) ended = store.copy() }
        client(offline).identify("user_42", userHash = first)
        val transport = FakeTransport()
        TestSupport.makeClient(transport, ended!!).run {
            start()
            setUserProperties(mapOf("plan" to "pro"))
        }
        assertEquals(listOf("identify", "properties").map { Triple(it, "user_42", first) }, transport.said())
    }

    @Test
    fun `what cannot be a hash is left out with a warning`() {
        val transport = FakeTransport()
        for (wrong in listOf("", "abc", first.dropLast(1), first.dropLast(1) + "g", "$first$first")) {
            lines.clear()
            client(transport).identify("user_42", userHash = wrong)
            assertTrue(wrong, lines.any { "userHash ignored" in it })
            assertFalse(wrong, wrong.isNotEmpty() && lines.any { wrong in it })
        }
        assertTrue(transport.said().all { it.third == null })
        lines.clear()
        client(transport).identify("user_42", userHash = null)
        assertFalse(lines.any { "userHash" in it })
    }
}

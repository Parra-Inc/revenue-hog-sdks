package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestQueueTest {
    @Test
    fun `append and load round-trip in FIFO order`() {
        val queue = RequestQueue(MemoryStore())
        queue.append(PendingRequest("/a", "1"))
        queue.append(PendingRequest("/b", "2"))

        assertEquals(
            listOf(PendingRequest("/a", "1"), PendingRequest("/b", "2")),
            queue.load(),
        )
    }

    @Test
    fun `persists through the shared store`() {
        val store = MemoryStore()
        RequestQueue(store).append(PendingRequest("/a", "1"))

        assertEquals(listOf(PendingRequest("/a", "1")), RequestQueue(store).load())
    }

    @Test
    fun `caps at maxCount dropping the oldest`() {
        val queue = RequestQueue(MemoryStore(), maxCount = 3)
        for (i in 1..5) queue.append(PendingRequest("/$i", ""))

        assertEquals(listOf("/3", "/4", "/5"), queue.load().map { it.path })
    }

    @Test
    fun `event batches make room before any other request`() {
        val queue = RequestQueue(MemoryStore(), maxCount = 3)
        queue.append(PendingRequest(Payloads.ATTRIBUTE_PATH, "purchase"))
        queue.append(PendingRequest(Payloads.EVENTS_PATH, "batch 1"))
        queue.append(PendingRequest(Payloads.EVENTS_PATH, "batch 2"))

        assertTrue(queue.append(PendingRequest(Payloads.IDENTIFY_PATH, "login")))
        assertEquals(listOf("purchase", "batch 2", "login"), queue.load().map { it.body })
    }

    @Test
    fun `a full queue drops a new event batch`() {
        val queue = RequestQueue(MemoryStore(), maxCount = 2)
        queue.append(PendingRequest("/a", "1"))
        queue.append(PendingRequest("/b", "2"))

        assertFalse(queue.append(PendingRequest(Payloads.EVENTS_PATH, "late")))
        assertEquals(listOf("/a", "/b"), queue.load().map { it.path })
    }

    @Test
    fun `removeHead removes only a head that is still the delivered item`() {
        val queue = RequestQueue(MemoryStore())
        queue.append(PendingRequest("/a", "1"))
        queue.append(PendingRequest("/a", "1"))

        assertTrue(queue.removeHead(PendingRequest("/a", "1")))
        assertEquals(listOf(PendingRequest("/a", "1")), queue.load())
        assertTrue(queue.removeHead(PendingRequest("/b", "2")))
        assertEquals(1, queue.load().size)
    }

    @Test
    fun `a write that does not land is reported`() {
        val broken = object : KeyValueStore {
            override fun get(key: String): String? = null
            override fun put(key: String, value: String?) = throw IllegalStateException("disk full")
        }
        assertFalse(RequestQueue(broken).append(PendingRequest("/a", "1")))
    }

    @Test
    fun `corrupt stored data loads as empty`() {
        val store = MemoryStore()
        store.put("rh_queue", "not json")

        assertEquals(emptyList<PendingRequest>(), RequestQueue(store).load())
    }

    @Test
    fun `clear removes the key entirely`() {
        val store = MemoryStore()
        val queue = RequestQueue(store)
        queue.append(PendingRequest("/a", "1"))
        queue.clear()

        assertEquals(emptyList<PendingRequest>(), queue.load())
        assertNull(store.get("rh_queue"))
    }
}

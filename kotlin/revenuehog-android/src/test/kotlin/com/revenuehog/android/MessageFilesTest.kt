package com.revenuehog.android

import com.revenuehog.android.messages.KeptFile
import com.revenuehog.android.messages.Seal
import com.revenuehog.android.messages.SealedKept
import com.revenuehog.android.messages.Turns
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MessageFilesTest {
    @get:Rule
    val folder = TemporaryFolder()

    /** Turns the text around. */
    private class Mirror : Seal {
        var isBroken = false
        var isLost = false
        var opened = 0
        var forgotten = 0

        override fun close(text: String): String = if (isBroken) error("no Keystore") else text.reversed()

        override fun open(sealed: String): String? {
            opened++
            if (isBroken) error("no Keystore")
            return if (isLost) null else sealed.reversed()
        }

        override fun forget() {
            forgotten++
        }
    }

    @Test
    fun `a file is there as a whole or not at all`() {
        val file = folder.root.resolve("new/messages.json")
        val kept = KeptFile(file)
        assertEquals("", kept.read())
        assertTrue(kept.write(""))
        assertTrue(kept.write("Grüße 👋"))
        assertEquals("Grüße 👋", KeptFile(file).read())
        assertEquals(listOf("messages.json"), file.parentFile!!.list()!!.toList())
        // A full disk, or a folder that takes nothing.
        file.parentFile!!.setWritable(false)
        assertFalse(kept.write("Other"))
        assertFalse(kept.write(""))
        file.parentFile!!.setWritable(true)
        assertEquals("Grüße 👋", kept.read())
        file.setReadable(false)
        assertNull(kept.read())
        file.setReadable(true)
        assertTrue(kept.write(""))
        assertFalse(file.exists())
    }

    @Test
    fun `keys are sealed, and opened once`() {
        val file = MemoryKept()
        val seal = Mirror()
        assertTrue(SealedKept(file, seal).write("secret"))
        assertFalse("secret" in file.text)
        val kept = SealedKept(file, seal)
        repeat(3) { assertEquals("secret", kept.read()) }
        assertEquals(1, seal.opened)
        assertTrue(kept.write(""))
        assertEquals("", file.text)
        assertEquals("", kept.read())
        assertEquals(1, seal.forgotten)
    }

    @Test
    fun `a device without a working Keystore`() {
        val file = MemoryKept()
        val seal = Mirror().apply { isBroken = true }
        assertTrue(SealedKept(file, seal).write("secret"))
        assertEquals("secret", SealedKept(file, seal).read())
    }

    @Test
    fun `lost is not the same as not now`() {
        val file = MemoryKept()
        val seal = Mirror()
        SealedKept(file, seal).write("secret")
        seal.isBroken = true
        val kept = SealedKept(file, seal)
        assertNull(kept.read())
        seal.isBroken = false
        assertEquals("secret", kept.read())
        seal.isLost = true
        assertEquals("", SealedKept(file, seal).read())
        assertEquals("secret", kept.read())
    }

    @Test
    fun `what is not written is not known either`() {
        val file = MemoryKept()
        val kept = SealedKept(file, Mirror())
        kept.write("one")
        file.isFull = true
        assertFalse(kept.write("two"))
        assertEquals("one", kept.read())
    }

    // ── turns ───────────────────────────────────────────────────────────────

    @Test
    fun `a message waits for the logins before it, and a login for the messages before it`() {
        val slow = Executors.newSingleThreadExecutor()
        val quick = Executors.newSingleThreadExecutor()
        val turns = Turns({ slow.execute(it) }, { quick.execute(it) })
        val log = Collections.synchronizedList(mutableListOf<String>())
        val network = CountDownLatch(1)
        val written = CountDownLatch(1)
        turns.next {
            written.await(5, TimeUnit.SECONDS)
            log.add("message 1")
        }
        turns.change { done ->
            log.add("login")
            done()
            network.await(5, TimeUnit.SECONDS)
            log.add("login is sent")
        }
        turns.next { log.add("message 2") }
        written.countDown()
        // Behind the login, so after its request too.
        network.countDown()
        slow.submit { }.get()
        quick.submit { }.get()
        turns.next { log.add("message 3") }
        quick.submit { }.get()
        slow.shutdown()
        quick.shutdown()
        assertEquals(listOf("message 1", "login", "login is sent", "message 2", "message 3"), log)
    }

    @Test
    fun `a login that is through holds nobody up`() {
        val slow = Executors.newSingleThreadExecutor()
        val turns = Turns({ slow.execute(it) }, { it() })
        val isThrough = CountDownLatch(1)
        val network = CountDownLatch(1)
        turns.change { done ->
            done()
            isThrough.countDown()
            network.await(5, TimeUnit.SECONDS)
        }
        isThrough.await(5, TimeUnit.SECONDS)
        var isWritten = false
        turns.next { isWritten = true }
        assertTrue(isWritten)
        network.countDown()
        // One that fails is done as well.
        runCatching { turns.change { error("no") } }
        slow.submit { }.get()
        slow.shutdown()
        var again = false
        turns.next { again = true }
        assertTrue(again)
    }
}

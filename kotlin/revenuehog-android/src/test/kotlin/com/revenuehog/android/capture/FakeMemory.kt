package com.revenuehog.android.capture

import org.junit.Assert.assertTrue

/** Holds the one text its test is about, under whichever key it is asked for. */
internal class FakeMemory(var text: String? = null) : Memory {
    var writes = 0
    private val keys = mutableSetOf<String>()

    override fun read(key: String): String? = text.also { remember(key) }

    override fun write(key: String, value: String?) {
        remember(key)
        text = value
        writes++
    }

    private fun remember(key: String) {
        keys.add(key)
        assertTrue("$keys", keys.size == 1)
    }
}

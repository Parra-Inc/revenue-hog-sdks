package com.revenuehog.android.capture

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LatestTest {
    @Test
    fun `a push is new once, however often its extras are handed on`() {
        val pushes = Latest(10)
        assertTrue(pushes.isNew("0:1"))
        repeat(3) { assertFalse(pushes.isNew("0:1")) }
        assertTrue(pushes.isNew("0:2"))
        assertFalse(pushes.isNew("0:1"))
    }

    @Test
    fun `it forgets the oldest, so it stays small`() {
        val pushes = Latest(3)
        for (id in listOf("a", "b", "c", "d")) assertTrue(pushes.isNew(id))
        assertFalse(pushes.isNew("b"))
        assertTrue("three others came since", pushes.isNew("a"))
    }
}

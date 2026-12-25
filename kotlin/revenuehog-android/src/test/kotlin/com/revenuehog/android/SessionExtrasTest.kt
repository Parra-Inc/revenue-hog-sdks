package com.revenuehog.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionExtrasTest {
    @Test
    fun `names of screens fit into what the server takes`() {
        assertEquals("Paywall", SessionExtras.screenName("Paywall"))
        assertEquals("Pay wall", SessionExtras.screenName("  Pay\n\twall\u0000 "))
        for (empty in listOf("", "   ", "\n")) assertNull(SessionExtras.screenName(empty))
        assertEquals("a".repeat(60), SessionExtras.screenName("a".repeat(61)))
        // A flag takes four places, a hog two: none of them is cut in half.
        assertEquals("a".repeat(59), SessionExtras.screenName("a".repeat(59) + "\uD83E\uDD94"))
        assertEquals("a".repeat(58) + "\uD83E\uDD94", SessionExtras.screenName("a".repeat(58) + "\uD83E\uDD94!"))
    }

    @Test
    fun `exits never exceed views, in either direction`() {
        val once = SessionExtras().viewed("Home")
        assertEquals(Visits(1, 1), once.leftFrom("Home").leftFrom("Home").screens["Home"])
        assertEquals(Visits(1, 0), once.leftFrom("Home").returnedTo("Home").returnedTo("Home").screens["Home"])
        assertEquals(SessionExtras(), SessionExtras().leftFrom("Home").returnedTo("Home"))
    }

    @Test
    fun `numbers stay inside what the server takes`() {
        val busy = (1..10_050).fold(SessionExtras()) { extras, _ -> extras.viewed("Home") }
        assertEquals(Visits(10_000, 0), busy.screens["Home"])
    }

    @Test
    fun `nothing leaves no trace in the text or in the record`() {
        assertEquals("", SessionExtras().toString())
        assertEquals("{}", JSONObject().also(SessionExtras()::putInto).toString())
    }

    @Test
    fun `it is read as it was stored`() {
        for (extras in listOf(
            SessionExtras(),
            SessionExtras(widgets = 0),
            SessionExtras(launches = 3, launchMs = 2_400),
            SessionExtras(2, 1, 0, mapOf("Pay \"wall\"" to Visits(2, 1), "Größe" to Visits(1))),
        )) {
            val json = JSONObject(JSONObject().also(extras::putInto).toString())
            assertEquals(extras, SessionExtras.from(json))
            assertEquals(extras.toString(), SessionExtras.from(json).toString())
        }
    }

    @Test
    fun `the order in which screens were seen does not make a record new`() {
        val one = SessionExtras().viewed("a").viewed("b")
        val other = SessionExtras().viewed("b").viewed("a")
        assertEquals(one.toString(), other.toString())
    }
}

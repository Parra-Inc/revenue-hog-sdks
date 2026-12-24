package com.revenuehog.android.capture

import com.revenuehog.android.capture.PermissionStatus.ALLOWED
import com.revenuehog.android.capture.PermissionStatus.EXPLAIN
import com.revenuehog.android.capture.PermissionStatus.LIMITED
import com.revenuehog.android.capture.PermissionStatus.NOT_GRANTED
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PermissionsTest {
    private class MemoryStatuses(var text: String? = null) : Statuses {
        var writes = 0
        override fun read(): String? = text
        override fun write(value: String?) {
            text = value
            writes++
        }
    }

    private fun names(sdk: Int, vararg declared: String) =
        PermissionKind.of(sdk, declared.map { "android.permission.$it" }.toSet())
            .associate { kind -> kind.name to kind.permissions.map { it.removePrefix("android.permission.") } }

    private fun answers(before: PermissionStatus, inSettings: Boolean) =
        PermissionStatus.values().associateWith { it.answerSince(before, inSettings) }

    // ── the comparison ──────────────────────────────────────────────────────

    @Test
    fun `answers given in the question`() {
        assertEquals(
            mapOf(ALLOWED to "allowed", LIMITED to "limited", EXPLAIN to "denied", NOT_GRANTED to null),
            answers(NOT_GRANTED, inSettings = false),
        )
        assertEquals(
            "asked a second time: refused for good",
            mapOf(ALLOWED to "allowed", LIMITED to "limited", EXPLAIN to null, NOT_GRANTED to "denied"),
            answers(EXPLAIN, inSettings = false),
        )
        assertEquals(
            "more photos, or all of them",
            mapOf(ALLOWED to "allowed", LIMITED to null, EXPLAIN to null, NOT_GRANTED to null),
            answers(LIMITED, inSettings = false),
        )
    }

    @Test
    fun `changes made in Settings`() {
        assertEquals(
            mapOf(ALLOWED to "allowed", LIMITED to "limited", EXPLAIN to "denied", NOT_GRANTED to null),
            answers(NOT_GRANTED, inSettings = true),
        )
        assertEquals(
            "\"Ask every time\" after a refusal is not another refusal",
            mapOf(ALLOWED to "allowed", LIMITED to "limited", EXPLAIN to null, NOT_GRANTED to null),
            answers(EXPLAIN, inSettings = true),
        )
        assertEquals(
            "some photos in place of all",
            mapOf(ALLOWED to null, LIMITED to "limited", EXPLAIN to null, NOT_GRANTED to null),
            answers(ALLOWED, inSettings = true),
        )
    }

    // ── what is remembered ──────────────────────────────────────────────────

    @Test
    fun `the first look only remembers`() {
        val statuses = MemoryStatuses()
        val memory = PermissionMemory(statuses, "36/1000")
        val now = mapOf("push" to ALLOWED, "camera" to EXPLAIN)
        assertTrue(memory.update(now, inSettings = true).isEmpty())
        assertEquals("36/1000 push=a,camera=e", statuses.text)
        assertTrue("nothing changed", memory.update(now, inSettings = false).isEmpty())
        assertEquals("and nothing is written then", 1, statuses.writes)
    }

    @Test
    fun `answers are told once, also by the next process`() {
        val statuses = MemoryStatuses()
        PermissionMemory(statuses, "36/1000").update(mapOf("push" to NOT_GRANTED, "camera" to NOT_GRANTED), false)
        assertEquals(
            listOf(PermissionAnswer("push", "allowed", "prompt")),
            PermissionMemory(statuses, "36/1000").update(mapOf("push" to ALLOWED, "camera" to NOT_GRANTED), false),
        )
        assertEquals(
            listOf(PermissionAnswer("camera", "allowed", "settings")),
            PermissionMemory(statuses, "36/1000").update(mapOf("push" to ALLOWED, "camera" to ALLOWED), true),
        )
        assertTrue(PermissionMemory(statuses, "36/1000").update(mapOf("push" to ALLOWED, "camera" to ALLOWED), true).isEmpty())
    }

    @Test
    fun `two refusals and a change of mind`() {
        val memory = PermissionMemory(MemoryStatuses(), "36/1000")
        fun look(status: PermissionStatus, inSettings: Boolean = false) =
            memory.update(mapOf("camera" to status), inSettings).map { "${it.answer} ${it.where}" }
        assertEquals(emptyList<String>(), look(NOT_GRANTED, inSettings = true))
        assertEquals(listOf("denied prompt"), look(EXPLAIN))
        assertEquals(listOf("denied prompt"), look(NOT_GRANTED))
        assertEquals(listOf("allowed settings"), look(ALLOWED, inSettings = true))
        assertEquals("taken away: not told", emptyList<String>(), look(EXPLAIN, inSettings = true))
        assertEquals(listOf("allowed prompt"), look(ALLOWED))
        assertEquals("only this time ran out", emptyList<String>(), look(NOT_GRANTED, inSettings = true))
        assertEquals(listOf("allowed prompt"), look(ALLOWED))
    }

    @Test
    fun `a new device or a new Android version starts over`() {
        val statuses = MemoryStatuses("35/1000 push=n,camera=n")
        assertTrue(PermissionMemory(statuses, "36/1000").update(mapOf("push" to ALLOWED), true).isEmpty())
        assertEquals("36/1000 push=a", statuses.text)
        assertTrue(PermissionMemory(statuses, "36/2000").update(mapOf("push" to EXPLAIN), true).isEmpty())
        assertEquals("36/2000 push=e", statuses.text)
    }

    @Test
    fun `a permission that is new in the manifest is only remembered`() {
        val statuses = MemoryStatuses("36/1000 push=n")
        assertEquals(
            listOf(PermissionAnswer("push", "denied", "prompt")),
            PermissionMemory(statuses, "36/1000").update(mapOf("push" to EXPLAIN, "camera" to ALLOWED), false),
        )
        assertEquals("36/1000 push=e,camera=a", statuses.text)
    }

    @Test
    fun `a text nobody can read counts as nothing`() {
        for (text in listOf("", " ", "36/1000", "36/1000 ", "36/1000 camera", "36/1000 camera=", "36/1000 camera=x", "36/1000 camera=aa", "{}")) {
            val statuses = MemoryStatuses(text)
            assertTrue(text, PermissionMemory(statuses, "36/1000").update(mapOf("camera" to ALLOWED), false).isEmpty())
            assertEquals("36/1000 camera=a", statuses.text)
        }
    }

    // ── from Android's names to ours ────────────────────────────────────────

    @Test
    fun `only what the manifest declares is looked at`() {
        assertTrue(names(36).isEmpty())
        assertTrue(names(36, "INTERNET", "ACCESS_BACKGROUND_LOCATION", "READ_MEDIA_AUDIO").isEmpty())
        assertEquals(mapOf("camera" to listOf("CAMERA")), names(36, "INTERNET", "CAMERA"))
        assertEquals(
            mapOf(
                "push" to listOf("POST_NOTIFICATIONS"),
                "microphone" to listOf("RECORD_AUDIO"),
                "location" to listOf("ACCESS_COARSE_LOCATION"),
                "contacts" to listOf("READ_CONTACTS", "WRITE_CONTACTS"),
                "calendar" to listOf("WRITE_CALENDAR"),
            ),
            names(
                36, "WRITE_CALENDAR", "WRITE_CONTACTS", "READ_CONTACTS", "ACCESS_COARSE_LOCATION",
                "RECORD_AUDIO", "POST_NOTIFICATIONS",
            ),
        )
    }

    @Test
    fun `photos and notifications depend on the Android version`() {
        val declared = arrayOf("POST_NOTIFICATIONS", "READ_EXTERNAL_STORAGE", "READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO")
        assertEquals(mapOf("photos" to listOf("READ_EXTERNAL_STORAGE")), names(32, *declared))
        assertEquals(
            mapOf("push" to listOf("POST_NOTIFICATIONS"), "photos" to listOf("READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO")),
            names(33, *declared),
        )
    }

    @Test
    fun `one granted permission of a kind is enough`() {
        val location = PermissionKind("location", listOf("fine", "coarse"))
        fun status(vararg granted: String, explain: Set<String> = emptySet()) =
            location.status({ it in granted }, { it in explain })
        assertEquals(ALLOWED, status("coarse"))
        assertEquals("approximate kept, precise refused", ALLOWED, status("coarse", explain = setOf("fine")))
        assertEquals(ALLOWED, status("fine", "coarse"))
        assertEquals(EXPLAIN, status(explain = setOf("fine")))
        assertEquals(NOT_GRANTED, status())
    }

    @Test
    fun `some photos are limited, all of them are allowed`() {
        val images = "android.permission.READ_MEDIA_IMAGES"
        val photos = PermissionKind.of(36, setOf(images, PermissionKind.SELECTED_PHOTOS)).single()
        fun status(vararg granted: String) = photos.status({ it in granted }, { true })
        assertEquals(LIMITED, status(PermissionKind.SELECTED_PHOTOS))
        assertEquals(ALLOWED, status(PermissionKind.SELECTED_PHOTOS, images))
        assertEquals(EXPLAIN, status())
        assertNull("an app that does not declare it", PermissionKind.of(36, setOf(images)).single().partial)
    }
}

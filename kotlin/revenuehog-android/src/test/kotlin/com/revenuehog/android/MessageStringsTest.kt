package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class MessageStringsTest {
    /** The folder of each language here, and its name in the Swift SDK. */
    private val languages = mapOf(
        "values" to "en", "values-ar" to "ar", "values-de" to "de", "values-es" to "es", "values-fr" to "fr",
        "values-it" to "it", "values-ja" to "ja", "values-ko" to "ko", "values-nl" to "nl", "values-pl" to "pl",
        "values-pt" to "pt-PT", "values-pt-rBR" to "pt-BR", "values-ru" to "ru", "values-sv" to "sv", "values-tr" to "tr",
        "values-zh-rCN" to "zh-Hans", "values-zh-rHK" to "zh-Hant", "values-zh-rTW" to "zh-Hant",
    )

    private fun texts(folder: String): Map<String, String> {
        val nodes = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File("src/main/res/$folder/strings.xml")).getElementsByTagName("string")
        return (0 until nodes.length).map(nodes::item)
            .associate { it.attributes.getNamedItem("name").nodeValue to it.textContent.replace(Regex("""\\(['"])"""), "$1") }
            .filterKeys { it.startsWith(PREFIX) }.mapKeys { it.key.removePrefix(PREFIX) }
    }

    /** The wording is the same on iOS and Android. Only "Back" is the system's there. */
    @Test
    fun `every language says what the Swift SDK says`() {
        val line = Regex("""^"messages\.([^"]+)" = "((?:[^"\\]|\\.)*)";""", RegexOption.MULTILINE)
        for ((folder, language) in languages) {
            val file = File("../../swift/Sources/RevenueHog/Resources/$language.lproj/Localizable.strings")
            val swift = line.findAll(file.readText())
                .associate { it.groupValues[1].replace('.', '_') to it.groupValues[2].replace("\\\"", "\"") }
            assertEquals(24, swift.size)
            val own = texts(folder)
            assertTrue(folder, own.getValue("back").isNotBlank())
            assertEquals(folder, swift, own - "back")
        }
    }

    @Test
    fun `sentences are translated, and only one text has a number`() {
        val english = texts("values")
        for (folder in languages.keys) {
            val own = texts(folder)
            for ((name, text) in own) {
                assertFalse("$folder $name", '\u2014' in text)
                assertEquals("$folder $name", if (name == "unread") 2 else 1, text.split("%d").size)
                assertEquals("$folder $name", if (name == "unread") 2 else 1, text.split("%").size)
            }
            if (folder == "values") continue
            for (name in listOf("greeting", "only_read", "no_secrets", "off", "too_long", "not_loaded", "back")) {
                assertNotEquals("$folder $name", english[name], own[name])
            }
        }
    }

    /** Words of the team's side. */
    @Test
    fun `the customer does not read how it works`() {
        for ((name, text) in texts("values")) {
            for (word in listOf("chat", "ticket", "conversation", "thread", "resolved", "kind")) {
                assertFalse("$name: $word", word in text.lowercase())
            }
        }
    }

    private companion object {
        const val PREFIX = "revenuehog_messages_"
    }
}

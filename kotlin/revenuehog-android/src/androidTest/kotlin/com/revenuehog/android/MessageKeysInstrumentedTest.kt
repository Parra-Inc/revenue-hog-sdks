package com.revenuehog.android

import android.os.Build
import android.widget.Button
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.revenuehog.android.messages.KeptFile
import com.revenuehog.android.messages.KeystoreSeal
import com.revenuehog.android.messages.SealedKept
import com.revenuehog.android.messages.UnreadNumber
import java.io.File
import java.security.KeyStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** With the real Android Keystore. The JVM tests have only a stand-in for it. */
@RunWith(AndroidJUnit4::class)
class MessageKeysInstrumentedTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val file = File(context.noBackupFilesDir, "revenuehog-message-keys-test")
    private val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** As after the next start of the app. */
    private fun kept() = SealedKept(KeptFile(file), KeystoreSeal())

    @After
    fun tidyUp() {
        kept().write("")
    }

    @Test
    fun keysAreSealedAndOpenAgain() {
        assertEquals("", kept().read())
        assertTrue(kept().write("rhm_secret"))
        assertTrue(file.readText().startsWith("sealed:"))
        assertFalse(file.readText().contains("rhm_secret"))
        assertEquals("rhm_secret", kept().read())
        assertTrue(kept().write("rhm_other"))
        assertEquals("rhm_other", kept().read())
    }

    @Test
    fun nothingIsLeftOfThem() {
        assertTrue(kept().write("rhm_secret"))
        assertTrue(kept().write(""))
        assertFalse(file.exists())
        assertFalse(store.containsAlias("revenuehog_messages"))
        assertEquals("", kept().read())
    }

    @Test
    fun keysThatNobodyCanOpenAreGoneAndNewOnesWork() {
        assertTrue(kept().write("rhm_secret"))
        store.deleteEntry("revenuehog_messages")
        assertEquals("", kept().read())
        assertTrue(kept().write("rhm_new"))
        assertEquals("rhm_new", kept().read())

        // Sealed with a key that is another one by now.
        val old = file.readText()
        store.deleteEntry("revenuehog_messages")
        assertTrue(kept().write("rhm_third"))
        file.writeText(old)
        assertEquals("", kept().read())
        file.writeText("sealed:no text of ours")
        assertEquals("", kept().read())
    }

    @Test
    fun talkBackSaysHowManyAreUnread() = InstrumentationRegistry.getInstrumentation().runOnMainSync {
        val help = Button(context).apply { text = "Help" }
        val number = UnreadNumber(context)
        number.count = 2
        number.describe(help, null, help.text)
        val said = if (Build.VERSION.SDK_INT >= 30) help.stateDescription else help.contentDescription
        assertTrue("$said", said.toString().contains("2"))
        number.count = 0
        number.describe(help, null, help.text)
        assertEquals(null, if (Build.VERSION.SDK_INT >= 30) help.stateDescription else help.contentDescription)
    }
}

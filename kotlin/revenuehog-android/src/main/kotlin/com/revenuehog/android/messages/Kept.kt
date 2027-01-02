package com.revenuehog.android.messages

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import com.revenuehog.android.StopSwitch
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One text that the SDK keeps outside of its settings. */
internal interface Kept {
    /** Empty when there is none. Null when nobody can say now. */
    fun read(): String?

    /** Returns whether it is there from now on. An empty one is gone for good. */
    fun write(text: String): Boolean
}

/** Is replaced as a whole or not at all, also when the process ends in between. */
internal class KeptFile(private val file: File) : Kept {
    override fun read(): String? = try {
        file.readText()
    } catch (_: FileNotFoundException) {
        // The same exception stands for a file that cannot be opened.
        if (file.exists()) null else ""
    } catch (_: IOException) {
        null
    }

    override fun write(text: String): Boolean {
        if (text.isEmpty()) return file.delete() || !file.exists()
        val fresh = File(file.path + ".new")
        return try {
            file.parentFile?.mkdirs()
            FileOutputStream(fresh).use {
                it.write(text.toByteArray())
                it.fd.sync()
            }
            fresh.renameTo(file)
        } catch (_: IOException) {
            fresh.delete()
            false
        }
    }
}

/** Is empty and takes nothing once the switch was used. */
internal class StoppableKept(private val inner: Kept, private val stopSwitch: StopSwitch) : Kept {
    override fun read(): String? = stopSwitch.unlessStopped(inner::read)

    override fun write(text: String): Boolean = stopSwitch.unlessStopped { inner.write(text) } ?: false
}

/** Makes a text unreadable for everything but this app on this device. */
internal interface Seal {
    /** Throws when it does not work. */
    fun close(text: String): String

    /** Null when nobody can open it ever again. Throws when it does not work now. */
    fun open(sealed: String): String?

    fun forget()
}

/** What [inner] holds is sealed, where the device can do that. It is opened once and then known. */
internal class SealedKept(private val inner: Kept, private val seal: Seal) : Kept {
    private var known: String? = null

    @Synchronized
    override fun read(): String? = known ?: readNow().also { known = it }

    private fun readNow(): String? {
        val text = inner.read() ?: return null
        return when {
            text.startsWith(SEALED) -> try {
                seal.open(text.removePrefix(SEALED)).orEmpty()
            } catch (_: Throwable) {
                null
            }
            else -> text.removePrefix(OPEN)
        }
    }

    @Synchronized
    override fun write(text: String): Boolean {
        val sealed = when {
            text.isEmpty() -> ""
            else -> try {
                SEALED + seal.close(text)
            } catch (_: Throwable) {
                // Some devices have a broken Keystore. Nobody but the app gets at its files either.
                OPEN + text
            }
        }
        val hadSome = text.isEmpty() && inner.read() != ""
        if (!inner.write(sealed)) return false
        known = text
        if (hadSome) runCatching(seal::forget)
        return true
    }

    private companion object {
        const val SEALED = "sealed:"
        const val OPEN = "open:"
    }
}

/** With a key that the Android Keystore never gives away, and that no backup contains. */
internal class KeystoreSeal : Seal {
    private val store: KeyStore by lazy { KeyStore.getInstance(PROVIDER).apply { load(null) } }

    override fun close(text: String): String {
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, key() ?: fresh())
        // The Keystore makes up the first bytes.
        return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
    }

    override fun open(sealed: String): String? {
        try {
            val key = key() ?: return null
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
            return String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
        } catch (_: UnrecoverableKeyException) {
        } catch (_: KeyPermanentlyInvalidatedException) {
        } catch (_: BadPaddingException) {
        } catch (_: IllegalArgumentException) {
            // It is no text of ours.
        }
        return null
    }

    override fun forget() = store.deleteEntry(ALIAS)

    private fun key(): SecretKey? = store.getKey(ALIAS, null) as SecretKey?

    private fun fresh(): SecretKey {
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        val what = KeyGenParameterSpec.Builder(ALIAS, purposes)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply { init(what) }.generateKey()
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "revenuehog_messages"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/** What the messages need on the device. */
internal class MessageFiles(private val keys: Kept, private val messages: Kept) {
    val ring = KeyRing(keys)
    val outbox = Outbox(messages)

    /** The same files for a client that can be stopped. */
    fun until(stopSwitch: StopSwitch) = MessageFiles(StoppableKept(keys, stopSwitch), StoppableKept(messages, stopSwitch))

    fun erase() {
        messages.write("")
        keys.write("")
    }

    companion object {
        /** In a folder that Android leaves out of backups. Another phone could do nothing with them. */
        fun of(app: Context) = MessageFiles(
            SealedKept(KeptFile(File(app.noBackupFilesDir, "revenuehog-message-keys")), KeystoreSeal()),
            KeptFile(File(app.noBackupFilesDir, "revenuehog-messages.json")),
        )
    }
}

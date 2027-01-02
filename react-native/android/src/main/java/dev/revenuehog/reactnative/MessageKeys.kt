package dev.revenuehog.reactnative

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Where the keys to the messages of a person live: in a file that the Android Keystore seals, in a
 * folder that no backup contains. What they say, and whose they are, is the business of JavaScript
 * (src/messageStore.ts). The Kotlin SDK keeps its own the same way (messages/Kept.kt), under other
 * names, in case an app has both. Used from one thread.
 */
internal class MessageKeys private constructor(private val file: File) {
  private val store: KeyStore by lazy { KeyStore.getInstance(PROVIDER).apply { load(null) } }

  /** Empty when there are none. Throws when nobody can say now. */
  fun read(): String {
    if (!file.exists()) return ""
    val text = file.readText()
    if (!text.startsWith(SEALED)) return text.removePrefix(OPEN)
    return open(text.removePrefix(SEALED)).orEmpty()
  }

  /** Replaces them as a whole or not at all. Throws when they are not there from now on. */
  fun keep(text: String) {
    if (text.isEmpty()) {
      if (!file.exists()) return
      if (!file.delete()) throw IOException("the file stays")
      // Without the file it opens nothing.
      runCatching { store.deleteEntry(ALIAS) }
      return
    }
    val sealed =
        try {
          SEALED + close(text)
        } catch (_: Throwable) {
          // Some devices have a broken Keystore. Nobody but the app gets at its files either.
          OPEN + text
        }
    val fresh = File(file.path + ".new")
    FileOutputStream(fresh).use {
      it.write(sealed.toByteArray())
      it.fd.sync()
    }
    if (!fresh.renameTo(file)) throw IOException("the file could not be replaced")
  }

  private fun close(text: String): String {
    val cipher = Cipher.getInstance(CIPHER)
    cipher.init(Cipher.ENCRYPT_MODE, key() ?: newKey())
    // The Keystore makes up the first bytes.
    return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
  }

  /** Null when nobody can open it ever again. Throws when it does not work now. */
  private fun open(sealed: String): String? =
      try {
        key()?.let { key ->
          val bytes = Base64.decode(sealed, Base64.NO_WRAP)
          val cipher = Cipher.getInstance(CIPHER)
          cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
          String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
        }
      } catch (_: UnrecoverableKeyException) {
        null
      } catch (_: KeyPermanentlyInvalidatedException) {
        null
      } catch (_: BadPaddingException) {
        null
      } catch (_: IllegalArgumentException) {
        // It is no text of ours.
        null
      }

  private fun key(): SecretKey? = store.getKey(ALIAS, null) as SecretKey?

  private fun newKey(): SecretKey {
    val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    val spec =
        KeyGenParameterSpec.Builder(ALIAS, purposes)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        .apply { init(spec) }
        .generateKey()
  }

  companion object {
    private const val PROVIDER = "AndroidKeyStore"
    private const val ALIAS = "revenuehog_rn_messages"
    private const val CIPHER = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val SEALED = "sealed:"
    private const val OPEN = "open:"

    fun of(app: Context) = MessageKeys(File(app.noBackupFilesDir, "revenuehog-rn-message-keys"))

    /** 32 random bytes, which are 43 characters. */
    fun random(): String {
      val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
      return Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    }
  }
}

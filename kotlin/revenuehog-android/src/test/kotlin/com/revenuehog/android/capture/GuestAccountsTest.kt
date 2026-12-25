package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The part of Firebase Authentication the SDK asks, under other names. */
class GuestAccountsTest {
    abstract class User {
        abstract fun getUid(): String
        abstract fun isAnonymous(): Boolean
    }

    /** The class behind it is not public in Firebase. */
    private class Account(private val id: String, private val anonymous: Boolean) : User() {
        override fun getUid() = id
        override fun isAnonymous() = anonymous
    }

    class Auth {
        fun getCurrentUser(): User? = user

        companion object {
            var isSetUp = true
            var user: User? = null
            var timesAsked = 0

            @JvmStatic
            fun getInstance(): Auth {
                timesAsked++
                check(isSetUp) { "Default FirebaseApp is not initialized in this process" }
                return Auth()
            }
        }
    }

    private val id = "Zx81Kq0aBcDeFgHiJkLmNoPqRs27"

    private fun ask(id: String, user: User?, isSetUp: Boolean = true): Boolean? {
        Auth.user = user
        Auth.isSetUp = isSetUp
        Auth.timesAsked = 0
        return GuestAccounts.isGuest(id) {
            when (it) {
                "com.google.firebase.auth.FirebaseAuth" -> Auth::class.java
                "com.google.firebase.auth.FirebaseUser" -> User::class.java
                else -> throw ClassNotFoundException(it)
            }
        }
    }

    @Test
    fun `an anonymous account and a real one`() {
        assertEquals(28, id.length)
        assertEquals(true, ask(id, Account(id, anonymous = true)))
        assertEquals(false, ask(id, Account(id, anonymous = false)))
    }

    @Test
    fun `nobody or somebody else is signed in`() {
        assertNull(ask(id, null))
        assertNull(ask(id, Account("Another0aBcDeFgHiJkLmNoPqRs2", anonymous = true)))
    }

    @Test
    fun `an app without Firebase, or one that has not set it up`() {
        assertNull(GuestAccounts.isGuest(id))
        assertNull(ask(id, Account(id, anonymous = true), isSetUp = false))
    }

    @Test
    fun `Firebase is not asked about other IDs`() {
        for (other in listOf("user_42", "", "é".repeat(28), id + "x", id.replace('B', '-'))) {
            assertNull(other, ask(other, Account(other, anonymous = true)))
            assertEquals(other, 0, Auth.timesAsked)
        }
    }
}

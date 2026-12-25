package dev.revenuehog.reactnative.capture

/**
 * The anonymous accounts of Firebase Authentication. Firebase gives everybody
 * who has not signed in an ID like any other, and most people get a new one
 * when they sign in.
 *
 * The SDK does not depend on Firebase. It finds it by name, and only asks about
 * the ID the app itself has just reported.
 */
internal object GuestAccounts {
    private const val AUTH = "com.google.firebase.auth.FirebaseAuth"
    private const val USER = "com.google.firebase.auth.FirebaseUser"

    /**
     * Whether this ID is the one of an anonymous account. Null when Firebase is
     * not in the app, or when it is not the ID of the current Firebase user.
     */
    fun isGuest(userId: String, classNamed: (String) -> Class<*> = { Class.forName(it) }): Boolean? {
        // The IDs Firebase makes up. Nothing is touched for any other.
        if (userId.length != 28 || !userId.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' }) return null
        return try {
            val auth = classNamed(AUTH)
            val user = classNamed(USER)
            // Throws in an app that has not set Firebase up.
            val current = auth.getMethod("getCurrentUser").invoke(auth.getMethod("getInstance").invoke(null))
            when {
                current == null || user.getMethod("getUid").invoke(current) != userId -> null
                else -> user.getMethod("isAnonymous").invoke(current) as? Boolean
            }
        } catch (_: Throwable) {
            null
        }
    }
}

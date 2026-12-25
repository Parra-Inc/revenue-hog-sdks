package dev.revenuehog.reactnative.capture

/**
 * Where a permission stands, as far as an app can tell: whether it is granted,
 * and whether the system suggests explaining it before asking again. Android
 * keeps no "not asked yet". What the two say after each step (Android 17):
 *
 * | What happened                                       | Granted | Explain |
 * |-----------------------------------------------------|---------|---------|
 * | Never asked, or the question was dismissed          | no      | no      |
 * | Refused once                                        | no      | yes     |
 * | Refused twice, the system does not ask again        | no      | no      |
 * | "Don't allow" chosen in Settings                    | no      | yes     |
 * | "Ask every time" chosen in Settings                 | no      | no      |
 * | "Only this time" ran out, or an unused app was reset | no     | no      |
 */
internal enum class PermissionStatus(val code: Char) {
    ALLOWED('a'),

    /** Some photos, not all of them. */
    LIMITED('l'),

    /** Not granted, and the system suggests an explanation. */
    EXPLAIN('e'),

    /** Not granted, and nothing more to tell. */
    NOT_GRANTED('n'),
    ;

    /** The answer behind the change from [before], or null when nobody gave one. */
    fun answerSince(before: PermissionStatus, inSettings: Boolean): String? = when {
        this == before -> null
        this == ALLOWED -> "allowed"
        this == LIMITED -> "limited"
        // Taken away again. Android does that by itself too, when a one time
        // permission runs out or an app was not used for months.
        before == ALLOWED || before == LIMITED -> null
        // "Ask every time" opens the question again. The second refusal, which
        // looks the same, can only happen in the question itself.
        this == NOT_GRANTED && inSettings -> null
        else -> "denied"
    }

    companion object {
        fun of(code: Char?): PermissionStatus? = values().firstOrNull { it.code == code }
    }
}

/** What the dashboard calls one permission, and the Android permissions behind it. */
internal class PermissionKind(
    val name: String,
    /** One of these is enough: many apps ask for a part, such as the approximate location. */
    val permissions: List<String>,
    /** Opens only what the person picked. */
    val partial: String? = null,
) {
    fun status(granted: (String) -> Boolean, explain: (String) -> Boolean): PermissionStatus = when {
        permissions.any(granted) -> PermissionStatus.ALLOWED
        partial != null && granted(partial) -> PermissionStatus.LIMITED
        permissions.any(explain) -> PermissionStatus.EXPLAIN
        else -> PermissionStatus.NOT_GRANTED
    }

    companion object {
        const val SELECTED_PHOTOS = "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"

        /**
         * The kinds a person can be asked about on Android [sdk] by an app
         * whose merged manifest holds [declared]. The names are text because
         * an app may compile against an SDK that lacks the newer ones.
         */
        fun of(sdk: Int, declared: Set<String>): List<PermissionKind> {
            fun kind(name: String, vararg permissions: String, partial: String? = null) =
                PermissionKind(
                    name,
                    permissions.map { "android.permission.$it" }.filter { it in declared },
                    partial?.takeIf { it in declared },
                )
            return listOf(
                // Before Android 13 notifications are on without a question.
                if (sdk >= 33) kind("push", "POST_NOTIFICATIONS") else kind("push"),
                kind("camera", "CAMERA"),
                kind("microphone", "RECORD_AUDIO"),
                if (sdk >= 33) {
                    kind("photos", "READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", partial = SELECTED_PHOTOS)
                } else {
                    kind("photos", "READ_EXTERNAL_STORAGE")
                },
                kind("location", "ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION"),
                kind("contacts", "READ_CONTACTS", "WRITE_CONTACTS"),
                kind("calendar", "READ_CALENDAR", "WRITE_CALENDAR"),
            ).filter { it.permissions.isNotEmpty() }
        }
    }
}

/** An answer to a permission question, in the words of the contract. */
internal data class PermissionAnswer(val permission: String, val answer: String, val where: String)

/**
 * Remembers how every permission stood and tells what a person changed since.
 * What it sees for the first time it only remembers. That is also what happens
 * on another [install], a text that changes with a new device (where the old
 * one's backup may have been restored) and with an Android update, because
 * both move permissions without asking anybody.
 */
internal class PermissionMemory(private val memory: Memory, private val install: String) {
    fun update(now: Map<String, PermissionStatus>, inSettings: Boolean): List<PermissionAnswer> {
        val before = read()
        if (now != before) memory.write(KEY, text(now))
        return now.mapNotNull { (permission, status) ->
            val known = before[permission] ?: return@mapNotNull null
            val answer = status.answerSince(known, inSettings) ?: return@mapNotNull null
            PermissionAnswer(permission, answer, if (inSettings) "settings" else "prompt")
        }
    }

    private fun read(): Map<String, PermissionStatus> {
        val stored = memory.read(KEY) ?: return emptyMap()
        if (stored.substringBefore(' ') != install) return emptyMap()
        val known = LinkedHashMap<String, PermissionStatus>()
        for (entry in stored.substringAfter(' ', "").split(',')) {
            val status = PermissionStatus.of(entry.substringAfter('=', "").singleOrNull()) ?: continue
            known[entry.substringBefore('=')] = status
        }
        return known
    }

    private fun text(now: Map<String, PermissionStatus>): String =
        now.entries.joinToString(",", prefix = "$install ") { (permission, status) -> "$permission=${status.code}" }

    companion object {
        const val KEY = "rh_permission_statuses"
    }
}

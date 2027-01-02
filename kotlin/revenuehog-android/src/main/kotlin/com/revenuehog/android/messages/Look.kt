package com.revenuehog.android.messages

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.icu.text.DisplayContext
import android.icu.text.RelativeDateTimeFormatter
import android.icu.util.ULocale
import android.os.Build
import android.text.format.DateFormat
import android.text.format.DateUtils
import android.util.TypedValue
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.ImageButton
import android.widget.TextView
import com.revenuehog.android.FeedbackKind
import com.revenuehog.android.MessageState
import com.revenuehog.android.MessagesOptions
import com.revenuehog.android.R
import com.revenuehog.android.ThreadMessage
import java.util.Calendar
import java.util.Date

/** Colors, sizes and texts of the screen, in the theme and the language of [context]. */
internal class Look(val context: Context, tint: Int?) {
    private val density = context.resources.displayMetrics.density

    val tint: Int = tint ?: accent(context)
    val text = color(android.R.attr.textColorPrimary, Color.BLACK)
    val quiet = color(android.R.attr.textColorSecondary, Color.GRAY)
    val background = color(android.R.attr.colorBackground, Color.WHITE)
    val isDark = isDark(background)

    /** [tint] for words, as long as they can be read in it. */
    val word = if (contrast(this.tint, background) >= 4.5) this.tint else text

    /** For the button that deletes. Android 8 is the first with such a color in its themes. */
    val warning = if (isDark) 0xFFF2B8B5.toInt() else 0xFFB3261E.toInt()

    fun dp(value: Int): Int = (value * density + 0.5f).toInt()

    /** At the largest sizes the notes would leave no room for the messages, so they scroll with them. */
    val isLargeType: Boolean get() = context.resources.configuration.fontScale >= 1.5f

    private fun color(attribute: Int, otherwise: Int): Int = color(context, attribute) ?: otherwise

    /** A filled shape with round corners. */
    fun shape(fill: Int, radius: Int, line: Int? = null) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radius).toFloat()
        line?.let { setStroke(dp(1), it) }
    }

    /** What a button shows under a finger. */
    fun pressed(content: Drawable? = null, mask: Drawable? = null): Drawable =
        RippleDrawable(ColorStateList.valueOf(withAlpha(text, 0.15f)), content, mask)

    fun label(size: Float, color: Int = text) = TextView(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        setTextColor(color)
    }

    /** A button that is an icon, in the size a finger needs. */
    fun icon(drawable: Int, name: Int, onClick: () -> Unit) = ImageButton(context).apply {
        setImageResource(drawable)
        imageTintList = ColorStateList.valueOf(text)
        background = pressed()
        contentDescription = context.getString(name)
        minimumWidth = dp(48)
        minimumHeight = dp(48)
        setOnClickListener { onClick() }
    }

    /** The button that sends: a disc with an arrow, with a little room around it. */
    fun round(fill: Int): Drawable = pressed(InsetDrawable(shape(fill, 20), dp(6)))

    /** A button that is a word. */
    fun button(name: Int, color: Int, onClick: () -> Unit) = label(14f, color).apply {
        setText(name)
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        gravity = Gravity.CENTER
        minHeight = dp(48)
        minWidth = dp(48)
        setPadding(dp(8), 0, dp(8), 0)
        background = pressed(mask = shape(Color.WHITE, 8))
        setOnClickListener { onClick() }
        accessibilityDelegate = object : View.AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                info.className = Button::class.java.name
            }
        }
    }

    // ── texts ───────────────────────────────────────────────────────────────

    fun string(id: Int): String = context.getString(id)

    fun state(state: MessageState): String? = when (state) {
        MessageState.SENT -> null
        MessageState.SENDING -> string(R.string.revenuehog_messages_sending)
        MessageState.WAITING -> string(R.string.revenuehog_messages_waiting)
        MessageState.NOT_SENT -> string(R.string.revenuehog_messages_not_sent)
    }

    fun about(kind: FeedbackKind): String = string(
        when (kind) {
            FeedbackKind.QUESTION -> R.string.revenuehog_messages_about_question
            FeedbackKind.BUG -> R.string.revenuehog_messages_about_bug
            FeedbackKind.IDEA -> R.string.revenuehog_messages_about_idea
            FeedbackKind.PRAISE -> R.string.revenuehog_messages_about_praise
        },
    )

    fun writer(message: ThreadMessage): String = string(
        if (message.author == ThreadMessage.Author.CUSTOMER) R.string.revenuehog_messages_you else R.string.revenuehog_messages_team,
    )

    /** "You, 9:41, text", and what there is [more] to say. */
    fun spoken(message: ThreadMessage, vararg more: String?): String =
        listOfNotNull(writer(message), short(message.date), message.text, *more).joinToString(", ")

    fun time(date: Date): String = DateFormat.getTimeFormat(context).format(date)

    /** "Today" and "Yesterday", and the date of every other day. */
    fun day(date: Date): String {
        val direction = when {
            DateUtils.isToday(date.time) -> RelativeDateTimeFormatter.Direction.THIS
            DateUtils.isToday(date.time + DateUtils.DAY_IN_MILLIS) -> RelativeDateTimeFormatter.Direction.LAST
            else -> return DateFormat.getMediumDateFormat(context).format(date)
        }
        return RelativeDateTimeFormatter.getInstance(
            ULocale.forLocale(context.resources.configuration.locales[0]), null,
            RelativeDateTimeFormatter.Style.LONG, DisplayContext.CAPITALIZATION_FOR_BEGINNING_OF_SENTENCE,
        ).format(direction, RelativeDateTimeFormatter.AbsoluteUnit.DAY)
    }

    /** The time today, and the day before that. */
    fun short(date: Date): String = if (DateUtils.isToday(date.time)) time(date) else day(date)

    companion object {
        /**
         * [context] with the light or the dark colors. Everything else of its
         * theme stays, such as the accent color and the font.
         */
        fun themed(context: Context, options: MessagesOptions): Context {
            val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
            return ContextThemeWrapper(context, overlay(options.isDark ?: (night == Configuration.UI_MODE_NIGHT_YES)))
        }

        fun overlay(isDark: Boolean): Int =
            if (isDark) android.R.style.ThemeOverlay_Material_Dark else android.R.style.ThemeOverlay_Material_Light

        fun accent(context: Context): Int = color(context, android.R.attr.colorAccent) ?: 0xFF1A73E8.toInt()

        fun color(context: Context, attribute: Int): Int? {
            val value = TypedValue()
            if (!context.theme.resolveAttribute(attribute, value, true)) return null
            val id = value.resourceId
            return if (id != 0) runCatching { context.getColorStateList(id).defaultColor }.getOrNull() else value.data
        }

        fun isDark(color: Int): Boolean = Color.luminance(color) < 0.4f

        /** From 1 to 21, as in the guidelines for accessible pages. */
        fun contrast(one: Int, other: Int): Double {
            val (dark, light) = listOf(Color.luminance(one), Color.luminance(other)).sorted()
            return (light + 0.05) / (dark + 0.05)
        }

        fun withAlpha(color: Int, alpha: Float): Int =
            Color.argb((alpha * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color))

        fun beginsDay(date: Date, before: Date?): Boolean {
            if (before == null) return true
            val one = Calendar.getInstance().apply { time = date }
            val other = Calendar.getInstance().apply { time = before }
            return listOf(Calendar.YEAR, Calendar.DAY_OF_YEAR).any { one.get(it) != other.get(it) }
        }
    }
}

/** For a screen reader, next to what the view is called. Older ones only read its description. */
internal fun View.describe(name: CharSequence?, state: String?) {
    if (Build.VERSION.SDK_INT >= 30) {
        contentDescription = name
        stateDescription = state
    } else {
        contentDescription = listOfNotNull(name, state).joinToString(", ").ifEmpty { null }
    }
}

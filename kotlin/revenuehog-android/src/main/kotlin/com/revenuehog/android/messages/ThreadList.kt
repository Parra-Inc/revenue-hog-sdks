package com.revenuehog.android.messages

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Typeface
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import com.revenuehog.android.MessageThread

/** The threads of somebody who has more than one. */
@SuppressLint("ViewConstructor")
internal class ThreadList(private val look: Look, onOpen: (String) -> Unit) : ListView(look.context) {
    private var threads = emptyList<MessageThread>()

    private val rows = object : BaseAdapter() {
        override fun getCount(): Int = threads.size
        override fun getItem(position: Int): MessageThread = threads[position]
        override fun getItemId(position: Int): Long = position.toLong()
        override fun getView(position: Int, old: View?, parent: ViewGroup?): View =
            (old as? Row ?: Row(context)).apply { show(threads[position]) }
    }

    init {
        adapter = rows
        setOnItemClickListener { _, _, position, _ -> threads.getOrNull(position)?.let { onOpen(it.id) } }
    }

    fun show(next: List<MessageThread>) {
        if (next == threads) return
        threads = next
        rows.notifyDataSetChanged()
    }

    private inner class Row(context: Context) : LinearLayout(context) {
        private val writer = look.label(14f).apply { typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) }
        private val date = look.label(13f, look.quiet)
        private val number = UnreadNumber(context)
        private val badge = ImageView(context)
        private val text = look.label(16f).apply {
            maxLines = 2
            // On the side of the screen's language, whatever this is written in.
            textAlignment = TEXT_ALIGNMENT_VIEW_START
            ellipsize = TextUtils.TruncateAt.END
        }
        private val state = look.label(13f, look.quiet)

        init {
            val fill = ViewGroup.LayoutParams.MATCH_PARENT
            val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
            orientation = VERTICAL
            minimumHeight = look.dp(64)
            gravity = Gravity.CENTER_VERTICAL
            setPadding(look.dp(16), look.dp(12), look.dp(16), look.dp(12))
            val top = LinearLayout(context).apply {
                gravity = Gravity.CENTER_VERTICAL
                addView(writer, LayoutParams(0, wrap, 1f))
                addView(date, wrap, wrap)
                addView(badge, LayoutParams(wrap, wrap).apply { marginStart = look.dp(8) })
            }
            addView(top, fill, wrap)
            addView(text, LayoutParams(fill, wrap).apply { topMargin = look.dp(4) })
            addView(state, LayoutParams(fill, wrap).apply { topMargin = look.dp(4) })
            // The row says all of it.
            for (part in listOf(top, text, state)) part.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }

        fun show(thread: MessageThread) {
            val last = thread.last
            writer.text = look.writer(last)
            date.text = look.short(last.date)
            text.text = last.text
            text.setTextColor(if (thread.unread > 0) look.text else look.quiet)
            val said = look.state(last.state)
            state.text = said
            state.visibility = if (said == null) GONE else VISIBLE
            number.count = thread.unread
            // Measures again, also when only the number in it is another one.
            badge.setImageDrawable(null)
            badge.setImageDrawable(number)
            badge.visibility = if (thread.unread > 0) VISIBLE else GONE
            number.describe(this, look.spoken(last, said), null)
        }
    }
}

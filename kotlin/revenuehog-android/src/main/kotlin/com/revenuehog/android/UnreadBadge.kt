@file:JvmName("UnreadBadge")

package com.revenuehog.android

import android.view.View
import android.widget.TextView
import com.revenuehog.android.messages.UnreadNumber

/**
 * Puts the number of unread messages on a button, in its upper corner, and
 * nothing when there are none. Once is enough for the life of the view. On the
 * main thread.
 *
 * ```kotlin
 * help.setOnClickListener { RevenueHog.presentMessages(this) }
 * help.revenueHogUnreadBadge()
 * ```
 */
fun View.revenueHogUnreadBadge() {
    if (getTag(R.id.revenuehog_unread_badge) != null) return
    val badge = Badge(this)
    setTag(R.id.revenuehog_unread_badge, badge)
    addOnAttachStateChangeListener(badge)
    addOnLayoutChangeListener(badge)
    if (isAttachedToWindow) badge.onViewAttachedToWindow(this)
}

/** Listens as long as its view is in a window. */
private class Badge(private val view: View) : View.OnAttachStateChangeListener, View.OnLayoutChangeListener {
    private val number = UnreadNumber(view.context)
    private var listening: AutoCloseable? = null

    /** What the view was called before there was something unread. */
    private var name: CharSequence? = null

    override fun onViewAttachedToWindow(v: View) {
        listening = listening ?: RevenueHog.unreadMessages(::show)
    }

    override fun onViewDetachedFromWindow(v: View) {
        listening?.close()
        listening = null
    }

    override fun onLayoutChange(
        v: View, left: Int, top: Int, right: Int, bottom: Int, oldLeft: Int, oldTop: Int, oldRight: Int, oldBottom: Int,
    ) = place()

    private fun show(count: Int) {
        if (count == number.count) return
        if (number.count == 0) {
            name = view.contentDescription
            view.overlay.add(number)
        }
        number.count = count
        place()
        if (count == 0) view.overlay.remove(number)
        number.describe(view, name, (view as? TextView)?.text)
    }

    private fun place() {
        val width = number.intrinsicWidth
        val x = if (view.layoutDirection == View.LAYOUT_DIRECTION_RTL) 0 else view.width - width
        number.setBounds(x, 0, x + width, number.intrinsicHeight)
        view.invalidate()
    }
}

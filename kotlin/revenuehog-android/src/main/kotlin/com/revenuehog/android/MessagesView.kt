package com.revenuehog.android

import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Parcelable
import android.text.TextUtils
import android.util.AttributeSet
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import com.revenuehog.android.messages.Look
import com.revenuehog.android.messages.MessagesModel
import com.revenuehog.android.messages.NotLoaded
import com.revenuehog.android.messages.OutgoingMessage
import com.revenuehog.android.messages.ThreadList
import com.revenuehog.android.messages.ThreadPage
import com.revenuehog.android.messages.activityOf

/**
 * The messages between the person and the team, for your own navigation. In a
 * layout, in code, or in Compose:
 *
 * ```kotlin
 * AndroidView(factory = { MessagesView(it) }, modifier = Modifier.fillMaxSize())
 * ```
 *
 * Somebody with several threads gets a list, and everybody else the thread itself
 * with a text field. [RevenueHog.presentMessages] shows the same on a screen of
 * its own. Give the view a fixed height or the rest of the screen: it scrolls by
 * itself. It keeps clear of the keyboard and the system bars where it touches them.
 *
 * With an `android:id`, a rotation keeps the open thread and the text in the field.
 */
class MessagesView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : FrameLayout(context, attrs) {
    constructor(context: Context, options: MessagesOptions) : this(context) {
        this.options = options
    }

    /** What the app decides. Another value begins the screen anew. */
    var options: MessagesOptions = MessagesOptions()
        set(value) {
            if (value == field) return
            field = value
            if (screen != null) begin()
        }

    /** Is there when the view has a screen for itself, which then can be closed. */
    internal var onClose: (() -> Unit)? = null

    private var screen: Screen? = null

    /** From before a rotation, until there is a screen to put it on. */
    private var saved: Bundle? = null
    private var isActive = false

    private val watcher = Watcher()

    /**
     * Goes from a thread back to the list. Returns false when there is nothing to
     * go back to, and then it is your turn. Android 13 and later do this by
     * themselves if your app has `enableOnBackInvokedCallback`.
     */
    fun goBack(): Boolean = screen?.goBack() ?: false

    private fun begin() {
        screen?.end()
        screen = Screen().also { it.begin() }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (isInEditMode) return
        if (screen == null) begin() else screen?.goOn()
        viewTreeObserver.addOnGlobalLayoutListener(watcher)
        viewTreeObserver.addOnScrollChangedListener(watcher)
    }

    override fun onDetachedFromWindow() {
        viewTreeObserver.removeOnGlobalLayoutListener(watcher)
        viewTreeObserver.removeOnScrollChangedListener(watcher)
        screen?.pause()
        super.onDetachedFromWindow()
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
        super.onVisibilityAggregated(isVisible)
        isActive = isVisible
        screen?.refresh()
    }

    // ── what outlives a rotation ────────────────────────────────────────────

    override fun onSaveInstanceState(): Parcelable = Bundle().apply {
        putParcelable(SUPER, super.onSaveInstanceState())
        putBundle(SCREEN, screen?.save() ?: saved)
    }

    override fun onRestoreInstanceState(state: Parcelable?) {
        val bundle = state as? Bundle ?: return super.onRestoreInstanceState(state)
        @Suppress("DEPRECATION")
        super.onRestoreInstanceState(bundle.getParcelable(SUPER))
        saved = bundle.getBundle(SCREEN)
        if (screen != null) begin()
    }

    // ── room ────────────────────────────────────────────────────────────────

    private inner class Watcher : ViewTreeObserver.OnGlobalLayoutListener, ViewTreeObserver.OnScrollChangedListener {
        override fun onGlobalLayout() {
            keepClear()
            screen?.noteVisible()
        }

        override fun onScrollChanged() {
            screen?.noteVisible()
        }
    }

    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        // Also when nothing is laid out again because of them.
        post(::keepClear)
        return super.onApplyWindowInsets(insets)
    }

    /**
     * Leaves out what the system bars and the keyboard cover of this view. Only
     * that counts, because the views around it may have made room already.
     */
    private fun keepClear() {
        val insets = rootWindowInsets ?: return
        val place = IntArray(2).also(::getLocationInWindow)
        val covered = covered(insets)
        val left = maxOf(0, covered[0] - place[0])
        val top = maxOf(0, covered[1] - place[1])
        val right = maxOf(0, covered[2] - (rootView.width - place[0] - width))
        val bottom = maxOf(0, covered[3] - (rootView.height - place[1] - height))
        if (left != paddingLeft || top != paddingTop || right != paddingRight || bottom != paddingBottom) {
            setPadding(left, top, right, bottom)
            screen?.refresh()
        }
    }

    /** From each side of the window. */
    @Suppress("DEPRECATION")
    private fun covered(insets: WindowInsets): IntArray {
        if (Build.VERSION.SDK_INT < 30) {
            return with(insets) { intArrayOf(systemWindowInsetLeft, systemWindowInsetTop, systemWindowInsetRight, systemWindowInsetBottom) }
        }
        val mode = activityOf(context)?.window?.attributes?.softInputMode ?: 0
        // Android moves such a window as a whole.
        val pans = mode and WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST == WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN
        val bars = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
        return insets.getInsets(if (pans) bars else bars or WindowInsets.Type.ime())
            .run { intArrayOf(left, top, right, bottom) }
    }

    // ── the screen ──────────────────────────────────────────────────────────

    /** Everything that depends on [options]. */
    @SuppressLint("ClickableViewAccessibility")
    private inner class Screen {
        private val look = Look(Look.themed(context, options), options.tint)
        private val model = RevenueHog.messagesModel()
        private val bar = LinearLayout(look.context)
        private val title = look.label(20f)
        private val back = look.icon(R.drawable.revenuehog_back, R.string.revenuehog_messages_back) { goBack() }
        private val close = look.icon(R.drawable.revenuehog_close, R.string.revenuehog_messages_close) { onClose?.invoke() }
        private val new = look.icon(R.drawable.revenuehog_new, R.string.revenuehog_messages_new) { open(null) }
        private val content = FrameLayout(look.context)

        private val list = ThreadList(look, ::open)
        private val loading = FrameLayout(look.context)
        private val notLoaded = NotLoaded(look) { model.ask(ALL) }

        /**
         * What the screen begins with: [list] or a [ThreadPage]. It stays while the
         * person is in another thread, and is looked at again when they come back.
         */
        private var start: View? = null

        /** What was opened from there. */
        private var opened: ThreadPage? = null
        private var person = model.person
        private var hasAskedForAll = false

        /** An [OnBackInvokedCallback], which Android 12 does not know. */
        private var backCallback: Any? = null

        private val page: View? get() = opened ?: start

        /** The keyboard of a phone on its side leaves room for the text field and not much else. */
        private val isTight: Boolean get() = height > 0 && height - paddingTop - paddingBottom < look.dp(220)

        fun begin() {
            removeAllViews()
            setBackgroundColor(look.background)
            val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
            val fill = ViewGroup.LayoutParams.MATCH_PARENT
            title.apply {
                typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                setPadding(look.dp(12), 0, look.dp(12), 0)
                if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
            }
            bar.apply {
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = look.dp(56)
                setPadding(look.dp(4), 0, look.dp(4), 0)
                addView(back, look.dp(48), look.dp(48))
                addView(close, look.dp(48), look.dp(48))
                addView(title, LinearLayout.LayoutParams(0, wrap, 1f))
                addView(new, look.dp(48), look.dp(48))
            }
            val spinner = ProgressBar(look.context).apply { indeterminateTintList = ColorStateList.valueOf(look.tint) }
            loading.addView(spinner, LayoutParams(wrap, wrap, Gravity.CENTER))
            addView(
                LinearLayout(look.context).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(bar, fill, wrap)
                    addView(content, LinearLayout.LayoutParams(fill, 0, 1f))
                },
                fill, fill,
            )
            model.onChange = ::refresh
            restore()
            goOn()
        }

        /** The view is in a window. */
        fun goOn() {
            model.start()
            refresh()
        }

        fun pause() {
            model.stop()
            listenToBack(false)
        }

        fun end() {
            pause()
            model.onChange = { }
        }

        fun refresh() {
            val here = model.person
            if (here != person) {
                // Somebody signed out. Their text is not for the next one.
                person = here
                start = null
                opened = null
            }
            // The list is about somebody who has nothing in it any more.
            if (start === list && model.news.threads.isEmpty()) start = null
            if (start == null) decide()
            (page as? ThreadPage)?.refresh()
            show()
            ask()
        }

        private fun decide() {
            val news = model.news
            // Without an answer there is what this device knows. Nobody needs a
            // connection for a first message, which waits.
            val isReady = news.isKnown || (model.failed && (news.threads.isNotEmpty() || !news.hasWritten))
            if (!isReady) return
            val thread = news.threads.firstOrNull()?.id
            start = when {
                news.threads.size > 1 -> list
                start.let { it is ThreadPage && it.current == thread } -> start
                else -> threadPage(thread)
            }
        }

        private fun threadPage(thread: String?) = ThreadPage(look, model, options, thread) { ask() }

        private fun open(thread: String?) {
            opened = threadPage(thread)
            refresh()
        }

        fun goBack(): Boolean {
            if (opened == null) return false
            opened = null
            decide()
            refresh()
            return true
        }

        private fun show() {
            val page = page
            val view = page ?: if (model.failed) notLoaded else loading
            if (content.getChildAt(0) !== view) {
                content.removeAllViews()
                content.addView(view)
            }
            list.show(model.news.threads)
            (page as? ThreadPage)?.let {
                it.isActive = isActive
                it.isTight = isTight
            }
            val isNew = opened != null && opened?.current == null
            title.text = when {
                isNew -> look.string(R.string.revenuehog_messages_new)
                onClose != null -> options.title ?: look.string(R.string.revenuehog_messages_title)
                else -> options.title
            }
            val beginsAnother = page === list || (opened == null && (page as? ThreadPage)?.current != null)
            new.visibility = if (beginsAnother && model.news.isOn) VISIBLE else GONE
            back.visibility = if (opened != null) VISIBLE else GONE
            close.visibility = if (opened == null && onClose != null) VISIBLE else GONE
            val isBarEmpty = title.text.isNullOrEmpty() && listOf(new, back, close).all { it.visibility == GONE }
            bar.visibility = if (isBarEmpty || isTight) GONE else VISIBLE
            listenToBack(opened != null && isActive)
        }

        private fun ask() {
            if (!isActive || !isAttachedToWindow) {
                hasAskedForAll = false
                return model.askAbout(null)
            }
            val thread = page as? ThreadPage
            if (thread == null) {
                hasAskedForAll = true
                return model.askAbout(ALL)
            }
            if (!hasAskedForAll) {
                // Messages may be on or off since the last time, and there may be a thread from another device.
                hasAskedForAll = true
                model.ask(ALL)
            }
            // The server does not know the other ones yet.
            model.askAbout(thread.current?.takeUnless(OutgoingMessage::isNew)?.let { MessagesModel.Subject(it) })
        }

        fun noteVisible() {
            (page as? ThreadPage)?.noteVisible()
        }

        private fun listenToBack(listens: Boolean) {
            if (Build.VERSION.SDK_INT < 33 || listens == (backCallback != null)) return
            backCallback = if (listens) startListening() else null.also { stopListening() }
        }

        @TargetApi(33)
        private fun startListening(): Any? {
            val dispatcher = findOnBackInvokedDispatcher() ?: return null
            return OnBackInvokedCallback { goBack() }
                .also { dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it) }
        }

        @TargetApi(33)
        private fun stopListening() {
            (backCallback as? OnBackInvokedCallback)?.let { findOnBackInvokedDispatcher()?.unregisterOnBackInvokedCallback(it) }
        }

        // ── saving ──────────────────────────────────────────────────────────

        fun save() = Bundle().apply {
            putString(PERSON, person)
            putBoolean(IS_OPEN, opened != null)
            putString(OPEN, opened?.current)
            putBundle(
                DRAFTS,
                Bundle().apply {
                    for (page in listOf(start, opened)) if (page is ThreadPage) putString(page.current.orEmpty(), page.draft)
                },
            )
        }

        /** Only for the same person. */
        private fun restore() {
            val state = saved ?: return
            saved = null
            if (person == null || state.getString(PERSON) != person) return
            val drafts = state.getBundle(DRAFTS) ?: Bundle()
            for (thread in drafts.keySet()) {
                val id = thread.ifEmpty { null }
                if (model.draft(id).isEmpty()) model.setDraft(id, drafts.getString(thread).orEmpty())
            }
            if (state.getBoolean(IS_OPEN)) opened = threadPage(state.getString(OPEN))
        }
    }

    private companion object {
        val ALL = MessagesModel.Subject(null)
        const val SUPER = "super"
        const val SCREEN = "screen"
        const val PERSON = "person"
        const val IS_OPEN = "isOpen"
        const val OPEN = "open"
        const val DRAFTS = "drafts"
    }
}

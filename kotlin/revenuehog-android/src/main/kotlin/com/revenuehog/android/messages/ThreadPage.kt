package com.revenuehog.android.messages

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.InputType
import android.text.Spanned
import android.text.TextWatcher
import android.text.style.URLSpan
import android.text.util.Linkify
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import com.revenuehog.android.FeedbackKind
import com.revenuehog.android.MessageState
import com.revenuehog.android.MessagesOptions
import com.revenuehog.android.R
import com.revenuehog.android.ThreadMessage

private const val FILL = ViewGroup.LayoutParams.MATCH_PARENT
private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

/** One thread with its text field. */
@SuppressLint("ViewConstructor")
internal class ThreadPage(
    private val look: Look,
    private val model: MessagesModel,
    private val options: MessagesOptions,
    threadId: String?,
    /** The page is about another thread. */
    private val onThread: () -> Unit,
) : LinearLayout(look.context) {
    /** Null until the first message of a new one. */
    var threadId: String? = threadId
        private set

    val current: String? get() = threadId?.let(model::current)

    /** What is in the field. */
    val draft: String get() = input.text.toString()

    var isActive = false
        set(value) {
            field = value
            noteVisible()
        }

    /** There is hardly any room. */
    var isTight = false
        set(value) {
            if (value == field) return
            field = value
            input.maxLines = if (value) 2 else MOST_LINES
            showNotes()
        }

    private val list = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(look.dp(16), look.dp(8), look.dp(16), look.dp(8))
    }
    private val scroll = EndScroll(context).apply {
        isFillViewport = true
        addView(list, FILL, WRAP)
        onScroll = {
            if (scrollY < look.dp(200)) showOlder()
            noteVisible()
        }
    }

    /** What is in [list], from top to bottom. */
    private var pieces = LinkedHashMap<String, View>()

    /** As many of the newest messages are in [list]. */
    private var most = PAGE
    private var shown = emptyList<ThreadMessage>()

    /** The thread whose draft is in the field. */
    private var drafted = current

    private var visible: Int? = null
    private var seeing: (() -> Unit)? = null
    private val rect = Rect()

    private var kind = FeedbackKind.QUESTION

    private val input = EditText(context).apply {
        background = null
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        setTextColor(look.text)
        setHint(R.string.revenuehog_messages_placeholder)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
            InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI
        maxLines = MOST_LINES
        minHeight = look.dp(48)
        gravity = Gravity.CENTER_VERTICAL or Gravity.START
        setPadding(look.dp(16), look.dp(10), look.dp(16), look.dp(10))
        if (Build.VERSION.SDK_INT >= 29) {
            // Otherwise they have the accent color of the theme, which is not always the app's.
            textCursorDrawable = textCursorDrawable?.mutate()?.apply { setTint(look.tint) }
            textSelectHandle?.mutate()?.let { it.setTint(look.tint); setTextSelectHandle(it) }
        }
        setText(model.draft(current))
        setSelection(text.length)
        setOnFocusChangeListener { _, hasFocus -> if (hasFocus && shown.isNotEmpty()) scroll.toEnd(isSmooth = false) }
        setOnKeyListener { _, code, event ->
            val sends = code == KeyEvent.KEYCODE_ENTER && (event.isCtrlPressed || event.isMetaPressed)
            if (sends && event.action == KeyEvent.ACTION_DOWN) send()
            sends
        }
    }
    private val arrow = look.icon(R.drawable.revenuehog_send, R.string.revenuehog_messages_send, ::send)
    private val tooLong = look.label(13f).apply { setText(R.string.revenuehog_messages_too_long) }
    private val notes = note(null)
    private val noSecrets = note(look.string(R.string.revenuehog_messages_no_secrets))
    private val writing = LinearLayout(context).apply { orientation = VERTICAL }
    private val off = look.label(16f, look.quiet).apply {
        setText(R.string.revenuehog_messages_off)
        gravity = Gravity.CENTER
        minHeight = look.dp(48)
    }

    init {
        orientation = VERTICAL
        // Otherwise the first text that can be selected has the focus, and is scrolled to.
        isFocusableInTouchMode = true
        descendantFocusability = FOCUS_BEFORE_DESCENDANTS
        addView(scroll, LayoutParams(FILL, 0, 1f))
        addView(bottom(), FILL, WRAP)
        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(text: Editable?) {
                model.setDraft(drafted, draft)
                showWhetherItCanBeSent()
            }
        })
        showWhetherItCanBeSent()
        refresh()
    }

    private fun bottom() = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(look.dp(16), look.dp(8), look.dp(12), look.dp(8))
        val line = LinearLayout(context).apply {
            gravity = Gravity.BOTTOM
            val outline = LinearLayout(context).apply {
                background = look.shape(Color.TRANSPARENT, 24, Look.withAlpha(look.text, 0.4f))
                addView(input, FILL, WRAP)
            }
            addView(outline, LayoutParams(0, WRAP, 1f))
            addView(arrow, look.dp(48), look.dp(48))
        }
        writing.addView(line, FILL, WRAP)
        writing.addView(tooLong, FILL, WRAP)
        if (!look.isLargeType) {
            writing.addView(notes, FILL, WRAP)
            writing.addView(noSecrets, FILL, WRAP)
        }
        addView(writing, FILL, WRAP)
        addView(off, FILL, WRAP)
    }

    private fun note(text: String?) = look.label(13f, look.quiet).apply {
        this.text = text
        gravity = Gravity.CENTER
        setPadding(0, look.dp(4), look.dp(4), 0)
    }

    // ── what is there ───────────────────────────────────────────────────────

    /** Shows what the model knows by now. */
    fun refresh() {
        // What is written next begins a new one.
        if (threadId?.let(model::isMissing) == true) moveTo(null)
        if (drafted != current) {
            model.setDraft(drafted, "")
            drafted = current
            model.setDraft(drafted, draft)
        }
        val messages = model.messages(threadId)
        announce(messages)
        fill(messages)
        if (messages.lastOrNull()?.id != shown.lastOrNull()?.id) scroll.toEnd(isSmooth = shown.isNotEmpty())
        shown = messages
        val news = model.news
        if (!news.isOn && input.hasFocus()) {
            context.getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(windowToken, 0)
        }
        writing.visibility = if (news.isOn) VISIBLE else GONE
        off.visibility = if (news.isOn) GONE else VISIBLE
        showNotes()
        noteVisible()
    }

    private fun showNotes() {
        notes.text = options.note
        notes.visibility = if (options.note != null && model.news.replies && !isTight) VISIBLE else GONE
        noSecrets.visibility = if (isTight) GONE else VISIBLE
    }

    private fun moveTo(thread: String?) {
        threadId = thread
        onThread()
    }

    /** Keeps the views of what was there, so that nobody loses their place. */
    private fun fill(messages: List<ThreadMessage>) {
        val old = pieces
        pieces = LinkedHashMap()
        var place = 0
        fun <V : View> piece(key: String, make: () -> V): V {
            @Suppress("UNCHECKED_CAST")
            val view = old.remove(key) as V? ?: make()
            pieces[key] = view
            if (list.getChildAt(place) !== view) {
                list.removeView(view)
                list.addView(view, place)
            }
            place++
            return view
        }
        when {
            messages.isNotEmpty() -> Unit
            threadId == null -> piece("greeting") { greeting() }.let { showGreeting(it) }
            model.failed -> piece("failed") { NotLoaded(look) { model.ask(MessagesModel.Subject(current)) } }
            else -> piece("loading") { loading() }
        }
        val first = maxOf(0, messages.size - most)
        for (i in first until messages.size) {
            val message = messages[i]
            if (Look.beginsDay(message.date, messages.getOrNull(i - 1)?.date)) {
                piece("day ${message.id}") { day() }.text = look.day(message.date)
            }
            piece(message.id) { MessageRow(look, model) }.show(message)
        }
        if (look.isLargeType) {
            piece("note") { notes }
            piece("secrets") { noSecrets }
        }
        old.values.forEach(list::removeView)
    }

    private fun showOlder() {
        if (shown.size <= most) return
        most += PAGE
        scroll.keepPlace()
        fill(shown)
    }

    private fun day() = look.label(13f, look.quiet).apply {
        gravity = Gravity.CENTER
        setPadding(0, look.dp(12), 0, look.dp(12))
        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }

    private fun loading() = LinearLayout(context).apply {
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(0, look.dp(40), 0, 0)
        addView(ProgressBar(context).apply { indeterminateTintList = ColorStateList.valueOf(look.tint) }, WRAP, WRAP)
    }

    private fun greeting() = LinearLayout(context).apply {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(0, look.dp(24), 0, look.dp(24))
        addView(look.label(16f).apply {
            text = options.greeting ?: look.string(R.string.revenuehog_messages_greeting)
            gravity = Gravity.CENTER
        }, WRAP, WRAP)
        addView(look.label(16f, look.quiet).apply {
            setText(R.string.revenuehog_messages_only_read)
            gravity = Gravity.CENTER
            setPadding(0, look.dp(16), 0, 0)
        }, WRAP, WRAP)
        if (options.asksForKind) addView(picker(), WRAP, WRAP)
    }

    private fun showGreeting(greeting: LinearLayout) {
        greeting.getChildAt(1).visibility = if (model.news.replies) GONE else VISIBLE
        greeting.getChildAt(2)?.visibility = if (model.news.isOn) VISIBLE else GONE
    }

    /** What the first message is about. */
    private fun picker() = LinearLayout(context).apply {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(0, look.dp(16), 0, 0)
        val kinds = listOf(FeedbackKind.QUESTION, FeedbackKind.BUG, FeedbackKind.IDEA, FeedbackKind.PRAISE)
        val spinner = Spinner(context).apply {
            id = View.generateViewId()
            isSaveEnabled = false
            minimumHeight = look.dp(48)
            adapter = ArrayAdapter(context, android.R.layout.simple_spinner_item, kinds.map(look::about)).apply {
                setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
            }
            setSelection(kinds.indexOf(kind))
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                    kind = kinds[position]
                }

                override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            }
        }
        addView(look.label(16f, look.quiet).apply {
            setText(R.string.revenuehog_messages_about)
            gravity = Gravity.CENTER
            labelFor = spinner.id
        }, WRAP, WRAP)
        addView(spinner, WRAP, WRAP)
    }

    /** Tells somebody who cannot see it that the team has written. */
    private fun announce(messages: List<ThreadMessage>) {
        if (!isActive || shown.isEmpty()) return
        val known = shown.mapTo(HashSet()) { it.id }
        for (message in messages) {
            if (message.author == ThreadMessage.Author.TEAM && message.id !in known) {
                announceForAccessibility("${look.writer(message)}, ${message.text}")
            }
        }
    }

    // ── seeing ──────────────────────────────────────────────────────────────

    /** Seen is what was on the screen for a second, with the app in front. */
    fun noteVisible() {
        val number = if (isActive) newestVisible() else null
        if (number == visible) return
        visible = number
        seeing?.invoke()
        seeing = number?.let { seq -> model.later(1_000) { current?.let { model.markSeen(it, seq) } } }
    }

    /** The place in the thread of the last message of the team that is on the screen. */
    private fun newestVisible(): Int? {
        for (i in list.childCount - 1 downTo 0) {
            val row = list.getChildAt(i) as? MessageRow ?: continue
            val seq = row.teamId?.let { model.news.numbers[it] } ?: continue
            if (row.height > 0 && row.getLocalVisibleRect(rect)) return seq
        }
        return null
    }

    // ── writing ─────────────────────────────────────────────────────────────

    private val isTooLong: Boolean get() = input.text.length > MessageRules.MOST_CHARACTERS

    private fun showWhetherItCanBeSent() {
        tooLong.visibility = if (isTooLong) VISIBLE else GONE
        val can = !isTooLong && draft.isNotBlank()
        arrow.isEnabled = can
        arrow.background = look.round(if (can) look.tint else Look.withAlpha(look.text, 0.12f))
        val onTint = if (Look.isDark(look.tint)) Color.WHITE else Color.BLACK
        arrow.imageTintList = ColorStateList.valueOf(if (can) onTint else Look.withAlpha(look.text, 0.5f))
    }

    private fun send() {
        if (!arrow.isEnabled) return
        val text = draft
        input.setText("")
        model.send(text, current, if (options.asksForKind) kind else null) { thread ->
            if (thread == null) {
                if (draft.isEmpty()) input.setText(text)
            } else if (threadId == null) {
                moveTo(thread)
            }
            refresh()
        }
    }

    private companion object {
        /** More than these are made when somebody scrolls up to them. */
        const val PAGE = 50
        const val MOST_LINES = 6
    }
}

/** Stays at the end when the keyboard comes, and where it is when something is added above. */
@SuppressLint("ViewConstructor")
private class EndScroll(context: Context) : ScrollView(context) {
    var onScroll: () -> Unit = { }

    private var isAtEnd = true
    private var wantsEnd = false
    private var wantsSmooth = false

    /** From the end of the content. */
    private var place: Int? = null
    private val content: Int get() = getChildAt(0)?.height ?: 0

    fun toEnd(isSmooth: Boolean) {
        wantsEnd = true
        wantsSmooth = isSmooth && (Build.VERSION.SDK_INT < 26 || ValueAnimator.areAnimatorsEnabled())
        requestLayout()
    }

    fun keepPlace() {
        place = content - scrollY
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        val stays = changed && isAtEnd
        super.onLayout(changed, l, t, r, b)
        val end = content + paddingTop + paddingBottom - height
        when {
            // Not on the way to where the end was before the keyboard came.
            wantsEnd && wantsSmooth && isLaidOut -> post { if (!isAtEnd) smoothScrollTo(0, content + paddingTop + paddingBottom - height) }
            wantsEnd || stays -> scrollTo(0, end)
            else -> place?.let { scrollTo(0, content - it) }
        }
        wantsEnd = false
        place = null
        noteEnd()
    }

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
        super.onScrollChanged(l, t, oldl, oldt)
        noteEnd()
        onScroll()
    }

    private fun noteEnd() {
        isAtEnd = scrollY + height >= content - 40
    }
}

/** One message with its time, and with what can be done about one that did not arrive. */
@SuppressLint("ViewConstructor")
private class MessageRow(private val look: Look, private val model: MessagesModel) : LinearLayout(look.context) {
    private var message: ThreadMessage? = null

    /** The ID of a message of the team. Only those count as seen or not. */
    val teamId: String? get() = message?.takeIf { it.author == ThreadMessage.Author.TEAM }?.id

    private val text = look.label(16f).apply {
        setPadding(look.dp(12), look.dp(8), look.dp(12), look.dp(8))
        maxWidth = look.dp(480)
        // Underlined, and in the color that can be read with any tint.
        setLinkTextColor(look.text)
        highlightColor = Look.withAlpha(look.tint, 0.35f)
        setTextIsSelectable(true)
    }
    private val below = look.label(12f, look.quiet).apply { setPadding(look.dp(4), look.dp(4), look.dp(4), 0) }

    /** A screen reader reads it as one. */
    private val block = LinearLayout(context).apply {
        orientation = VERTICAL
        addView(text, WRAP, WRAP)
        addView(below, WRAP, WRAP)
        text.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        below.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
        if (Build.VERSION.SDK_INT >= 28) isScreenReaderFocusable = true
        accessibilityDelegate = object : AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                if (link() == null) return
                info.isClickable = true
                info.addAction(AccessibilityAction.ACTION_CLICK)
            }

            override fun performAccessibilityAction(host: View, action: Int, args: Bundle?): Boolean {
                val link = if (action == AccessibilityNodeInfo.ACTION_CLICK) link() else null
                link?.onClick(text) ?: return super.performAccessibilityAction(host, action, args)
                return true
            }
        }
    }
    private val buttons = LinearLayout(context).apply {
        addView(look.button(R.string.revenuehog_messages_try_again, look.word) { message?.let(model::sendAnew) }, WRAP, WRAP)
        addView(look.button(R.string.revenuehog_messages_delete, look.warning) { message?.let(model::drop) }, WRAP, WRAP)
    }

    init {
        orientation = VERTICAL
        setPadding(0, look.dp(4), 0, look.dp(4))
        addView(block, WRAP, WRAP)
        addView(buttons, WRAP, WRAP)
    }

    fun show(next: ThreadMessage) {
        if (next == message) return
        val isOwn = next.author == ThreadMessage.Author.CUSTOMER
        if (next.author != message?.author) {
            val side = if (isOwn) Gravity.END else Gravity.START
            gravity = side
            block.gravity = side
            val away = look.dp(40)
            setPaddingRelative(if (isOwn) away else 0, paddingTop, if (isOwn) 0 else away, paddingBottom)
            text.background = look.shape(Look.withAlpha(if (isOwn) look.tint else Color.GRAY, 0.2f), 18)
            // Addresses in what the team wrote can be opened.
            text.autoLinkMask = if (isOwn) 0 else Linkify.WEB_URLS or Linkify.EMAIL_ADDRESSES
        }
        if (next.text != message?.text) text.text = next.text
        val state = look.state(next.state)
        below.text = listOfNotNull(look.time(next.date), state).joinToString(" · ")
        block.describe(look.spoken(next), state)
        buttons.visibility = if (next.state == MessageState.NOT_SENT) VISIBLE else GONE
        message = next
    }

    /** The first one in the text. */
    private fun link(): URLSpan? {
        val spanned = text.text as? Spanned ?: return null
        return spanned.getSpans(0, spanned.length, URLSpan::class.java).minByOrNull(spanned::getSpanStart)
    }
}

/** There is no connection, and nothing to show. */
@SuppressLint("ViewConstructor")
internal class NotLoaded(look: Look, tryAgain: () -> Unit) : LinearLayout(look.context) {
    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setPadding(look.dp(16), look.dp(16), look.dp(16), look.dp(16))
        addView(look.label(16f, look.quiet).apply {
            setText(R.string.revenuehog_messages_not_loaded)
            gravity = Gravity.CENTER
        }, WRAP, WRAP)
        addView(look.button(R.string.revenuehog_messages_try_again, look.word, tryAgain), WRAP, WRAP)
    }
}

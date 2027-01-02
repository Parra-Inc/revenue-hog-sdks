package com.revenuehog.android.messages

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsetsController
import com.revenuehog.android.MessagesOptions
import com.revenuehog.android.MessagesView
import com.revenuehog.android.R
import com.revenuehog.android.RevenueHog

/** What `RevenueHog.presentMessages` shows. An activity, so that a rotation and the end of the process leave it as it was. */
internal class MessagesActivity : Activity() {
    private var screen: MessagesView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        val options = options(intent)
        val isDark = options.isDark ?: false
        theme.applyStyle(Look.overlay(isDark), true)
        super.onCreate(savedInstanceState)
        // Android may bring this back before the app has set the SDK up. Then the app itself is the place to begin.
        if (!RevenueHog.isRunning) return finish()
        title = options.title ?: getString(R.string.revenuehog_messages_title)
        colorBars(isDark)
        screen = MessagesView(this, options).also {
            it.id = R.id.revenuehog_messages_view
            it.onClose = ::finish
            setContentView(it)
        }
    }

    @Suppress("DEPRECATION")
    private fun colorBars(isDark: Boolean) {
        val background = Look.color(this, android.R.attr.colorBackground) ?: return
        window.statusBarColor = background
        // Before Android 8 the buttons in it are always white.
        if (isDark || Build.VERSION.SDK_INT >= 26) window.navigationBarColor = background
        if (Build.VERSION.SDK_INT >= 30) {
            val both = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.decorView.windowInsetsController?.setSystemBarsAppearance(if (isDark) 0 else both, both)
        } else if (!isDark) {
            val navigation = if (Build.VERSION.SDK_INT >= 26) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or navigation
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        @Suppress("DEPRECATION")
        if (screen?.goBack() != true) super.onBackPressed()
    }

    companion object {
        private const val TITLE = "title"
        private const val GREETING = "greeting"
        private const val NOTE = "note"
        private const val ASKS_FOR_KIND = "asksForKind"
        private const val TINT = "tint"
        private const val IS_DARK = "isDark"

        fun start(context: Context, options: MessagesOptions) {
            val activity = activityOf(context)
            val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
            val intent = Intent(context, MessagesActivity::class.java)
                .putExtra(TITLE, options.title)
                .putExtra(GREETING, options.greeting)
                .putExtra(NOTE, options.note)
                .putExtra(ASKS_FOR_KIND, options.asksForKind)
                .putExtra(TINT, options.tint ?: Look.accent(context))
            // What the phone says is asked again at each rotation, what the app says is not.
            val system = android.content.res.Resources.getSystem().configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
            val isDark = options.isDark ?: (night == Configuration.UI_MODE_NIGHT_YES).takeIf { night != system }
            isDark?.let { intent.putExtra(IS_DARK, it) }
            if (activity == null) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }

        private fun Activity.options(intent: Intent): MessagesOptions {
            val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
            return MessagesOptions(
                title = intent.getStringExtra(TITLE),
                greeting = intent.getStringExtra(GREETING),
                note = intent.getStringExtra(NOTE),
                asksForKind = intent.getBooleanExtra(ASKS_FOR_KIND, false),
                tint = if (intent.hasExtra(TINT)) intent.getIntExtra(TINT, 0) else null,
                isDark = intent.getBooleanExtra(IS_DARK, night == Configuration.UI_MODE_NIGHT_YES),
            )
        }
    }
}

internal fun activityOf(context: Context): Activity? {
    var here: Context? = context
    while (here is ContextWrapper) {
        if (here is Activity) return here
        here = here.baseContext
    }
    return null
}

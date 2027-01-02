package com.revenuehog.android.messages

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.os.Build
import android.util.TypedValue
import android.view.View
import com.revenuehog.android.R

/** The red number. */
internal class UnreadNumber(private val context: Context) : Drawable() {
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = RED }
    private val letters = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT_BOLD
        textSize = pixels(TypedValue.COMPLEX_UNIT_SP, 11f)
    }

    var count = 0
        set(value) {
            field = value
            invalidateSelf()
        }

    private val text: String
        get() {
            val format = java.text.NumberFormat.getIntegerInstance(context.resources.configuration.locales[0])
            return if (count > 99) "${format.format(99)}+" else format.format(count)
        }

    override fun getIntrinsicHeight(): Int =
        maxOf(pixels(TypedValue.COMPLEX_UNIT_DIP, 18f), letters.fontSpacing + pixels(TypedValue.COMPLEX_UNIT_DIP, 2f)).toInt()

    override fun getIntrinsicWidth(): Int =
        maxOf(intrinsicHeight, (letters.measureText(text) + pixels(TypedValue.COMPLEX_UNIT_DIP, 10f)).toInt())

    override fun draw(canvas: Canvas) {
        val radius = bounds.height() / 2f
        canvas.drawRoundRect(
            bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat(), radius, radius, fill,
        )
        canvas.drawText(text, bounds.exactCenterX(), bounds.exactCenterY() - (letters.ascent() + letters.descent()) / 2, letters)
    }

    /** What a screen reader says: [name], or [text] of a view that has none, and the number. */
    fun describe(view: View, name: CharSequence?, text: CharSequence?) {
        val unread = if (count > 0) context.getString(R.string.revenuehog_messages_unread, count) else null
        view.describe(if (Build.VERSION.SDK_INT >= 30 || unread == null) name else name ?: text, unread)
    }

    private fun pixels(unit: Int, value: Float): Float =
        TypedValue.applyDimension(unit, value, context.resources.displayMetrics)

    override fun setAlpha(alpha: Int) {
        fill.alpha = alpha
        letters.alpha = alpha
    }

    override fun setColorFilter(filter: ColorFilter?) {
        fill.colorFilter = filter
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT

    private companion object {
        val RED = 0xFFD32F2F.toInt()
    }
}

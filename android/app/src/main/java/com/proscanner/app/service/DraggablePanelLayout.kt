package com.proscanner.app.service

import android.content.Context
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.Toast
import com.proscanner.app.BuildConfig

/**
 * Custom FrameLayout overlay container that provides smooth, reliable dragging of the
 * expanded scanner panel via its dedicated header area while guaranteeing 100% immediate,
 * uninhibited touch event delivery to all child Compose controls (Scan, Settings, Minimize, Close, Stop, Retry).
 */
class DraggablePanelLayout(
    context: Context,
    private val windowManager: WindowManager,
    private val panelParams: WindowManager.LayoutParams
) : FrameLayout(context) {

    companion object {
        private const val TAG = "DraggablePanelLayout"
    }

    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val density = context.resources.displayMetrics.density

    // Header drag zone: top 64dp (16dp top padding + 48dp header height), excluding the rightmost 120dp containing the 48dp Minimize & Close buttons.
    // The Scan/Settings buttons start at ~78dp from the top, keeping all action buttons isolated from dragging.
    private val maxHeaderYPx = (64 * density).toInt()
    private val controlsWidthPx = (120 * density).toInt()

    private var activePointerId = MotionEvent.INVALID_POINTER_ID
    private var initialTouchRawX = 0f
    private var initialTouchRawY = 0f
    private var initialWindowX = 0
    private var initialWindowY = 0
    private var isDragging = false
    private var touchStartedInHeaderDragZone = false

    /**
     * Determines whether a touch event started inside the dedicated non-clickable header drag region.
     */
    private fun isPointInHeaderDragZone(x: Float, y: Float): Boolean {
        val effectiveWidth = if (width > 0) width else panelParams.width.coerceAtLeast(300)
        val inVerticalBounds = y in 0f..maxHeaderYPx.toFloat()
        val inHorizontalBounds = x in 0f..(effectiveWidth - controlsWidthPx).toFloat()
        return inVerticalBounds && inHorizontalBounds
    }

    // ---- Debug-only touch diagnostics (no effect on release builds) ----
    // Measures (a) how late Android delivered each touch to this window and (b) whether our own
    // main thread stalled. This tells apart "system/other app delays input" from "our UI thread is blocked".
    private var lastToastAt = 0L
    private var lastFrameNanos = 0L
    private val frameCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (lastFrameNanos != 0L) {
                val gapMs = (frameTimeNanos - lastFrameNanos) / 1_000_000
                if (gapMs > 250) report("UI thread stalled ${gapMs}ms")
            }
            lastFrameNanos = frameTimeNanos
            if (isAttachedToWindow) Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private fun report(message: String) {
        Log.w(TAG, "[TouchDiag] $message")
        val now = SystemClock.uptimeMillis()
        if (now - lastToastAt > 3000) {
            lastToastAt = now
            try { Toast.makeText(context, "PRO diag: $message", Toast.LENGTH_SHORT).show() } catch (_: Exception) {}
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (BuildConfig.DEBUG) {
            lastFrameNanos = 0L
            Choreographer.getInstance().postFrameCallback(frameCallback)
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (BuildConfig.DEBUG && (ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_UP)) {
            val lateMs = SystemClock.uptimeMillis() - ev.eventTime
            val name = if (ev.actionMasked == MotionEvent.ACTION_DOWN) "DOWN" else "UP"
            Log.d(TAG, "[TouchDiag] $name x=${ev.x.toInt()} y=${ev.y.toInt()} deliveredLate=${lateMs}ms")
            if (lateMs > 150) report("touch $name arrived ${lateMs}ms late")
        }
        return super.dispatchTouchEvent(ev)
    }

    private fun resetDragState() {
        isDragging = false
        touchStartedInHeaderDragZone = false
        activePointerId = MotionEvent.INVALID_POINTER_ID
    }

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                activePointerId = ev.getPointerId(0)
                initialTouchRawX = ev.rawX
                initialTouchRawY = ev.rawY
                initialWindowX = panelParams.x
                initialWindowY = panelParams.y
                isDragging = false
                touchStartedInHeaderDragZone = isPointInHeaderDragZone(ev.x, ev.y)
                // Never intercept ACTION_DOWN so child Compose controls receive the down event immediately
                return false
            }
            MotionEvent.ACTION_MOVE -> {
                if (touchStartedInHeaderDragZone && !isDragging && activePointerId != MotionEvent.INVALID_POINTER_ID) {
                    val dx = Math.abs(ev.rawX - initialTouchRawX)
                    val dy = Math.abs(ev.rawY - initialTouchRawY)
                    if (dx > touchSlop || dy > touchSlop) {
                        isDragging = true
                        parent?.requestDisallowInterceptTouchEvent(true)
                        Log.d(TAG, "[Drag] Intercepting drag in header area (dx=$dx, dy=$dy)")
                        return true
                    }
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                resetDragState()
            }
        }
        return isDragging
    }

    override fun onTouchEvent(ev: MotionEvent): Boolean {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                activePointerId = ev.getPointerId(0)
                initialTouchRawX = ev.rawX
                initialTouchRawY = ev.rawY
                initialWindowX = panelParams.x
                initialWindowY = panelParams.y
                isDragging = false
                touchStartedInHeaderDragZone = isPointInHeaderDragZone(ev.x, ev.y)
                // If touch started in header drag zone and children (ComposeView) did not consume it,
                // claim the gesture so Android will deliver subsequent ACTION_MOVE and ACTION_UP events.
                return touchStartedInHeaderDragZone
            }
            MotionEvent.ACTION_MOVE -> {
                if (touchStartedInHeaderDragZone) {
                    val dx = ev.rawX - initialTouchRawX
                    val dy = ev.rawY - initialTouchRawY
                    if (!isDragging && (Math.abs(dx) > touchSlop || Math.abs(dy) > touchSlop)) {
                        isDragging = true
                    }
                    if (isDragging) {
                        val metrics = resources.displayMetrics
                        val panelWidth = if (width > 0) width else panelParams.width
                        val panelHeight = if (height > 0) height else (220 * density).toInt()
                        val maxX = (metrics.widthPixels - panelWidth).coerceAtLeast(0)
                        val maxY = (metrics.heightPixels - panelHeight).coerceAtLeast(0)
                        panelParams.x = (initialWindowX + dx.toInt()).coerceIn(0, maxX)
                        panelParams.y = (initialWindowY + dy.toInt()).coerceIn(0, maxY)
                        try {
                            if (isAttachedToWindow) {
                                windowManager.updateViewLayout(this, panelParams)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "[Drag] Error updating panel position: ${e.message}")
                        }
                        return true
                    }
                }
            }
            MotionEvent.ACTION_POINTER_UP -> {
                val pointerIndex = ev.actionIndex
                if (ev.getPointerId(pointerIndex) == activePointerId) {
                    val wasDragging = isDragging
                    resetDragState()
                    if (wasDragging) return true
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                val wasDragging = isDragging
                resetDragState()
                if (wasDragging) {
                    return true
                }
            }
        }
        return super.onTouchEvent(ev)
    }
}

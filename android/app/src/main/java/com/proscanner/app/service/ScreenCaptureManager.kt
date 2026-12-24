package com.proscanner.app.service

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.view.WindowManager
import com.proscanner.app.data.repository.ScannerRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

class ScreenCaptureManager(
    private val context: Context,
    private val onCaptureActiveChanged: (Boolean) -> Unit = { active ->
        ScannerRepository.shared.setCaptureActive(active)
    }
) {

    companion object {
        private const val TAG = "ScreenCaptureManager"
    }

    private var screenDensity = DisplayMetrics.DENSITY_DEFAULT
    private var screenWidth = 1080
    private var screenHeight = 2400

    init {
        updateScreenDimensions()
    }

    private fun updateScreenDimensions() {
        val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val metrics = windowManager.currentWindowMetrics
            val bounds = metrics.bounds
            screenWidth = bounds.width().coerceAtLeast(480)
            screenHeight = bounds.height().coerceAtLeast(800)
            screenDensity = context.resources.displayMetrics.densityDpi.coerceAtLeast(DisplayMetrics.DENSITY_DEFAULT)
        } else {
            val metrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay.getRealMetrics(metrics)
            screenDensity = metrics.densityDpi
            screenWidth = metrics.widthPixels.coerceAtLeast(480)
            screenHeight = metrics.heightPixels.coerceAtLeast(800)
        }
    }

    // --- One-consent capture session ---------------------------------------------------------
    // Android allows ONE VirtualDisplay per consent. Instead of asking for consent on every scan,
    // the session keeps that single VirtualDisplay alive and holds the most recent frame; each scan
    // just encodes that frame. The session ends when the user closes the panel, taps Android's
    // "stop sharing", or the system stops the projection. After that the next scan asks again.

    private val lock = Any()
    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var imageThread: android.os.HandlerThread? = null
    private var imageHandler: Handler? = null
    private var latestImage: Image? = null
    private var readerWidth = 0
    private var readerHeight = 0
    private var projectionCallback: MediaProjection.Callback? = null
    @Volatile private var sessionStartMs = 0L

    val isSessionActive: Boolean
        get() = synchronized(lock) { mediaProjection != null && virtualDisplay != null }

    /** Starts the session from a fresh consent result. Must run while the FGS has type mediaProjection. */
    fun startSession(resultCode: Int, data: Intent, onSessionEnded: () -> Unit): Result<Unit> {
        stopSession(notify = false)
        updateScreenDimensions()
        val manager = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
            ?: return Result.failure(IllegalStateException("MediaProjection service is unavailable on this device."))
        return try {
            val projection = manager.getMediaProjection(resultCode, data)
                ?: return Result.failure(SecurityException("Screen capture permission was denied or expired. Please grant it again."))
            val callback = object : MediaProjection.Callback() {
                override fun onStop() {
                    Log.i(TAG, "[Session] MediaProjection stopped by system or user")
                    releaseResources()
                    onCaptureActiveChanged(false)
                    onSessionEnded()
                }
            }
            // Android 14+: callback must be registered before createVirtualDisplay
            projection.registerCallback(callback, Handler(Looper.getMainLooper()))
            synchronized(lock) {
                mediaProjection = projection
                projectionCallback = callback
                imageThread = android.os.HandlerThread("ScanFrames").also { it.start() }
                imageHandler = Handler(imageThread!!.looper)
                val reader = newReader(screenWidth, screenHeight)
                imageReader = reader
                readerWidth = screenWidth
                readerHeight = screenHeight
                virtualDisplay = projection.createVirtualDisplay(
                    "ScreenScannerCapture",
                    screenWidth,
                    screenHeight,
                    screenDensity,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.surface,
                    null,
                    null
                )
            }
            if (virtualDisplay == null) {
                stopSession(notify = true)
                return Result.failure(IllegalStateException("Failed to create VirtualDisplay for screen capture."))
            }
            sessionStartMs = System.currentTimeMillis()
            onCaptureActiveChanged(true)
            Log.i(TAG, "[Session] Capture session started ${screenWidth}x$screenHeight")
            Result.success(Unit)
        } catch (e: SecurityException) {
            stopSession(notify = true)
            Result.failure(SecurityException("Screen capture permission denied or revoked by Android (${e.localizedMessage ?: "SecurityException"})."))
        } catch (e: Exception) {
            stopSession(notify = true)
            Result.failure(IllegalStateException("Screen capture failed: ${e.localizedMessage ?: e.javaClass.simpleName}"))
        }
    }

    // Keeps only the newest frame (older ones are closed) so a static screen still has a frame to read.
    private fun newReader(w: Int, h: Int): ImageReader {
        val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3)
        reader.setOnImageAvailableListener({ r ->
            synchronized(lock) {
                val img = try { r.acquireLatestImage() } catch (_: Exception) { null }
                if (img != null) {
                    latestImage?.close()
                    latestImage = img
                }
            }
        }, imageHandler)
        return reader
    }

    // If the screen rotated since the session started, resize the display and swap the reader.
    private fun ensureSizeMatches() {
        updateScreenDimensions()
        synchronized(lock) {
            val vd = virtualDisplay ?: return
            if (screenWidth == readerWidth && screenHeight == readerHeight) return
            val oldReader = imageReader
            latestImage?.close()
            latestImage = null
            val reader = newReader(screenWidth, screenHeight)
            vd.resize(screenWidth, screenHeight, screenDensity)
            vd.surface = reader.surface
            imageReader = reader
            readerWidth = screenWidth
            readerHeight = screenHeight
            try { oldReader?.close() } catch (_: Exception) {}
            Log.i(TAG, "[Session] Display size changed; capture resized to ${screenWidth}x$screenHeight")
        }
    }

    /** Encodes the newest frame of the running session as a JPEG (base64). No consent prompt. */
    suspend fun captureFrameBase64(): Result<String> = withContext(Dispatchers.IO) {
        if (!isSessionActive) {
            return@withContext Result.failure(IllegalStateException("Screen capture is not active."))
        }
        try {
            ensureSizeMatches()
            // Right after consent the newest frame may still be the permission dialog fading out.
            val sinceStart = System.currentTimeMillis() - sessionStartMs
            if (sinceStart in 0..899) delay(900 - sinceStart)
            // Allow a moment for the first frame (right after start or a resize)
            var attempts = 0
            while (attempts < 15 && synchronized(lock) { latestImage == null }) {
                if (!isSessionActive) {
                    return@withContext Result.failure(IllegalStateException("Screen capture session was stopped."))
                }
                delay(100)
                attempts++
            }
            synchronized(lock) {
                val image = latestImage
                    ?: return@withContext Result.failure(IllegalStateException("No screen frame was produced yet. Please try again."))
                val w = readerWidth
                val h = readerHeight
                val plane = image.planes[0]
                val pixelStride = plane.pixelStride
                if (pixelStride <= 0) {
                    return@withContext Result.failure(IllegalStateException("Invalid image buffer pixel stride received during capture."))
                }
                val rowPadding = (plane.rowStride - pixelStride * w).coerceAtLeast(0)
                var bitmap: Bitmap? = null
                var cropped: Bitmap? = null
                try {
                    bitmap = Bitmap.createBitmap(w + rowPadding / pixelStride, h, Bitmap.Config.ARGB_8888)
                    bitmap.copyPixelsFromBuffer(plane.buffer)
                    cropped = Bitmap.createBitmap(bitmap, 0, 0, w, h)
                    val out = ByteArrayOutputStream()
                    val ok = cropped.compress(Bitmap.CompressFormat.JPEG, 85, out)
                    val bytes = out.toByteArray()
                    if (!ok || bytes.isEmpty()) {
                        Result.failure(IllegalStateException("Captured screen frame could not be encoded."))
                    } else {
                        Log.i(TAG, "[Session] Frame encoded: ${bytes.size} bytes")
                        Result.success(Base64.encodeToString(bytes, Base64.NO_WRAP))
                    }
                } finally {
                    if (cropped != null && cropped != bitmap && !cropped.isRecycled) cropped.recycle()
                    if (bitmap != null && !bitmap.isRecycled) bitmap.recycle()
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "[Session] Frame capture failed: ${e.message}", e)
            Result.failure(IllegalStateException("Screen capture failed: ${e.localizedMessage ?: e.javaClass.simpleName}"))
        }
    }

    private fun releaseResources() {
        synchronized(lock) {
            try { latestImage?.close() } catch (_: Exception) {}
            latestImage = null
            try { virtualDisplay?.release() } catch (_: Exception) {}
            virtualDisplay = null
            try { imageReader?.close() } catch (_: Exception) {}
            imageReader = null
            try { imageThread?.quitSafely() } catch (_: Exception) {}
            imageThread = null
            imageHandler = null
            val p = mediaProjection
            val cb = projectionCallback
            mediaProjection = null
            projectionCallback = null
            try { if (cb != null) p?.unregisterCallback(cb) } catch (_: Exception) {}
            try { p?.stop() } catch (_: Exception) {}
        }
    }

    fun stopSession(notify: Boolean = true) {
        releaseResources()
        if (notify) onCaptureActiveChanged(false)
    }
}

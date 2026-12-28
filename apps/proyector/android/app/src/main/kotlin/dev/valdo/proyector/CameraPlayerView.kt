package dev.valdo.proyector

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.TextureView
import android.view.View
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import androidx.media3.ui.AspectRatioFrameLayout
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMessageCodec
import io.flutter.plugin.platform.PlatformView
import io.flutter.plugin.platform.PlatformViewFactory

/// Factory del PlatformView "proyector/camera_view": reproduce un stream RTSP
/// con Media3 ExoPlayer acelerado por hardware, en modo FIT y sin robar foco
/// de audio (para no pausar música de fondo mientras está silenciada).
class CameraViewFactory(private val messenger: BinaryMessenger) :
    PlatformViewFactory(StandardMessageCodec.INSTANCE) {
    override fun create(context: Context, viewId: Int, args: Any?): PlatformView {
        @Suppress("UNCHECKED_CAST")
        val params = args as? Map<String, Any?> ?: emptyMap()
        return CameraPlatformView(context, messenger, viewId, params)
    }
}

@OptIn(UnstableApi::class)
class CameraPlatformView(
    private val context: Context,
    messenger: BinaryMessenger,
    viewId: Int,
    params: Map<String, Any?>,
) : PlatformView, MethodChannel.MethodCallHandler {

    private val handler = Handler(Looper.getMainLooper())
    private val channel = MethodChannel(messenger, "proyector/camera_view_$viewId")

    private val root: FrameLayout
    private val aspectFrame: AspectRatioFrameLayout
    private val textureView: TextureView

    private var player: ExoPlayer? = null
    private var currentUrl: String = (params["url"] as? String).orEmpty()
    private var muted: Boolean = (params["muted"] as? Boolean) ?: true
    // RTSP sobre TCP interleaved evita pérdida de paquetes en Wi-Fi; si falla
    // se alterna con UDP en los reintentos automáticos.
    private var useTcp: Boolean = true
    private var retryCount: Int = 0
    private var disposed: Boolean = false
    private var retryRunnable: Runnable? = null

    init {
        root = FrameLayout(context).apply {
            setBackgroundColor(0xFF000000.toInt())
            // Mantiene la pantalla encendida mientras la vista de cámara existe.
            keepScreenOn = true
            isFocusable = false
            isFocusableInTouchMode = false
        }
        aspectFrame = AspectRatioFrameLayout(context).apply {
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            )
            isFocusable = false
        }
        textureView = TextureView(context).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            isFocusable = false
        }
        aspectFrame.addView(textureView)
        root.addView(aspectFrame)

        channel.setMethodCallHandler(this)
        if (currentUrl.isNotBlank()) {
            startStream(reconnecting = false)
        } else {
            emitStatus("error", "Falta la URL RTSP de la cámara")
        }
    }

    override fun getView(): View = root

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (disposed) {
            result.success(false)
            return
        }
        when (call.method) {
            "setMuted" -> {
                muted = call.argument<Boolean>("muted") ?: true
                player?.volume = if (muted) 0f else 1f
                result.success(true)
            }
            "setUrl" -> {
                val url = call.argument<String>("url").orEmpty()
                if (url != currentUrl) {
                    currentUrl = url
                    useTcp = true
                    retryCount = 0
                    if (currentUrl.isNotBlank()) startStream(reconnecting = false)
                }
                result.success(true)
            }
            "reconnect" -> {
                useTcp = true
                retryCount = 0
                if (currentUrl.isNotBlank()) startStream(reconnecting = true)
                result.success(true)
            }
            else -> result.notImplemented()
        }
    }

    private fun startStream(reconnecting: Boolean) {
        cancelRetry()
        releasePlayer()
        if (disposed || currentUrl.isBlank()) return

        emitStatus(if (reconnecting) "reconnecting" else "connecting", null)

        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs = */ 500,
                /* maxBufferMs = */ 2000,
                /* bufferForPlaybackMs = */ 250,
                /* bufferForPlaybackAfterRebufferMs = */ 500,
            )
            .build()

        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()

        // handleAudioFocus = false: abrir la cámara no pausa música ni YouTube.
        val exo = ExoPlayer.Builder(context)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttrs, false)
            .build()

        exo.setVideoTextureView(textureView)
        exo.volume = if (muted) 0f else 1f
        exo.playWhenReady = true

        exo.addListener(object : Player.Listener {
            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    val ratio = (videoSize.width * videoSize.pixelWidthHeightRatio) / videoSize.height
                    aspectFrame.setAspectRatio(ratio)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (disposed) return
                when (playbackState) {
                    Player.STATE_READY -> {
                        retryCount = 0
                        emitStatus("playing", null)
                    }
                    Player.STATE_BUFFERING -> {
                        if (retryCount > 0) emitStatus("reconnecting", null)
                    }
                    Player.STATE_ENDED -> {
                        scheduleReconnect("La transmisión terminó")
                    }
                    Player.STATE_IDLE -> Unit
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (disposed) return
                // Alterna TCP/UDP en caso de que la cámara solo acepte uno de los dos.
                useTcp = !useTcp
                scheduleReconnect(friendlyError(error))
            }
        })

        try {
            val mediaSource = RtspMediaSource.Factory()
                .setForceUseRtpTcp(useTcp)
                .setTimeoutMs(8000L)
                .createMediaSource(MediaItem.fromUri(Uri.parse(currentUrl)))
            exo.setMediaSource(mediaSource)
            exo.prepare()
            player = exo
        } catch (e: Exception) {
            exo.release()
            scheduleReconnect(e.message ?: "No se pudo abrir la cámara")
        }
    }

    private fun scheduleReconnect(reason: String) {
        if (disposed) return
        retryCount++
        emitStatus("reconnecting", reason)
        cancelRetry()
        val delayMs = (retryCount.coerceAtMost(4) * 2000L)
        val r = Runnable {
            if (!disposed && currentUrl.isNotBlank()) startStream(reconnecting = true)
        }
        retryRunnable = r
        handler.postDelayed(r, delayMs)
    }

    private fun friendlyError(error: PlaybackException): String = when (error.errorCode) {
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT -> "Sin respuesta de la cámara"
        PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
        PlaybackException.ERROR_CODE_IO_NO_PERMISSION -> "Usuario o contraseña rechazados"
        PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        PlaybackException.ERROR_CODE_DECODING_FAILED -> "Formato de video no compatible"
        else -> "Conexión interrumpida"
    }

    private fun emitStatus(status: String, error: String?) {
        handler.post {
            if (disposed) return@post
            try {
                channel.invokeMethod("onStatus", mapOf("status" to status, "error" to error))
            } catch (_: Exception) {
                // El engine puede estar cerrándose.
            }
        }
    }

    private fun cancelRetry() {
        retryRunnable?.let { handler.removeCallbacks(it) }
        retryRunnable = null
    }

    private fun releasePlayer() {
        player?.let { p ->
            p.clearVideoTextureView(textureView)
            p.release()
        }
        player = null
    }

    override fun dispose() {
        disposed = true
        cancelRetry()
        releasePlayer()
        root.keepScreenOn = false
        channel.setMethodCallHandler(null)
    }
}

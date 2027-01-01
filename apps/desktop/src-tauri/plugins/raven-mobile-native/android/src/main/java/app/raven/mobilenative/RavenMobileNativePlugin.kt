package app.raven.mobilenative

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.util.Size
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.raven.mobilenative.plugin.R
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

@InvokeArg
class FocusArgs { var acquire: Boolean = false }

@InvokeArg
class CameraStartArgs {
    lateinit var cameraId: String
    var width: Int = 640
    var height: Int = 480
    var callbackHandle: Long = 0
}

@InvokeArg
class CameraStopArgs { var callbackHandle: Long = 0 }

@InvokeArg
class NotifyArgs { lateinit var title: String; var body: String = "" }

@InvokeArg
class ReachArgs { var on: Boolean = false }

@InvokeArg
class SaveArgs { lateinit var path: String; lateinit var name: String; var contentType: String = "application/octet-stream" }

@InvokeArg
class SecretArgs { lateinit var name: String; var value: String = "" }

@InvokeArg
class ListenArgs { lateinit var events: Channel }

@TauriPlugin(permissions = [
    Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO]),
    Permission(alias = "camera", strings = [Manifest.permission.CAMERA]),
])
class RavenMobileNativePlugin(private val activity: Activity) : Plugin(activity) {
    private var listener: Channel? = null
    private class CameraCapture(val provider: ProcessCameraProvider, val analysis: ImageAnalysis, val executor: ExecutorService) {
        /** Cleared on the main thread when released; queued analyzer tasks then skip their frame. */
        @Volatile var active = true
    }
    /** Running cameras by the Rust callback handle that receives their frames. */
    private val cameras = ConcurrentHashMap<Long, CameraCapture>()
    private val audioManager = activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var focused = false
    private var page: android.webkit.WebView? = null
    private var reaching = false
    private var notificationId = 100
    private val secrets = SecretStore(activity.applicationContext)
    private companion object {
        const val CANVAS = 0xFF0F0E0D.toInt()
        const val NOTIFICATION_REQUEST_CODE = 0x524E
        const val PEOPLE_CHANNEL = "people"
    }

    init {
        // Initialize before frontend device queries; retain only the stable Application context.
        livekit.org.webrtc.PeerConnectionFactory.initialize(
            livekit.org.webrtc.PeerConnectionFactory.InitializationOptions
                .builder(activity.applicationContext).createInitializationOptions()
        )
        if (!nativeInitialize(activity.applicationContext)) {
            throw IllegalStateException("LiveKit WebRTC Android initialization failed")
        }
    }

    override fun load(webView: android.webkit.WebView) {
        page = webView
        val content = activity.findViewById<android.view.View>(android.R.id.content)
        // Raven is dark whatever the phone's own setting is, and so is the room behind the system bars.
        activity.window.decorView.setBackgroundColor(CANVAS)
        WindowCompat.getInsetsController(activity.window, content).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) activity.window.isNavigationBarContrastEnforced = false
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
            val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            val insets = windowInsets.getInsets(types)
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            // The native container owns system-bar spacing; keep IME updates flowing to WebView.
            WindowInsetsCompat.Builder(windowInsets).setInsets(types, Insets.NONE).build()
        }
        ViewCompat.requestApplyInsets(content)
    }

    @Command
    fun listen(invoke: Invoke) {
        listener = invoke.parseArgs(ListenArgs::class.java).events
        invoke.resolve()
        emit("foregrounded")
    }

    @Command
    fun audioFocus(invoke: Invoke) {
        if (invoke.parseArgs(FocusArgs::class.java).acquire) acquireFocus() else releaseFocus()
        val result = JSObject(); result.put("focused", focused)
        invoke.resolve(result)
    }

    /** Answers with the saved value, or with nothing when there is none. */
    @Command
    fun secretGet(invoke: Invoke) = secret(invoke) { secrets.get(it.name) }

    @Command
    fun secretSet(invoke: Invoke) = secret(invoke) { secrets.set(it.name, it.value); null }

    @Command
    fun secretDelete(invoke: Invoke) = secret(invoke) { secrets.delete(it.name); null }

    private fun secret(invoke: Invoke, work: (SecretArgs) -> String?) {
        try {
            val result = JSObject()
            work(invoke.parseArgs(SecretArgs::class.java))?.let { result.put("value", it) }
            invoke.resolve(result)
        } catch (error: Exception) {
            invoke.reject("The phone's keystore did not answer: ${error.message}")
        }
    }

    private val inFront get() = (activity as LifecycleOwner).lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
    private fun mayNotify() = NotificationManagerCompat.from(activity).areNotificationsEnabled()

    private fun askToNotify() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !granted(Manifest.permission.POST_NOTIFICATIONS)) {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST_CODE)
        }
    }

    /** A knock or a message, shown only while Raven is not in front. */
    @Command
    fun notify(invoke: Invoke) {
        val args = invoke.parseArgs(NotifyArgs::class.java)
        val shown = !inFront && mayNotify()
        if (shown) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.getSystemService(NotificationManager::class.java)
                    .createNotificationChannel(NotificationChannel(PEOPLE_CHANNEL, "Knocks and messages", NotificationManager.IMPORTANCE_HIGH))
            }
            val notification = NotificationCompat.Builder(activity, PEOPLE_CHANNEL)
                .setSmallIcon(R.drawable.raven_notification)
                .setContentTitle(args.title)
                .setContentText(args.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(args.body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(RavenReachService.openRaven(activity))
                .build()
            try { NotificationManagerCompat.from(activity).notify(notificationId++, notification) }
            catch (error: SecurityException) { Log.w("RavenMobileNative", "Notification refused", error) }
        }
        val result = JSObject(); result.put("value", shown)
        invoke.resolve(result)
    }

    /** Keeps the connection open in the background. Must be called while Raven is in front. */
    @Command
    fun stayReachable(invoke: Invoke) {
        val on = invoke.parseArgs(ReachArgs::class.java).on
        if (on) {
            askToNotify()
            try { RavenReachService.start(activity); reaching = true }
            catch (error: Exception) { invoke.reject("Android didn’t let Raven stay connected", error); return }
            askToSkipBatteryLimits()
        } else {
            reaching = false
            RavenReachService.stop(activity)
        }
        val result = JSObject(); result.put("value", reaching)
        invoke.resolve(result)
    }

    /** Android cuts an idle phone's connection unless the person exempts the app. Asked once per start at most. */
    private var askedAboutBattery = false
    private fun askToSkipBatteryLimits() {
        val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (askedAboutBattery || power.isIgnoringBatteryOptimizations(activity.packageName)) return
        val asked = activity.getSharedPreferences("raven", Context.MODE_PRIVATE)
        if (asked.getBoolean("askedAboutBattery", false)) return
        askedAboutBattery = true
        asked.edit().putBoolean("askedAboutBattery", true).apply()
        try {
            activity.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${activity.packageName}")))
        } catch (error: android.content.ActivityNotFoundException) { Log.w("RavenMobileNative", "No battery settings here", error) }
    }

    /** Copies a file Raven wrote in its own cache into the phone's Downloads, where other apps see it. */
    @Command
    fun saveToDownloads(invoke: Invoke) {
        val args = invoke.parseArgs(SaveArgs::class.java)
        Thread {
            try {
                val source = java.io.File(args.path)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val files = activity.contentResolver
                    val details = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, args.name)
                        put(MediaStore.Downloads.MIME_TYPE, args.contentType)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val target = files.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, details) ?: throw java.io.IOException("No place in Downloads")
                    try {
                        (files.openOutputStream(target) ?: throw java.io.IOException("Downloads can’t be written")).use { out -> source.inputStream().use { it.copyTo(out) } }
                        files.update(target, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                    } catch (error: Exception) { files.delete(target, null, null); throw error }
                } else {
                    // Android 8 and 9: Raven's own folder on shared storage needs no permission.
                    val folder = activity.getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS) ?: throw java.io.IOException("No shared storage")
                    source.copyTo(java.io.File(folder, args.name), overwrite = true)
                }
                val result = JSObject(); result.put("value", true)
                invoke.resolve(result)
            } catch (error: Exception) { invoke.reject("The file could not be saved", error) }
        }.start()
    }

    @Command
    fun openSettings(invoke: Invoke) {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))
        activity.startActivity(intent)
        invoke.resolve()
    }

    @Command
    fun listCameras(invoke: Invoke) {
        val future = ProcessCameraProvider.getInstance(activity)
        future.addListener({
            try {
                val result = future.get().availableCameraInfos.map { info ->
                    val frontFacing = info.lensFacing == CameraSelector.LENS_FACING_FRONT
                    val entry = JSObject()
                    entry.put("id", Camera2CameraInfo.from(info).cameraId)
                    entry.put("name", if (frontFacing) "Front camera" else "Back camera")
                    entry.put("frontFacing", frontFacing)
                    entry
                }
                invoke.resolveObject(result)
            } catch (error: Exception) { invoke.reject("Could not enumerate cameras", error) }
        }, ContextCompat.getMainExecutor(activity))
    }

    @Command
    fun startCamera(invoke: Invoke) {
        val args = invoke.parseArgs(CameraStartArgs::class.java)
        if (args.callbackHandle == 0L || args.width <= 0 || args.height <= 0) {
            invoke.reject("Invalid camera request"); return
        }
        if (!granted(Manifest.permission.CAMERA)) {
            invoke.reject("Camera permission is not granted"); return
        }
        val future = ProcessCameraProvider.getInstance(activity)
        future.addListener({
            // A start arriving just after onStop would otherwise bind and come back on resume.
            if (!(activity as LifecycleOwner).lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                invoke.reject("Raven is in the background"); return@addListener
            }
            var started: CameraCapture? = null
            try {
                val analysis = ImageAnalysis.Builder()
                    .setResolutionSelector(ResolutionSelector.Builder()
                        .setResolutionStrategy(ResolutionStrategy(Size(args.width, args.height), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)).build())
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    // CameraX rotates upright and converts from YUV, so Rust gets one plane.
                    .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                    .setOutputImageRotationEnabled(true)
                    .build()
                val capture = CameraCapture(future.get(), analysis, Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "raven-camera-analyzer") })
                // Publish ownership before any analyzer callback can run. A failed start
                // is then drained by the same stop path before Rust releases its handle.
                started = capture
                cameras[args.callbackHandle] = capture
                analysis.setAnalyzer(capture.executor) { image -> analyze(image, capture, args.callbackHandle) }
                val selector = CameraSelector.Builder().addCameraFilter { infos -> infos.filter { Camera2CameraInfo.from(it).cameraId == args.cameraId } }.build()
                capture.provider.bindToLifecycle(activity as LifecycleOwner, selector, analysis)
                invoke.resolve()
            } catch (error: Exception) {
                started?.let { release(it) }
                invoke.reject("Could not start camera", error)
            }
        }, ContextCompat.getMainExecutor(activity))
    }

    @Command
    fun stopCamera(invoke: Invoke) {
        val capture = cameras.remove(invoke.parseArgs(CameraStopArgs::class.java).callbackHandle) ?: run { invoke.resolve(); return }
        release(capture)
        // The single-thread analyzer executor runs this marker after any frame already inside
        // nativeFrame, and active = false makes later queued analyzer tasks skip, so Rust may
        // free the frame callback once the invoke resolves. Waiting here would block the main thread.
        capture.executor.execute { invoke.resolve() }
        capture.executor.shutdown()
    }

    private fun release(capture: CameraCapture) {
        capture.active = false
        capture.analysis.clearAnalyzer()
        capture.provider.unbind(capture.analysis)
    }

    private fun analyze(image: ImageProxy, capture: CameraCapture, handle: Long) {
        try {
            if (!capture.active) return
            val plane = image.planes.firstOrNull() ?: return
            val buffer = plane.buffer
            val frame = if (buffer.isDirect) buffer.slice() else {
                ByteBuffer.allocateDirect(buffer.remaining()).apply { put(buffer.duplicate()); flip() }
            }
            nativeFrame(handle, image.width, image.height, frame, plane.rowStride, image.imageInfo.timestamp)
        } finally { image.close() }
    }

    override fun onStop() {
        super.onStop()
        // Cameras stay foreground-only. Lifecycle-bound cameras would restart on their own on
        // resume; Rust restarts a still-desired camera after `foregrounded` instead.
        cameras.values.forEach { release(it) }
        // A call keeps its audio through the foreground service; anything else ends on background.
        emit(if (focusRequest != null) "backgrounded" else "backgroundTerminal")
        // The activity paused the page with itself. A call's heartbeat and, when the person asked
        // to stay reachable, knocks and messages still run in it.
        if (reaching || focusRequest != null) page?.onResume()
    }
    override fun onResume() { super.onResume(); emit("foregrounded") }
    override fun onDestroy(activity: androidx.appcompat.app.AppCompatActivity) {
        // The Activity is really going away (not a rotation), so the call cannot continue.
        if (!activity.isChangingConfigurations) emit("backgroundTerminal")
        releaseFocus()
        if (!activity.isChangingConfigurations) { reaching = false; RavenReachService.stop(activity) }
        super.onDestroy(activity)
    }

    private fun granted(permission: String) =
        activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun acquireFocus() {
        // Re-acquiring during a call swaps only the focus request; mode and service stay as they are.
        val replacing = focusRequest != null
        abandonRequest()
        // The listener identifies its own request, which does not exist until built.
        lateinit var request: AudioFocusRequest
        request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener { change ->
                if (focusRequest !== request) return@setOnAudioFocusChangeListener
                val held = when (change) {
                    AudioManager.AUDIOFOCUS_GAIN -> true
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> false
                    // Permanent loss means another media app took over; Raven keeps its call running beside it.
                    else -> focused
                }
                if (held == focused) return@setOnAudioFocusChangeListener
                focused = held
                emitFocus()
            }.build()
        focusRequest = request
        if (audioManager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            focused = true
            // Setting the mode again would reconnect the open input stream, so only set it when needed.
            if (audioManager.mode != AudioManager.MODE_IN_COMMUNICATION) audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            if (!replacing) startCallService()
        } else releaseFocus()
    }

    /** Gives up the current request without touching the audio mode or the call service. */
    private fun abandonRequest() {
        focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        focusRequest = null
    }

    /** Starts while Raven is foreground, as Android 14 requires; a failure leaves a foreground-only call. */
    private fun startCallService() {
        RavenCallService.onTaskRemovedListener = { emit("backgroundTerminal"); releaseFocus() }
        try {
            RavenCallService.start(activity)
        } catch (error: Exception) { // ForegroundServiceStartNotAllowedException is an IllegalStateException
            Log.w("RavenMobileNative", "Call service not started; audio stops in the background", error)
        }
        // Without this the service still runs but its notification is hidden. Not awaited.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !granted(Manifest.permission.POST_NOTIFICATIONS)) {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST_CODE)
        }
    }

    /** The only place a call ends its focus, resetting the mode and stopping the service; re-acquiring only swaps the request. Does nothing when no call holds focus. */
    private fun releaseFocus() {
        if (focusRequest == null) return
        abandonRequest()
        focused = false
        audioManager.mode = AudioManager.MODE_NORMAL
        RavenCallService.onTaskRemovedListener = null
        RavenCallService.stop(activity)
    }

    private fun emitFocus() {
        val state = JSObject(); state.put("type", "audioFocus"); state.put("focused", focused)
        listener?.sendObject(state)
    }

    private fun emit(type: String) { val event = JSObject(); event.put("type", type); listener?.sendObject(event) }

    private external fun nativeFrame(handle: Long, width: Int, height: Int, rgba: ByteBuffer, rowStride: Int, timestamp: Long)
    private external fun nativeInitialize(applicationContext: Context): Boolean
}

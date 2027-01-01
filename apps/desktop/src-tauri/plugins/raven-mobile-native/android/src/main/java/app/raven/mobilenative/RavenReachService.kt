package app.raven.mobilenative

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import app.raven.mobilenative.plugin.R

/**
 * Keeps Raven connected while it is in the background, so knocks and messages still arrive.
 * Raven sends nothing through Google, so without this Android stops the app within minutes.
 * It runs only for people who turned it on, and uses no device of any kind.
 */
class RavenReachService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL_ID, "Staying connected", NotificationManager.IMPORTANCE_MIN))
        }
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.raven_notification)
            .setContentTitle("Raven is connected")
            .setContentText("Knocks and messages can reach you")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(openRaven(this))
            .build()
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
        } catch (error: RuntimeException) {
            Log.w("RavenMobileNative", "Raven could not stay connected in the background", error)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    /** Swiped away: the page that keeps the connection is gone, so say nothing untrue. */
    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    companion object {
        private const val CHANNEL_ID = "reachable"
        private const val NOTIFICATION_ID = 2

        fun start(context: Context) = ContextCompat.startForegroundService(context, Intent(context, RavenReachService::class.java))
        fun stop(context: Context) { context.stopService(Intent(context, RavenReachService::class.java)) }

        /** Brings the running Raven back instead of stacking a second one. */
        fun openRaven(context: Context): PendingIntent? =
            context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
                it.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
                PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE)
            }
    }
}

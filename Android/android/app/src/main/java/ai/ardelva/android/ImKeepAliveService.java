package ai.ardelva.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

/**
 * 非 GMS / 国产 Android 自建保活前台服务（FOREGROUND_SERVICE_DATA_SYNC）：
 * 在没有 Google Play / FCM 的设备上，通过低优先级静默常驻通知保持 WebView 内 OrgHub WebSocket 长连接在线，
 * 以便后台实时接收团队消息与来电提醒，不依赖任何手机厂商推送 SDK。
 */
public class ImKeepAliveService extends Service {

    private static final String CHANNEL_KEEPALIVE = "keepalive";
    private static final int NOTIFICATION_ID = 4203;
    private static final int TIMEOUT_NOTIFICATION_ID = 4204;
    private static final String EXTRA_TITLE = "title";

    public static void start(Context context, String title) {
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, ImKeepAliveService.class);
        if (title != null && !title.trim().isEmpty()) intent.putExtra(EXTRA_TITLE, title.trim());
        ContextCompat.startForegroundService(app, intent);
    }

    public static void stop(Context context) {
        Context app = context.getApplicationContext();
        app.stopService(new Intent(app, ImKeepAliveService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String title = intent == null ? null : intent.getStringExtra(EXTRA_TITLE);
        Notification notification = buildNotification(title);
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (SecurityException e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // START_NOT_STICKY：进程被系统回收后不再自动拉起无 WebView 的空服务，避免假在线僵尸通知
        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        // P1-14：遵守 Android 15 dataSync 前台服务时限，到期主动停止并发一条低打扰提示方便用户点开恢复
        notifyTimeout();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf(startId);
    }

    @Override
    public void onDestroy() {
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void ensureChannel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null && nm.getNotificationChannel(CHANNEL_KEEPALIVE) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_KEEPALIVE, getString(R.string.channel_keepalive), NotificationManager.IMPORTANCE_MIN);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
    }

    private void notifyTimeout() {
        ensureChannel();
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(MainActivity.EXTRA_OPEN_PATH, "/team");
        PendingIntent pi = PendingIntent.getActivity(this, TIMEOUT_NOTIFICATION_ID, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.keepalive_timeout_title))
            .setContentText(getString(R.string.keepalive_timeout_body))
            .setAutoCancel(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pi)
            .build();
        try {
            NotificationManagerCompat.from(this).notify(TIMEOUT_NOTIFICATION_ID, n);
        } catch (SecurityException ignored) {}
    }

    private Notification buildNotification(String title) {
        ensureChannel();
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(MainActivity.EXTRA_OPEN_PATH, "/team");
        PendingIntent pi = PendingIntent.getActivity(this, NOTIFICATION_ID, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String body = (title == null || title.isEmpty()) ? getString(R.string.keepalive_body_default) : title;
        return new NotificationCompat.Builder(this, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.keepalive_title))
            .setContentText(body)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pi)
            .build();
    }
}

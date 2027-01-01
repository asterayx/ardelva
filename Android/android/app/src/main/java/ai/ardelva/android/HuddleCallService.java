package ai.ardelva.android;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.util.List;

/**
 * 团队 Huddle 音视频通话前台服务（FOREGROUND_SERVICE_MICROPHONE）：
 * 1. 切后台 / 锁屏时保活 WebView 内的 WebRTC 麦克风采集与实时音频链路；
 * 2. 提供原生 AudioManager 音频路由切换（扬声器 / 听筒 / 蓝牙），支持入房时自动优先匹配蓝牙耳机；
 * 3. 常驻通话通知栏，点击直达当前通话所在的团队会话页面。
 */
public class HuddleCallService extends Service {

    private static final String CHANNEL_HUDDLE = "huddle";
    private static final int NOTIFICATION_ID = 4202;
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_PATH = "path";

    private static volatile String pendingTitle;
    private static volatile String pendingPath;

    public static void start(Context context, String title, String path) {
        Context app = context.getApplicationContext();
        String cleanTitle = title == null ? "" : title.trim();
        String safePath = Shell.sitePath(path, "/team");
        if (ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            // P1-14：首次通话尚未拿到 RECORD_AUDIO 权限时记住待启动参数，待权限授出后自动补启
            pendingTitle = cleanTitle;
            pendingPath = safePath;
            return;
        }
        pendingTitle = null;
        pendingPath = null;
        Intent intent = new Intent(app, HuddleCallService.class);
        if (!cleanTitle.isEmpty()) intent.putExtra(EXTRA_TITLE, cleanTitle);
        intent.putExtra(EXTRA_PATH, safePath);
        ContextCompat.startForegroundService(app, intent);
    }

    public static void retryPendingStart(Context context) {
        String p = pendingPath;
        if (p == null) return;
        start(context, pendingTitle, p);
    }

    public static void stop(Context context) {
        pendingTitle = null;
        pendingPath = null;
        Context app = context.getApplicationContext();
        resetAudio(app);
        app.stopService(new Intent(app, HuddleCallService.class));
    }

    /** 切换通话音频输出（speaker / earpiece / bluetooth），返回实际生效的路由名 */
    public static String setAudioRoute(Context context, String rawRoute) {
        return setAudioRoute(context, rawRoute, false);
    }

    /** 切换通话音频输出；preferBluetooth=true 时若已连接蓝牙通话耳机则优先走蓝牙 */
    public static String setAudioRoute(Context context, String rawRoute, boolean preferBluetooth) {
        String route = Shell.normalizeAudioRoute(rawRoute);
        AudioManager am = (AudioManager) context.getApplicationContext().getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return route;
        am.setMode(AudioManager.MODE_IN_COMMUNICATION);

        if (Build.VERSION.SDK_INT >= 31) {
            List<AudioDeviceInfo> devices = am.getAvailableCommunicationDevices();
            if (preferBluetooth) {
                AudioDeviceInfo bt = findDevice(devices, "bluetooth");
                if (bt != null && am.setCommunicationDevice(bt)) {
                    return "bluetooth";
                }
            }
            AudioDeviceInfo target = findDevice(devices, route);
            if (target == null && "bluetooth".equals(route)) {
                route = "speaker";
                target = findDevice(devices, route);
            }
            if (target != null && am.setCommunicationDevice(target)) {
                return route;
            }
            am.clearCommunicationDevice();
            return "earpiece";
        }

        // Android 8–11 兼容路径
        boolean hasBt = hasConnectedBluetooth(am);
        if (preferBluetooth && hasBt && am.isBluetoothScoAvailableOffCall()) {
            am.setSpeakerphoneOn(false);
            am.startBluetoothSco();
            am.setBluetoothScoOn(true);
            return "bluetooth";
        }
        if ("bluetooth".equals(route)) {
            if (hasBt && am.isBluetoothScoAvailableOffCall()) {
                am.setSpeakerphoneOn(false);
                am.startBluetoothSco();
                am.setBluetoothScoOn(true);
                return "bluetooth";
            }
            route = "speaker";
        }
        am.stopBluetoothSco();
        am.setBluetoothScoOn(false);
        am.setSpeakerphoneOn("speaker".equals(route));
        return route;
    }

    private static boolean hasConnectedBluetooth(AudioManager am) {
        AudioDeviceInfo[] outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        if (outputs == null) return false;
        for (AudioDeviceInfo d : outputs) {
            int type = d.getType();
            if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) {
                return true;
            }
        }
        return false;
    }

    private static AudioDeviceInfo findDevice(List<AudioDeviceInfo> devices, String route) {
        if (devices == null) return null;
        for (AudioDeviceInfo d : devices) {
            int type = d.getType();
            if ("bluetooth".equals(route)) {
                if (
                    type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                    type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
                    type == AudioDeviceInfo.TYPE_HEARING_AID
                ) {
                    return d;
                }
            } else if ("speaker".equals(route)) {
                if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return d;
            } else {
                if (type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE || type == AudioDeviceInfo.TYPE_WIRED_HEADSET || type == AudioDeviceInfo.TYPE_USB_HEADSET) {
                    return d;
                }
            }
        }
        return null;
    }

    private static void resetAudio(Context context) {
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                am.clearCommunicationDevice();
            } else {
                am.stopBluetoothSco();
                am.setBluetoothScoOn(false);
                am.setSpeakerphoneOn(false);
            }
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) {
            // 释放音频焦点失败不影响退出通话
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String title = intent == null ? null : intent.getStringExtra(EXTRA_TITLE);
        String path = intent == null ? "/team" : Shell.sitePath(intent.getStringExtra(EXTRA_PATH), "/team");
        AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (am != null) {
            try {
                am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            } catch (Exception ignored) {}
        }
        Notification notification = buildNotification(title, path);
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (SecurityException e) {
            resetAudio(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        resetAudio(this);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private Notification buildNotification(String title, String path) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null && nm.getNotificationChannel(CHANNEL_HUDDLE) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_HUDDLE, getString(R.string.channel_huddle), NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(MainActivity.EXTRA_OPEN_PATH, path);
        PendingIntent pi = PendingIntent.getActivity(this, NOTIFICATION_ID, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String body = (title == null || title.isEmpty()) ? getString(R.string.huddle_body_default) : getString(R.string.huddle_body_named, title);
        return new NotificationCompat.Builder(this, CHANNEL_HUDDLE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.huddle_title))
            .setContentText(body)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(pi)
            .build();
    }
}

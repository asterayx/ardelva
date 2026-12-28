package ai.ardelva.android;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/**
 * R3-P1-05：Google Play 构建专属的 FCM 接收服务（仅在启用 enableFcm / 存在 google-services.json 时编译打入 APK）。
 * - onNewToken：持久化 FCM 令牌并通过 ShellPlugin 触发前台向 /api/devices 登记；
 * - onMessageReceived：统一处理 data-only 的 call_invite / call_handled / im 推送，锁屏直达来电通知与多端停铃。
 */
public final class ArdelvaFirebaseMessagingService extends FirebaseMessagingService {

    @Override
    public void onNewToken(String token) {
        super.onNewToken(token);
        ShellPlugin.saveFcmToken(getApplicationContext(), token);
    }

    @Override
    public void onMessageReceived(RemoteMessage remoteMessage) {
        super.onMessageReceived(remoteMessage);
        if (remoteMessage == null) return;
        Map<String, String> data = remoteMessage.getData();
        if (data != null && !data.isEmpty()) {
            ShellPlugin.handleRemotePushData(getApplicationContext(), data);
        }
    }
}

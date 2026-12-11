package ai.ardelva.android;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.time.Duration;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;

/**
 * 设备工具（服务器 `src/devicetools.ts` 的标准）在 Android 上的实现：剪贴板、本地定时通知、打开链接；
 * 以及系统通知本身。网页在 WebSocket hello 里上报能执行的工具（server/web/lib/shellTools.ts），
 * 服务器把调用交给这台设备时网页调用 `shell_device_tool`，结果文字交回服务器给模型看。
 * 都在主线程调用（剪贴板要求）。
 */
public final class DeviceTools {

    private DeviceTools() {}

    /** 任务完成、需要确认 */
    private static final String CHANNEL_RUNS = "runs";
    /** 模型安排的提醒 */
    private static final String CHANNEL_REMINDERS = "reminders";
    private static final Duration MAX_DELAY = Duration.ofDays(30);
    private static final Set<String> OPENABLE = Set.of("http", "https", "mailto", "tel", "sms", "geo");
    private static final AtomicInteger ids = new AtomicInteger((int) (System.currentTimeMillis() / 1000 % 100_000) * 100);

    public static String run(Context c, String name, String arguments) throws Exception {
        JSONObject args;
        try {
            args = new JSONObject(arguments == null || arguments.trim().isEmpty() ? "{}" : arguments);
        } catch (Exception e) {
            throw new IllegalArgumentException("参数不是有效的 JSON：" + e.getMessage());
        }
        switch (name) {
            case "clipboard_read": {
                ClipboardManager cm = (ClipboardManager) c.getSystemService(Context.CLIPBOARD_SERVICE);
                ClipData clip = cm.getPrimaryClip();
                CharSequence text = clip != null && clip.getItemCount() > 0 ? clip.getItemAt(0).coerceToText(c) : null;
                if (text == null || text.length() == 0) return "剪贴板为空（或者里面不是文字）。";
                return Shell.truncate(text.toString(), Shell.CLIPBOARD_LIMIT);
            }
            case "clipboard_write": {
                String text = args.optString("text", "");
                ClipboardManager cm = (ClipboardManager) c.getSystemService(Context.CLIPBOARD_SERVICE);
                cm.setPrimaryClip(ClipData.newPlainText("Ardelva", text));
                return "已复制 " + text.codePointCount(0, text.length()) + " 个字符。";
            }
            case "open_url": {
                String raw = args.optString("url", "").trim();
                if (raw.isEmpty()) throw new IllegalArgumentException("缺少 url");
                Uri uri = Uri.parse(raw);
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                if (!OPENABLE.contains(scheme)) throw new IllegalArgumentException("不支持在手机上打开 " + scheme + ": 链接");
                try {
                    c.startActivity(new Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                } catch (Exception e) {
                    throw new IllegalStateException("没有能打开这个链接的 App");
                }
                return "已在手机上打开：" + raw;
            }
            case "schedule_notification":
                return schedule(c, args);
            default:
                throw new IllegalArgumentException("这台设备不能执行 " + name);
        }
    }

    private static String schedule(Context c, JSONObject args) {
        String title = args.optString("title", "").trim();
        if (title.isEmpty()) throw new IllegalArgumentException("缺少 title");
        String body = args.optString("body", "").trim();
        ZoneId zone = ZoneId.systemDefault();
        ZonedDateTime now = ZonedDateTime.now(zone);
        ZonedDateTime when;
        double secs = args.optDouble("delay_seconds", Double.NaN);
        String fireAt = args.optString("fire_at", "").trim();
        if (!Double.isNaN(secs) && secs >= 0) {
            when = now.plusNanos((long) (secs * 1e9));
        } else if (!fireAt.isEmpty()) {
            when = Shell.parseLocalTime(fireAt, zone);
            if (when == null) throw new IllegalArgumentException("看不懂时间「" + fireAt + "」，请用 yyyy-MM-dd HH:mm");
            if (!when.isAfter(now)) throw new IllegalArgumentException("提醒时间已经过了");
        } else {
            throw new IllegalArgumentException("需要 delay_seconds 或 fire_at");
        }
        if (Duration.between(now, when).compareTo(MAX_DELAY) > 0) throw new IllegalArgumentException("最多只能安排 30 天以内的提醒");

        int id = ids.incrementAndGet();
        Intent i = new Intent(c, Reminder.class).putExtra("title", title).putExtra("body", body).putExtra("id", id);
        PendingIntent pi = PendingIntent.getBroadcast(c, id, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        long at = when.toInstant().toEpochMilli();
        boolean exact = Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms();
        if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        return (
            "已安排在 " +
            when.format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")) +
            " 提醒「" +
            title +
            "」" +
            (exact ? "。" : "（系统没有允许精确闹钟，可能晚几分钟）。") +
            "手机重启后提醒会失效。"
        );
    }

    /** 系统通知；path 不为空时点通知打开服务器网页上的这个页面 */
    public static void notify(Context c, String title, String body, String path) {
        post(c, CHANNEL_RUNS, ids.incrementAndGet(), title, body, path);
    }

    private static void post(Context c, String channel, int id, String title, String body, String path) {
        ensureChannels(c);
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (path != null) open.putExtra(MainActivity.EXTRA_OPEN_PATH, path);
        PendingIntent pi = PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pi);
        try {
            NotificationManagerCompat.from(c).notify(id, n.build());
        } catch (SecurityException e) {
            throw new IllegalStateException("没有通知权限：请在系统设置里允许 Ardelva 发通知");
        }
    }

    private static void ensureChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CHANNEL_RUNS) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_RUNS, "任务和确认", NotificationManager.IMPORTANCE_DEFAULT));
        }
        if (nm.getNotificationChannel(CHANNEL_REMINDERS) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_REMINDERS, "提醒", NotificationManager.IMPORTANCE_HIGH));
        }
    }

    /** 定时通知到点 */
    public static class Reminder extends BroadcastReceiver {

        @Override
        public void onReceive(Context c, Intent i) {
            try {
                post(c, CHANNEL_REMINDERS, i.getIntExtra("id", ids.incrementAndGet()), i.getStringExtra("title"), i.getStringExtra("body"), null);
            } catch (Exception ignored) {
                // 没有通知权限时什么也做不了
            }
        }
    }
}

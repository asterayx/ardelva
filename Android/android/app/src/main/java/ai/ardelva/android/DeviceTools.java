package ai.ardelva.android;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.webkit.WebView;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.content.FileProvider;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.time.Duration;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;

/**
 * 设备工具（服务器 `src/devicetools.ts` 的标准）在 Android 上的实现：剪贴板、本地定时通知、打开链接；
 * 以及系统通知、CallStyle 来电通知（接听/拒绝 + 铃声）、文件保存（Downloads/Ardelva）、系统分享和系统打印。
 */
public final class DeviceTools {

    private DeviceTools() {}

    /** 任务完成、需要确认 */
    private static final String CHANNEL_RUNS = "runs";
    /** 模型安排的提醒 */
    private static final String CHANNEL_REMINDERS = "reminders";
    /** 文件导出保存完成 */
    private static final String CHANNEL_DOWNLOADS = "downloads";
    private static final String CHANNEL_IM = "im";
    /** 使用独立 v2 通道启用原生来电铃声音频属性（已创建的旧通道声音在 Android 8+ 不可变） */
    private static final String CHANNEL_CALLS = "calls_v2";
    private static final String EXTRA_CALL_MEETING_ID = "meetingId";
    private static final String EXTRA_CALL_NOTIF_ID = "notifId";
    private static final Duration MAX_DELAY = Duration.ofDays(30);
    private static final Set<String> OPENABLE = Set.of("http", "https", "mailto", "tel", "sms", "geo");
    private static final AtomicInteger ids = new AtomicInteger((int) (System.currentTimeMillis() / 1000 % 100_000) * 100);
    private static final Set<Integer> activeCallNotifIds = ConcurrentHashMap.newKeySet();

    static String str(Context c, int resId, String fallback) {
        if (c == null) return fallback;
        try {
            String v = c.getString(resId);
            return (v == null || v.isEmpty()) ? fallback : v;
        } catch (Exception ignored) {
            return fallback;
        }
    }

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

    /** 保存网页导出的文件（PDF / Word / 表格 / 轻应用成果等）到手机下载目录，并弹出可点击打开的通知 */
    public static String saveFile(Context c, String rawFilename, String rawMime, byte[] bytes) throws IOException {
        if (bytes == null || bytes.length == 0) throw new IllegalArgumentException("文件内容为空");
        if (bytes.length > Shell.MAX_SAVE_BYTES) throw new IllegalArgumentException("文件超过 50 MB 上限");
        return saveFile(c, rawFilename, rawMime, new ByteArrayInputStream(bytes));
    }

    /** 流式保存导出文件（避免在内存中再整份拷贝一份 byte[]），并返回 MediaStore/文件系统实际写入的文件名 */
    public static String saveFile(Context c, String rawFilename, String rawMime, InputStream in) throws IOException {
        if (in == null) throw new IllegalArgumentException("文件内容为空");
        String filename = Shell.sanitizeFilename(rawFilename, "download");
        String mime = Shell.safeMimeType(rawMime);
        Uri savedUri;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver resolver = c.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(MediaStore.Downloads.MIME_TYPE, mime);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Ardelva");
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            savedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (savedUri == null) throw new IOException("无法创建下载文件");
            try (OutputStream out = resolver.openOutputStream(savedUri)) {
                if (out == null) throw new IOException("无法写入下载文件");
                copyBounded(in, out);
            } catch (IOException | IllegalArgumentException e) {
                resolver.delete(savedUri, null, null);
                throw e;
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(savedUri, done, null, null);
            filename = queryDisplayName(resolver, savedUri, filename);
        } else {
            File dir = c.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) throw new IOException("无法访问下载目录");
            if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
            File target = uniqueFile(dir, filename);
            try (FileOutputStream out = new FileOutputStream(target)) {
                copyBounded(in, out);
            } catch (IOException | IllegalArgumentException e) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
                throw e;
            }
            filename = target.getName();
            savedUri = FileProvider.getUriForFile(c, c.getPackageName() + ".fileprovider", target);
        }
        notifyDownload(c, filename, savedUri, mime);
        return filename;
    }

    private static void copyBounded(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[16 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > Shell.MAX_SAVE_BYTES) throw new IllegalArgumentException("文件超过 50 MB 上限");
            out.write(buf, 0, n);
        }
        if (total == 0) throw new IllegalArgumentException("文件内容为空");
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor = resolver.query(uri, new String[] { MediaStore.Downloads.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int col = cursor.getColumnIndex(MediaStore.Downloads.DISPLAY_NAME);
                if (col >= 0) {
                    String actual = cursor.getString(col);
                    if (actual != null && !actual.isEmpty()) return actual;
                }
            }
        } catch (Exception ignored) {
            // 回退到请求的文件名
        }
        return fallback;
    }

    private static File uniqueFile(File dir, String filename) {
        File f = new File(dir, filename);
        if (!f.exists()) return f;
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            File next = new File(dir, stem + " (" + i + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, stem + "-" + System.currentTimeMillis() + ext);
    }

    private static void notifyDownload(Context c, String filename, Uri uri, String mime) {
        ensureChannels(c);
        Intent view = new Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        int id = ids.incrementAndGet();
        PendingIntent pi = PendingIntent.getActivity(c, id, view, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, CHANNEL_DOWNLOADS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(str(c, R.string.saved_file_title, "已保存文件"))
            .setContentText(filename)
            .setAutoCancel(true)
            .setContentIntent(pi);
        try {
            NotificationManagerCompat.from(c).notify(id, n.build());
        } catch (SecurityException ignored) {
            // 没有通知权限时文件已保存成功，不报错
        }
    }

    /** 拉起 Android 系统分享面板（对应网页端 navigator.share） */
    public static void share(Context c, String title, String text, String url) {
        String payload = Shell.sharePayload(text, url);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_TEXT, payload);
        if (title != null && !title.trim().isEmpty()) {
            send.putExtra(Intent.EXTRA_SUBJECT, title.trim());
        }
        String chooserTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : str(c, R.string.share_title, "分享");
        Intent chooser = Intent.createChooser(send, chooserTitle);
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        c.startActivity(chooser);
    }

    /** 调用 Android 系统打印（支持「另存为 PDF」），对应网页端 window.print() */
    public static void printWebView(Context c, WebView webView, String title) {
        PrintManager pm = (PrintManager) c.getSystemService(Context.PRINT_SERVICE);
        if (pm == null) throw new IllegalStateException("这台设备不支持系统打印");
        String jobName = Shell.sanitizeFilename(title, "Ardelva");
        pm.print(jobName, webView.createPrintDocumentAdapter(jobName), new PrintAttributes.Builder().build());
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

    /** R5-P1-06 / R6-P2-06：短期已处理通话记录（5 分钟 TTL + SharedPreferences 持久化），防止停铃后进程被杀、旧来电邀请迟到时再次响铃 */
    private static final long HANDLED_CALL_TTL_MS = 5 * 60_000L;
    private static final String HANDLED_CALLS_PREFS = "ardelva_handled_calls";
    private static final ConcurrentHashMap<String, Long> handledMeetings = new ConcurrentHashMap<>();

    public static void markCallHandled(String meetingId) {
        markCallHandled(null, meetingId);
    }

    public static void markCallHandled(Context c, String meetingId) {
        if (meetingId == null || meetingId.trim().isEmpty()) return;
        String key = meetingId.trim();
        long now = System.currentTimeMillis();
        long exp = now + HANDLED_CALL_TTL_MS;
        pruneHandledMeetings(now);
        handledMeetings.put(key, exp);
        if (c != null) {
            try {
                android.content.SharedPreferences prefs = c.getApplicationContext().getSharedPreferences(HANDLED_CALLS_PREFS, Context.MODE_PRIVATE);
                android.content.SharedPreferences.Editor ed = prefs.edit();
                java.util.Map<String, ?> all = prefs.getAll();
                if (all.size() >= 64) {
                    for (java.util.Map.Entry<String, ?> e : all.entrySet()) {
                        if (e.getValue() instanceof Long && (Long) e.getValue() <= now) ed.remove(e.getKey());
                    }
                }
                ed.putLong(key, exp).apply();
            } catch (Exception ignored) {
                // 受限环境安全降级为内存去重
            }
        }
    }

    public static boolean isCallHandled(String meetingId) {
        return isCallHandled(null, meetingId);
    }

    public static boolean isCallHandled(Context c, String meetingId) {
        if (meetingId == null || meetingId.trim().isEmpty()) return false;
        String key = meetingId.trim();
        long now = System.currentTimeMillis();
        Long exp = handledMeetings.get(key);
        if (exp != null) {
            if (exp > now) return true;
            handledMeetings.remove(key, exp);
        }
        if (c != null) {
            try {
                android.content.SharedPreferences prefs = c.getApplicationContext().getSharedPreferences(HANDLED_CALLS_PREFS, Context.MODE_PRIVATE);
                long saved = prefs.getLong(key, 0L);
                if (saved > now) {
                    handledMeetings.put(key, saved);
                    return true;
                }
                if (saved > 0L) prefs.edit().remove(key).apply();
            } catch (Exception ignored) {
                // 安全降级
            }
        }
        return false;
    }

    static void clearHandledMeetingsForTest() {
        handledMeetings.clear();
    }

    private static void pruneHandledMeetings(long now) {
        if (handledMeetings.size() < 64) return;
        handledMeetings.entrySet().removeIf(e -> e.getValue() <= now);
    }

    /** 系统通知；path 不为空时点通知打开服务器网页上的这个页面 */
    public static void notify(Context c, String title, String body, String path) {
        String ch = (path != null && path.startsWith("/team/")) ? CHANNEL_IM : CHANNEL_RUNS;
        post(c, ch, ids.incrementAndGet(), title, body, path, null, false, true);
    }

    /** R5-P1-06：后台 FCM 接收路径安全降级——通知权限被拒时静默跳过而非抛出未捕获异常崩溃服务 */
    public static boolean notifySilently(Context c, String title, String body, String path) {
        String ch = (path != null && path.startsWith("/team/")) ? CHANNEL_IM : CHANNEL_RUNS;
        return post(c, ch, ids.incrementAndGet(), title, body, path, null, false, false);
    }

    /** 团队 Huddle 来电高优先级通知，带原生 CallStyle 接听/拒绝按钮与来电铃声 */
    public static void notifyCall(Context c, String title, String body, String path) {
        notifyCall(c, title, body, path, null);
    }

    public static void notifyCall(Context c, String title, String body, String path, String meetingId) {
        if (isCallHandled(c, meetingId)) return;
        int id = (meetingId != null && !meetingId.isEmpty()) ? callNotificationId(meetingId) : ids.incrementAndGet();
        post(c, CHANNEL_CALLS, id, title, body, path, meetingId, true, true);
    }

    public static boolean notifyCallSilently(Context c, String title, String body, String path, String meetingId) {
        if (isCallHandled(c, meetingId)) return false;
        int id = (meetingId != null && !meetingId.isEmpty()) ? callNotificationId(meetingId) : ids.incrementAndGet();
        return post(c, CHANNEL_CALLS, id, title, body, path, meetingId, true, false);
    }

    public static void cancelCallNotification(Context c, String meetingId) {
        NotificationManagerCompat nm = NotificationManagerCompat.from(c);
        if (meetingId != null && !meetingId.trim().isEmpty()) {
            markCallHandled(c, meetingId);
            int id = callNotificationId(meetingId.trim());
            activeCallNotifIds.remove(id);
            try {
                nm.cancel(id);
            } catch (SecurityException ignored) {
                // 通知权限被拒时安全降级
            }
            return;
        }
        // 未传 meetingId 时清理所有活跃来电通知
        for (Integer id : activeCallNotifIds.toArray(new Integer[0])) {
            activeCallNotifIds.remove(id);
            try {
                nm.cancel(id);
            } catch (SecurityException ignored) {}
        }
    }

    private static int callNotificationId(String meetingId) {
        return 700_000 + Math.abs(meetingId.hashCode() % 100_000);
    }

    private static boolean post(
        Context c,
        String channel,
        int id,
        String title,
        String body,
        String path,
        String meetingId,
        boolean isCall,
        boolean throwOnDenied
    ) {
        ensureChannels(c);
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (path != null) open.putExtra(MainActivity.EXTRA_OPEN_PATH, path);
        PendingIntent pi = PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(pi);
        if (isCall) {
            String callerName = (title == null || title.trim().isEmpty()) ? "Ardelva" : title.trim();
            Person caller = new Person.Builder().setName(callerName).setImportant(true).build();
            Intent decline = new Intent(c, CallActionReceiver.class)
                .putExtra(EXTRA_CALL_NOTIF_ID, id);
            if (meetingId != null && !meetingId.trim().isEmpty()) {
                decline.putExtra(EXTRA_CALL_MEETING_ID, meetingId.trim());
            }
            PendingIntent declinePi = PendingIntent.getBroadcast(
                c,
                id + 1,
                decline,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
            );
            n.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setOngoing(true)
                .setTimeoutAfter(45_000L)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, declinePi, pi));
            activeCallNotifIds.add(id);
        } else {
            n.setStyle(new NotificationCompat.BigTextStyle().bigText(body));
        }
        try {
            NotificationManagerCompat.from(c).notify(id, n.build());
            return true;
        } catch (SecurityException e) {
            if (isCall) activeCallNotifIds.remove(id);
            if (throwOnDenied) {
                throw new IllegalStateException(str(c, R.string.no_notification_permission, "没有通知权限：请在系统设置里允许 Ardelva 发通知"));
            }
            return false;
        }
    }

    private static void ensureChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_RUNS) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_RUNS, str(c, R.string.channel_runs, "任务和确认"), NotificationManager.IMPORTANCE_DEFAULT));
        }
        if (nm.getNotificationChannel(CHANNEL_REMINDERS) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_REMINDERS, str(c, R.string.channel_reminders, "提醒"), NotificationManager.IMPORTANCE_HIGH));
        }
        if (nm.getNotificationChannel(CHANNEL_DOWNLOADS) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_DOWNLOADS, str(c, R.string.channel_downloads, "文件下载"), NotificationManager.IMPORTANCE_DEFAULT));
        }
        if (nm.getNotificationChannel(CHANNEL_IM) == null) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL_IM, str(c, R.string.channel_im, "团队消息"), NotificationManager.IMPORTANCE_HIGH));
        }
        if (nm.getNotificationChannel(CHANNEL_CALLS) == null) {
            NotificationChannel callCh = new NotificationChannel(CHANNEL_CALLS, str(c, R.string.channel_calls, "团队通话来电"), NotificationManager.IMPORTANCE_HIGH);
            Uri ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            AudioAttributes audioAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            callCh.setSound(ringtone, audioAttrs);
            callCh.enableVibration(true);
            nm.createNotificationChannel(callCh);
        }
    }

    /** 定时通知到点 */
    public static class Reminder extends BroadcastReceiver {

        @Override
        public void onReceive(Context c, Intent i) {
            try {
                post(c, CHANNEL_REMINDERS, i.getIntExtra("id", ids.incrementAndGet()), i.getStringExtra("title"), i.getStringExtra("body"), null, null, false, false);
            } catch (Exception ignored) {
                // 没有通知权限时什么也做不了
            }
        }
    }

    /** 团队来电通知栏点「拒绝」后立即消通知、防复响并通知网页拒接 */
    public static class CallActionReceiver extends BroadcastReceiver {

        @Override
        public void onReceive(Context c, Intent i) {
            String meetingId = i.getStringExtra(EXTRA_CALL_MEETING_ID);
            int notifId = i.getIntExtra(EXTRA_CALL_NOTIF_ID, -1);
            if (meetingId != null && !meetingId.trim().isEmpty()) {
                cancelCallNotification(c, meetingId);
                ShellPlugin.dispatchCallDecline(meetingId);
            } else if (notifId >= 0) {
                activeCallNotifIds.remove(notifId);
                try {
                    NotificationManagerCompat.from(c).cancel(notifId);
                } catch (SecurityException ignored) {}
            }
        }
    }
}

package ai.ardelva.android;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.WebView;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * 壳和网页之间的桥（Capacitor 插件 `ArdelvaShell`）。
 *
 * 服务器网页（只有服务器那个源）通过 `invoke({ cmd, args })` 调用壳的命令，
 * 协议见 server/PROTOCOL.md「App 壳与网页的桥接」，网页那一侧在 server/web/lib/shell.ts。
 * 内置连接页（https://localhost）只能调用 `getServer`、`setServer`、`cancelChangeServer`。
 */
@CapacitorPlugin(name = "ArdelvaShell")
public class ShellPlugin extends Plugin {

    /** 连接页的源（Capacitor 默认的本地地址） */
    private static final String LOCAL_ORIGIN = "https://localhost";
    private static final String KEY_PENDING_VERIFIER = "pendingVerifier";
    private static final String KEY_PENDING_SERVER = "pendingServer";
    private static final String KEY_PENDING_RETURN = "pendingReturn";

    private final ExecutorService io = Executors.newCachedThreadPool();

    private MainActivity activity() {
        return (MainActivity) getActivity();
    }

    private interface Action {
        void run(String server) throws Exception;
    }

    /** 在主线程检查发起调用的顶层页面源与顶层注入令牌，防止子帧借桥越权调用 */
    private void fromPage(PluginCall call, boolean serverPage, Action action) {
        getBridge()
            .executeOnMainThread(() -> {
                MainActivity act = activity();
                if (act == null) {
                    call.reject("界面尚未就绪");
                    return;
                }
                String origin = Shell.originOf(getBridge().getWebView().getUrl());
                String server = act.server();
                String expectedToken = act.bridgeToken();
                String providedToken = call.getString("__shellToken", "");
                // P1-15：旧 WebView 不支持 DOCUMENT_START_SCRIPT（expectedToken == null）时，服务端敏感桥接命令必须 fail-closed 拒绝，绝不静默放行
                boolean tokenOk = serverPage
                    ? (expectedToken != null && !expectedToken.isEmpty() && expectedToken.equals(providedToken))
                    : (expectedToken == null || expectedToken.equals(providedToken));
                boolean originOk = serverPage ? server != null && server.equals(origin) : server == null && LOCAL_ORIGIN.equals(origin);
                if (!originOk || !tokenOk) {
                    call.reject("这个页面不能调用壳的命令");
                    return;
                }
                try {
                    action.run(server);
                } catch (Exception e) {
                    call.reject(e.getMessage() == null ? e.toString() : e.getMessage());
                }
            });
    }

    // MARK: 连接页

    @PluginMethod
    public void getServer(PluginCall call) {
        fromPage(call, false, (s) -> {
            JSObject r = new JSObject();
            r.put("server", MainActivity.savedServer(getContext()));
            call.resolve(r);
        });
    }

    /** 取消「更换服务器」：返回此前已保存的服务器 */
    @PluginMethod
    public void cancelChangeServer(PluginCall call) {
        fromPage(call, false, (s) -> {
            call.resolve();
            if (MainActivity.savedServer(getContext()) != null) {
                MainActivity.restart(getContext(), false);
            }
        });
    }

    /** 检查地址上确实是 Ardelva 服务器（/api/health），保存后打开它 */
    @PluginMethod
    public void setServer(PluginCall call) {
        fromPage(call, false, (s) -> {
            String origin = Shell.normalizeServer(call.getString("url", ""));
            io.execute(() -> {
                try {
                    Response res = request("GET", origin + "/api/health", null);
                    boolean ok = res.code == 200 && new JSONObject(res.body).optBoolean("ok", false);
                    if (!ok) {
                        call.reject("这个地址不是 Ardelva 服务器");
                        return;
                    }
                } catch (Exception e) {
                    call.reject("连不上服务器：" + e.getMessage());
                    return;
                }
                MainActivity.prefs(getContext()).edit().putString(MainActivity.KEY_SERVER, origin).apply();
                JSObject r = new JSObject();
                r.put("server", origin);
                call.resolve(r);
                MainActivity.restart(getContext(), false);
            });
        });
    }

    // MARK: 服务器网页

    @PluginMethod
    public void invoke(PluginCall call) {
        String cmd = call.getString("cmd", "");
        JSObject args = call.getObject("args", new JSObject());
        fromPage(call, true, (server) -> {
            switch (cmd) {
                case "shell_login" -> {
                    login(server, args.optString("returnTo", "/"));
                    call.resolve();
                }
                case "shell_notify" -> {
                    String path = args.optString("path", "");
                    DeviceTools.notify(getContext(), args.optString("title", "Ardelva"), args.optString("body", ""), path.isEmpty() ? null : path);
                    call.resolve();
                }
                case "shell_device_tool" -> {
                    String text = DeviceTools.run(getContext(), args.optString("name", ""), args.optString("arguments", "{}"));
                    JSObject r = new JSObject();
                    r.put("value", text);
                    call.resolve(r);
                }
                case "shell_save_file" -> {
                    String filename = args.optString("filename", "download");
                    String mime = args.optString("mime", "application/octet-stream");
                    String base64 = args.optString("base64", "");
                    if (base64.isEmpty()) {
                        call.reject("文件内容为空");
                        return;
                    }
                    if (!Shell.withinSaveBase64Limit(base64)) {
                        call.reject("文件超过 50 MB 保存上限");
                        return;
                    }
                    io.execute(() -> {
                        try (InputStream decoded = Base64.getDecoder().wrap(new java.io.ByteArrayInputStream(base64.getBytes(StandardCharsets.US_ASCII)))) {
                            String saved = DeviceTools.saveFile(getContext(), filename, mime, decoded);
                            JSObject r = new JSObject();
                            r.put("value", saved);
                            call.resolve(r);
                        } catch (Exception e) {
                            call.reject(e.getMessage() == null ? e.toString() : e.getMessage());
                        }
                    });
                }
                case "shell_print" -> {
                    DeviceTools.printWebView(getActivity(), getBridge().getWebView(), args.optString("title", "Ardelva"));
                    call.resolve();
                }
                case "shell_share" -> {
                    DeviceTools.share(getActivity(), args.optString("title", ""), args.optString("text", ""), args.optString("url", ""));
                    call.resolve();
                }
                case "shell_recording" -> {
                    boolean active = args.optBoolean("active", false);
                    if (active) RecordingService.start(getContext(), args.optString("title", ""));
                    else RecordingService.stop(getContext());
                    call.resolve();
                }
                case "shell_call_alert" -> {
                    String path = args.optString("path", "/team");
                    String meetingId = args.optString("meetingId", "");
                    String defaultBody = getContext().getString(R.string.incoming_call_default_body);
                    DeviceTools.notifyCall(
                        getContext(),
                        args.optString("title", "Ardelva"),
                        args.optString("body", defaultBody),
                        path.isEmpty() ? "/team" : path,
                        meetingId.isEmpty() ? null : meetingId
                    );
                    call.resolve();
                }
                case "shell_call_dismiss" -> {
                    DeviceTools.cancelCallNotification(getContext(), args.optString("meetingId", ""));
                    call.resolve();
                }
                case "shell_huddle" -> {
                    boolean active = args.optBoolean("active", false);
                    if (active) {
                        HuddleCallService.start(getContext(), args.optString("title", ""), args.optString("path", "/team"));
                    } else {
                        HuddleCallService.stop(getContext());
                    }
                    call.resolve();
                }
                case "shell_audio_route" -> {
                    String applied = HuddleCallService.setAudioRoute(
                        getContext(),
                        args.optString("route", "speaker"),
                        args.optBoolean("preferBluetooth", false)
                    );
                    JSObject r = new JSObject();
                    r.put("value", applied);
                    call.resolve(r);
                }
                case "shell_keepalive" -> {
                    boolean active = args.optBoolean("active", false);
                    if (active) ImKeepAliveService.start(getContext(), args.optString("title", ""));
                    else ImKeepAliveService.stop(getContext());
                    call.resolve();
                }
                case "shell_theme" -> {
                    MainActivity act = activity();
                    if (act != null) act.applySystemBarsTheme(args.optBoolean("dark", false));
                    call.resolve();
                }
                case "shell_change_server" -> {
                    call.resolve();
                    MainActivity.restart(getContext(), true);
                }
                case "shell_request_notifications" -> {
                    MainActivity act = activity();
                    if (act != null) act.askNotificationPermission();
                    call.resolve();
                }
                case "shell_notification_status" -> {
                    boolean granted = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
                    JSObject status = new JSObject();
                    status.put("granted", granted);
                    JSObject r = new JSObject();
                    r.put("value", status);
                    call.resolve(r);
                }
                case "shell_open_notification_settings" -> {
                    openNotificationSettings();
                    call.resolve();
                }
                case "shell_push_info" -> {
                    JSObject info = resolvePushInfo(getContext());
                    JSObject r = new JSObject();
                    r.put("value", info);
                    call.resolve(r);
                }
                default -> call.reject("壳没有命令 " + cmd);
            }
        });
    }

    private void openNotificationSettings() {
        Context ctx = getContext();
        Intent intent = new Intent();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
        } else {
            intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.fromParts("package", ctx.getPackageName(), null));
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            ctx.startActivity(intent);
        } catch (Exception e) {
            Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.fromParts("package", ctx.getPackageName(), null))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(fallback);
        }
    }

    private static final String KEY_FCM_TOKEN = "fcmToken";
    private static final String KEY_SELFHOST_INSTALL_ID = "selfhostInstallId";
    private static volatile ShellPlugin activeInstance;

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        // 若冷启动在 MainActivity.onCreate 未走 DOCUMENT_START_SCRIPT 消费，这里兜底打开目标站内路径
        Intent launch = getActivity() == null ? null : getActivity().getIntent();
        String initialPath = consumeIntentOpenPath(launch);
        if (initialPath != null) openInPage(initialPath);
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) activeInstance = null;
        super.handleOnDestroy();
    }

    static String consumeIntentOpenPath(Intent intent) {
        if (intent == null) return null;
        String resolved = Shell.intentOpenPath(
            intent.getStringExtra(MainActivity.EXTRA_OPEN_PATH),
            intent.getStringExtra("kind"),
            intent.getStringExtra("path"),
            intent.getStringExtra("orgId"),
            intent.getStringExtra("channelId"),
            intent.getStringExtra("inboxId")
        );
        if (resolved != null) {
            intent.removeExtra(MainActivity.EXTRA_OPEN_PATH);
            intent.removeExtra("kind");
            intent.removeExtra("path");
            intent.removeExtra("orgId");
            intent.removeExtra("channelId");
            intent.removeExtra("inboxId");
        }
        return resolved;
    }

    /** 来电通知栏点击「拒绝」按钮时通知正在运行的 WebView 同步拒接 */
    static void dispatchCallDecline(String meetingId) {
        if (meetingId == null || meetingId.trim().isEmpty()) return;
        ShellPlugin plugin = activeInstance;
        if (plugin == null || plugin.getBridge() == null) return;
        plugin.getBridge().executeOnMainThread(() -> {
            MainActivity act = plugin.activity();
            WebView wv = plugin.getBridge() == null ? null : plugin.getBridge().getWebView();
            if (act == null || wv == null) return;
            String server = act.server();
            if (server != null && server.equals(Shell.originOf(wv.getUrl()))) {
                wv.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('ardelva-shell-call-decline',{detail:" + Shell.js(meetingId.trim()) + "}))",
                    null
                );
            }
        });
    }

    /** Play 构建写入 FCM 令牌后自动返回 fcm 通道；非 GMS / 国产机返回持久化 selfhost 安装 ID */
    static JSObject resolvePushInfo(Context context) {
        SharedPreferences p = MainActivity.prefs(context);
        String fcm = p.getString(KEY_FCM_TOKEN, null);
        JSObject info = new JSObject();
        if (fcm != null && !fcm.trim().isEmpty()) {
            info.put("channel", "fcm");
            info.put("token", fcm.trim());
            info.put("environment", "production");
            return info;
        }
        String installId = p.getString(KEY_SELFHOST_INSTALL_ID, null);
        if (installId == null || installId.trim().isEmpty()) {
            installId = "selfhost_" + java.util.UUID.randomUUID().toString().replace("-", "");
            p.edit().putString(KEY_SELFHOST_INSTALL_ID, installId).apply();
        }
        info.put("channel", "selfhost");
        info.put("token", installId);
        info.put("environment", "production");
        return info;
    }

    /** P1-14：供 Google Play 构建的 FirebaseMessagingService.onNewToken 写入刷新后的 FCM 令牌并即时通知前台页面同步登记 */
    public static void saveFcmToken(Context context, String token) {
        if (context == null || token == null || token.trim().isEmpty()) return;
        MainActivity.prefs(context).edit().putString(KEY_FCM_TOKEN, token.trim()).apply();
        ShellPlugin plugin = activeInstance;
        if (plugin != null && plugin.getBridge() != null) {
            plugin.getBridge().executeOnMainThread(() -> {
                MainActivity act = plugin.activity();
                WebView wv = plugin.getBridge() == null ? null : plugin.getBridge().getWebView();
                if (act == null || wv == null) return;
                String server = act.server();
                if (server != null && server.equals(Shell.originOf(wv.getUrl()))) {
                    wv.evaluateJavascript("window.dispatchEvent(new CustomEvent('ardelva-app-active'))", null);
                }
            });
        }
    }

    /** P1-14 / R3-P1-03 / R5-P1-06：供 Google Play 构建的 FirebaseMessagingService.onMessageReceived 处理 data-only 来电、停铃（含乱序防复响）、审批箱与团队消息 */
    public static void handleRemotePushData(Context context, java.util.Map<String, String> data) {
        if (context == null || data == null || data.isEmpty()) return;
        String kind = data.getOrDefault("kind", "im");
        String meetingId = data.get("meetingId");
        String title = data.getOrDefault("title", "Ardelva");
        String body = data.getOrDefault("body", "");
        String path = Shell.intentOpenPath(null, kind, data.get("path"), data.get("orgId"), data.get("channelId"), data.get("inboxId"));
        if (path == null) path = "/team";
        if ("call_handled".equals(kind)) {
            DeviceTools.cancelCallNotification(context, meetingId);
            return;
        }
        if ("call_invite".equals(kind)) {
            if (DeviceTools.isCallHandled(context, meetingId)) {
                return;
            }
            String target = path;
            if (meetingId != null && !meetingId.isEmpty()) {
                String sep = path.contains("?") ? "&" : "?";
                String video = "direct_video".equals(data.get("callKind")) ? "1" : "0";
                target = path + sep + "acceptMeeting=" + Uri.encode(meetingId) + "&video=" + video;
            }
            String defaultBody = DeviceTools.str(context, R.string.incoming_call_default_body, "收到团队通话邀请");
            DeviceTools.notifyCallSilently(context, title, body.isEmpty() ? defaultBody : body, target, meetingId);
            return;
        }
        DeviceTools.notifySilently(context, title, body, path);
    }

    // MARK: 登录

    static String deviceName(Context c) {
        String name = Settings.Global.getString(c.getContentResolver(), Settings.Global.DEVICE_NAME);
        if (name == null || name.trim().isEmpty()) {
            String model = Build.MODEL == null ? "" : Build.MODEL;
            String maker = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER;
            name = model.toLowerCase().startsWith(maker.toLowerCase()) ? model : (maker + " " + model).trim();
        }
        return name.isEmpty() ? "Android" : name;
    }

    private void login(String server, String returnTo) throws Exception {
        String verifier = Shell.randomVerifier();
        // 进程可能在用户登录的这段时间被系统回收，所以记在 SharedPreferences 里
        MainActivity.prefs(getContext())
            .edit()
            .putString(KEY_PENDING_VERIFIER, verifier)
            .putString(KEY_PENDING_SERVER, server)
            .putString(KEY_PENDING_RETURN, Shell.sitePath(returnTo, "/"))
            .apply();
        String url =
            server +
            "/auth/login?client=android&challenge=" +
            Shell.challengeFor(verifier) +
            "&device=" +
            URLEncoder.encode(deviceName(getContext()), "UTF-8");
        try {
            new CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(getActivity(), Uri.parse(url));
        } catch (Exception e) {
            // 没有支持 Custom Tabs 的浏览器：交给默认浏览器
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        }
    }

    /**
     * 1. 内置错误提示页（offline.html）里的 `ardelva://reload`、`ardelva://change-server` 在壳内直接处理，不暴露给外部浏览器；
     * 2. 连接页（server == null）禁止在 WebView 主帧内加载非内置源页面；
     * 3. 网页直接跳到 /auth/login 时改走系统浏览器 + PKCE。
     */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        if (url == null) return null;
        if ("ardelva".equals(url.getScheme())) {
            String currentUrl = getBridge().getWebView().getUrl();
            boolean fromOfflinePage = currentUrl != null && currentUrl.startsWith(LOCAL_ORIGIN + "/offline.html");
            if (fromOfflinePage && "reload".equals(url.getHost())) {
                MainActivity.restart(getContext(), false);
                return true;
            }
            if (fromOfflinePage && "change-server".equals(url.getHost())) {
                MainActivity.restart(getContext(), true);
                return true;
            }
            return true;
        }
        String server = activity().server();
        if (server == null) {
            return LOCAL_ORIGIN.equals(Shell.originOf(url.toString())) ? null : true;
        }
        if (!server.equals(Shell.originOf(url.toString())) || !"/auth/login".equals(url.getPath())) return null;
        String client = url.getQueryParameter("client");
        if (client != null && !client.equals("web")) return null;
        try {
            login(server, url.getQueryParameter("return"));
        } catch (Exception e) {
            return null;
        }
        return true;
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        Uri data = intent.getData();
        if (data != null && "ardelva".equals(data.getScheme()) && "auth".equals(data.getHost())) {
            String code = data.getQueryParameter("code");
            if (code != null && !code.isEmpty()) io.execute(() -> redeem(code));
            return;
        }
        String path = consumeIntentOpenPath(intent);
        if (path != null) openInPage(path);
    }

    private void redeem(String code) {
        SharedPreferences p = MainActivity.prefs(getContext());
        String verifier = p.getString(KEY_PENDING_VERIFIER, null);
        String server = p.getString(KEY_PENDING_SERVER, null);
        String returnTo = p.getString(KEY_PENDING_RETURN, "/");
        p.edit().remove(KEY_PENDING_VERIFIER).remove(KEY_PENDING_SERVER).remove(KEY_PENDING_RETURN).apply();
        if (verifier == null || server == null) {
            dispatchAuthError(getContext().getString(R.string.auth_no_pending));
            return;
        }
        String token;
        try {
            JSONObject body = new JSONObject()
                .put("code", code)
                .put("verifier", verifier)
                .put("name", deviceName(getContext()))
                .put("platform", "android");
            Response res = request("POST", server + "/auth/redeem", body.toString());
            JSONObject json = new JSONObject(res.body);
            token = json.optString("token", "");
            if (token.isEmpty()) {
                dispatchAuthError(json.optString("error", getContext().getString(R.string.auth_redeem_failed)));
                return;
            }
        } catch (Exception e) {
            String msg = e.getMessage() == null ? e.toString() : e.getMessage();
            dispatchAuthError(getContext().getString(R.string.auth_redeem_failed_detail, msg));
            return;
        }
        String failMsg = getContext().getString(R.string.auth_failed_retry);
        // 只往服务器那个源的页面里写令牌；页面还没加载好（冷启动）时稍后再试
        String js =
            "(function(){if(location.origin!==" +
            Shell.js(server) +
            ")return false;fetch('/api/me',{headers:{authorization:'Bearer '+" +
            Shell.js(token) +
            ",'x-ardelva-browser':'1'},redirect:'error',cache:'no-store'}).then(r=>{if(!r.ok)throw Error();" +
            "localStorage.removeItem('ardelva.token');localStorage.removeItem('ardelva.signedOut');location.replace(" +
            Shell.js(returnTo) +
            ");}).catch(()=>window.dispatchEvent(new CustomEvent('ardelva-shell-auth-error',{detail:" +
            Shell.js(failMsg) +
            "})));return true})()";
        evalUntilTrue(js, 20);
    }

    private void evalUntilTrue(String js, int tries) {
        getBridge()
            .executeOnMainThread(() -> {
                WebView w = getBridge().getWebView();
                w.evaluateJavascript(js, (result) -> {
                    if (!"true".equals(result) && tries > 1) {
                        w.postDelayed(() -> evalUntilTrue(js, tries - 1), 500);
                    }
                });
            });
    }

    /** 点通知：页面已经打开时让网页自己跳过去（server/web/lib/shell.ts 的 onShellOpen），否则直接打开那个地址 */
    private void openInPage(String path) {
        String server = activity().server();
        if (server == null) return;
        String js =
            "(function(){if(location.origin!==" +
            Shell.js(server) +
            "||document.readyState==='loading')return false;window.dispatchEvent(new CustomEvent('ardelva-shell-open',{detail:" +
            Shell.js(path) +
            "}));return true})()";
        getBridge()
            .executeOnMainThread(() -> {
                WebView w = getBridge().getWebView();
                w.evaluateJavascript(js, (result) -> {
                    if (!"true".equals(result)) w.loadUrl(server + path);
                });
            });
    }

    private void dispatchAuthError(String message) {
        String js = "window.dispatchEvent(new CustomEvent('ardelva-shell-auth-error',{detail:" + Shell.js(message) + "}))";
        getBridge().executeOnMainThread(() -> getBridge().getWebView().evaluateJavascript(js, null));
    }

    // MARK: HTTP

    private record Response(int code, String body) {}

    private static Response request(String method, String url, String json) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(15_000);
            c.setReadTimeout(15_000);
            c.setRequestProperty("Accept", "application/json");
            if (json != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream out = c.getOutputStream()) {
                    out.write(json.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = "";
            if (in != null) {
                try (in) {
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] b = new byte[8192];
                    for (int n; (n = in.read(b)) > 0; ) buf.write(b, 0, n);
                    body = buf.toString("UTF-8");
                }
            }
            return new Response(code, body);
        } finally {
            c.disconnect();
        }
    }
}

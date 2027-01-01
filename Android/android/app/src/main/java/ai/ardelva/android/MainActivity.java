package ai.ardelva.android;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import java.util.Collections;

/**
 * Ardelva Android 版：Capacitor 壳，直接加载用户设置的服务器（云端版或私有化地址）上的网页版。
 *
 * - 没设置服务器（或从「更换服务器」进来）时打开内置的连接页（`shell/index.html`）；
 *   设置后启动时把服务器地址作为 Capacitor 的 server.url，网页版本永远和服务器一致，换地址不改代码。
 * - 只有服务器那个源的页面注入 `window.ardelvaShell` 和 Capacitor 桥（见 {@link ShellPlugin}），
 *   站外链接由 Capacitor 交给系统浏览器打开。
 * - 返回键先询问网页关闭最顶层弹窗/菜单/抽屉或收起通话全屏，无浮层时再在网页里后退，退到头时把 App 放到后台。
 * - 实时监听系统软键盘 IME Insets 并通过 `ardelva-ime` 同步给网页，避免 Edge-to-Edge 下遮挡输入框或底栏悬浮。
 * - `ardelva://auth`（登录回调）交给 {@link ShellPlugin}；`ardelva://reload`、`ardelva://change-server`
 *   来自连不上服务器时的提示页（`shell/offline.html`）和桌面快捷方式。
 */
public class MainActivity extends BridgeActivity {

    static final String PREFS = "ardelva";
    static final String KEY_SERVER = "server";
    private static final String KEY_ASKED_NOTIFICATIONS = "askedNotifications";
    /** 打开连接页（更换服务器） */
    static final String EXTRA_CHANGE_SERVER = "ai.ardelva.android.CHANGE_SERVER";
    /** 点通知时要打开的站内路径 */
    static final String EXTRA_OPEN_PATH = "ai.ardelva.android.OPEN_PATH";

    /** 这次加载的服务器源；null 表示显示连接页 */
    private String server;
    /** 仅注入顶层受信源页面的桥接凭证，防止 iframe 子帧借桥调用壳命令 */
    private String bridgeToken;
    /** 上一次派发给网页的软键盘高度（dp），避免重复 eval */
    private int lastImeDp = -1;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    static String savedServer(Context c) {
        return prefs(c).getString(KEY_SERVER, null);
    }

    String server() {
        return server;
    }

    String bridgeToken() {
        return bridgeToken;
    }

    /** 同步应用内深浅色主题到系统状态栏与导航栏图标明暗 */
    void applySystemBarsTheme(boolean dark) {
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!dark);
            controller.setAppearanceLightNavigationBars(!dark);
        }
    }

    /** 重新启动界面：change 为 true 时显示连接页，否则打开保存的服务器 */
    static void restart(Context c, boolean change) {
        Intent i = Intent.makeRestartActivityTask(new ComponentName(c, MainActivity.class));
        if (change) i.putExtra(EXTRA_CHANGE_SERVER, true);
        c.startActivity(i);
    }

    static String versionName(Context c) {
        try {
            String v = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
            return v == null ? "" : v;
        } catch (PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShellPlugin.class);
        Intent intent = getIntent();
        boolean browsable = intent != null && intent.hasCategory(Intent.CATEGORY_BROWSABLE);
        boolean change = intent != null && !browsable && intent.getBooleanExtra(EXTRA_CHANGE_SERVER, false);
        server = change ? null : savedServer(this);
        // 若冷启动来自系统通知，提前取出目标路径并在首次文档执行前 replaceState，避免先加载首页再 loadUrl 双加载
        String coldStartPath = (server != null && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
            ? ShellPlugin.consumeIntentOpenPath(intent)
            : null;
        CapConfig.Builder b = new CapConfig.Builder(this)
            .setAppendedUserAgentString("Ardelva-Android/" + versionName(this))
            // 服务器连不上或返回错误时显示提示页（重试、更换服务器）
            .setErrorPath("offline.html");
        if (server != null) {
            b.setServerUrl(server);
        }
        config = b.create();
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (bridge == null) return;

        WebView webView = bridge.getWebView();
        android.webkit.WebSettings settings = webView.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        // 团队 Huddle 音视频通话需要自动播放远端音轨，无需额外手势
        settings.setMediaPlaybackRequiresUserGesture(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }

        // 严格限定只有当前配置的同源服务器可申请 WebRTC 麦克风/摄像头权限，移动端禁止屏幕采集（D13）
        webView.setWebChromeClient(
            new com.getcapacitor.BridgeWebChromeClient(bridge) {
                @Override
                public void onPermissionRequest(android.webkit.PermissionRequest request) {
                    if (request == null) return;
                    String reqOrigin = request.getOrigin() == null ? null : Shell.originOf(request.getOrigin().toString());
                    if (server == null || !server.equals(reqOrigin)) {
                        request.deny();
                        return;
                    }
                    String[] allowed = Shell.filterHuddleResources(request.getResources());
                    if (allowed.length == 0 || allowed.length != request.getResources().length) {
                        request.deny();
                        return;
                    }
                    super.onPermissionRequest(request);
                }
            }
        );

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            bridgeToken = Shell.randomVerifier();
            // 任何 iframe 子帧在脚本执行前立刻冻结并屏蔽 Capacitor 原生桥，杜绝跨源或沙盒子帧越权调用
            WebViewCompat.addDocumentStartJavaScript(
                webView,
                "if(window!==window.top){try{Object.defineProperty(window,'androidBridge',{value:null,configurable:false,writable:false});}catch(_){}}",
                Collections.singleton("*")
            );
            String allowedOrigin = server != null ? server : "https://localhost";
            String shellProp = server != null
                ? "if(!window.ardelvaShell)Object.defineProperty(window,'ardelvaShell',{value:Object.freeze({platform:'android',version:" +
                  Shell.js(versionName(this)) +
                  "})});"
                : "";
            String initRoute = (server != null && coldStartPath != null)
                ? "if(!window.__ardelvaInitPathApplied&&location.pathname==='/'&&!location.search){window.__ardelvaInitPathApplied=1;try{history.replaceState(null,''," +
                  Shell.js(coldStartPath) +
                  ");}catch(_){}}"
                : "";
            String script =
                "if(window===window.top){" +
                shellProp +
                initRoute +
                "const b=window.androidBridge;" +
                "if(b&&typeof b.postMessage==='function'){" +
                "const raw=b.postMessage.bind(b),tok=" +
                Shell.js(bridgeToken) +
                ";" +
                "try{Object.defineProperty(window,'androidBridge',{configurable:false,writable:false,value:Object.freeze({postMessage:function(m){" +
                "try{const d=JSON.parse(m);if(d&&d.pluginId==='ArdelvaShell'){d.options=Object.assign({},d.options,{__shellToken:tok});return raw(JSON.stringify(d));}}catch(_){}" +
                "return raw(m);}})});}catch(_){}" +
                "}}";
            WebViewCompat.addDocumentStartJavaScript(webView, script, Collections.singleton(allowedOrigin));
        }

        // 实时监听软键盘（IME）高度并通知网页（不消费 insets，保留 Capacitor SystemBars 注入 --safe-area-inset-*）
        ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (v, insets) -> {
            if (server != null) {
                int imePx = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
                float density = getResources().getDisplayMetrics().density;
                int imeDp = density > 0 ? Math.round(imePx / density) : 0;
                if (imeDp != lastImeDp) {
                    lastImeDp = imeDp;
                    if (server.equals(Shell.originOf(webView.getUrl()))) {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('ardelva-ime',{detail:{height:" + imeDp + "}}))",
                            null
                        );
                    }
                }
            }
            return insets;
        });

        // 直链下载（Content-Disposition: attachment）交给系统 DownloadManager，仅同源携带 Cookie
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            String origin = Shell.originOf(url);
            if (origin == null) return;
            try {
                String filename = Shell.sanitizeFilename(URLUtil.guessFileName(url, contentDisposition, mimetype), "download");
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                req.setMimeType(Shell.safeMimeType(mimetype));
                if (server != null && server.equals(origin)) {
                    String cookie = CookieManager.getInstance().getCookie(url);
                    if (cookie != null && !cookie.isEmpty()) req.addRequestHeader("Cookie", cookie);
                }
                if (userAgent != null && !userAgent.isEmpty()) req.addRequestHeader("User-Agent", userAgent);
                req.setTitle(filename);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Ardelva/" + filename);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, getString(R.string.downloading_file, filename), Toast.LENGTH_SHORT).show();
                }
            } catch (Exception e) {
                String msg = e.getMessage() == null ? e.toString() : e.getMessage();
                Toast.makeText(this, getString(R.string.download_failed, msg), Toast.LENGTH_SHORT).show();
            }
        });

        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (server == null) {
                        // 从「更换服务器」进来时按返回直接回到原服务器，不再卡在连接页
                        if (savedServer(MainActivity.this) != null) {
                            restart(MainActivity.this, false);
                        } else {
                            moveTaskToBack(true);
                        }
                        return;
                    }
                    if (!server.equals(Shell.originOf(webView.getUrl()))) {
                        if (webView.canGoBack()) webView.goBack();
                        else moveTaskToBack(true);
                        return;
                    }
                    webView.evaluateJavascript(
                        "(function(){return !!(window.__ardelvaHandleBack&&window.__ardelvaHandleBack())})()",
                        (result) -> {
                            if ("true".equals(result)) return;
                            if (webView.canGoBack()) webView.goBack();
                            else moveTaskToBack(true);
                        }
                    );
                }
            }
        );
    }

    @Override
    public void onResume() {
        super.onResume();
        if (server != null && bridge != null && bridge.getWebView() != null) {
            WebView wv = bridge.getWebView();
            if (server.equals(Shell.originOf(wv.getUrl()))) {
                wv.evaluateJavascript("window.dispatchEvent(new CustomEvent('ardelva-app-active'))", null);
            }
        }
    }

    @Override
    public void onDestroy() {
        if (isFinishing()) {
            RecordingService.stop(this);
            HuddleCallService.stop(this);
            ImKeepAliveService.stop(this);
        }
        super.onDestroy();
    }

    /** Android 13 起发通知要用户同意；登录成功后由网页调用 shell_request_notifications 触发一次 */
    void askNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        SharedPreferences p = prefs(this);
        if (p.getBoolean(KEY_ASKED_NOTIFICATIONS, false)) return;
        p.edit().putBoolean(KEY_ASKED_NOTIFICATIONS, true).apply();
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 1);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        // P1-14：首次 WebRTC 授出 RECORD_AUDIO 权限后，补启此前因未授权跳过的通话前台服务
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            HuddleCallService.retryPendingStart(this);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        // 启动时 BridgeActivity 也会用启动它的 Intent 调这里，那时已经按它打开了，不再重启
        boolean launch = intent == getIntent();
        boolean browsable = intent != null && intent.hasCategory(Intent.CATEGORY_BROWSABLE);
        Uri data = intent == null ? null : intent.getData();
        boolean ardelva = data != null && !browsable && "ardelva".equals(data.getScheme());
        if (!launch && intent != null && !browsable) {
            if (intent.getBooleanExtra(EXTRA_CHANGE_SERVER, false) || (ardelva && "change-server".equals(data.getHost()))) {
                restart(this, true);
                return;
            }
            if (ardelva && "reload".equals(data.getHost())) {
                restart(this, false);
                return;
            }
        } else if (launch && ardelva && "change-server".equals(data.getHost()) && server != null) {
            restart(this, true);
            return;
        }
        super.onNewIntent(intent);
    }
}

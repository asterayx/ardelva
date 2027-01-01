//! Ardelva Windows 版：一个 Tauri 2 壳，直接加载用户设置的服务器（云端版或私有化地址）上的网页版。
//!
//! - 第一次打开显示内置的连接页（`shell/index.html`），填服务器地址；之后直接打开服务器网页，
//!   网页版本永远和服务器一致，私有化客户换地址不改代码。
//! - 服务器不可达时自动切到内置离线页（`shell/offline.html`），支持重试与更换服务器。
//! - 登录：内置网页里不能做 Google 等第三方登录，所以和 iOS 一样用系统浏览器走
//!   `/auth/login?client=windows` + PKCE，服务器跳回 `ardelva://auth?code=…`，壳用 verifier 兑换设备令牌，
//!   在同源网页中立即换成 HttpOnly 会话；失败时通过 `ardelva-shell-auth-error` 交给网页展示。
//! - 服务器网页只能调用 capability 授权的壳命令；连接页只能调用读写服务器地址的命令
//!   （见 build.rs、capabilities/）。
//! - 系统通知（任务完成、需要确认、来电）点了回到对应对话；设备工具（剪贴板、本地通知、打开链接）见 `device` 模块。
//! - `/print/` 与 `blob:` 预览可在副窗口打开（不打断主窗口通话或录音），站外链接交给系统浏览器。
//! - 默认关窗口时缩到托盘（首次弹出提示，托盘菜单可切换为直接退出），通话或录音时退出/换服前弹二次确认。
//! - 关掉 WebView2 的浏览器快捷键（Ctrl+P 打印、Ctrl+L 等），让网页的 Ctrl 快捷键生效；Ctrl +/- 缩放保留。
//! - 记住窗口大小和位置，并按当前显示器工作区尺寸自动收敛（避免 1080p@150% DPI 底部裁切）。

mod audio;
mod device;

use std::{fs, path::PathBuf, sync::Mutex, time::Duration};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    utils::config::BackgroundThrottlingPolicy,
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, LogicalSize, Manager, Size, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;

const MAIN: &str = "main";
/// 开机启动时带这个参数：只在托盘里，不弹窗口
const BACKGROUND_ARG: &str = "--background";

fn is_chinese_lang_id(id: u16) -> bool {
    (id & 0x03ff) == 0x04
}

#[cfg(windows)]
pub(crate) fn is_zh() -> bool {
    extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    is_chinese_lang_id(unsafe { GetUserDefaultUILanguage() })
}

#[cfg(not(windows))]
pub(crate) fn is_zh() -> bool {
    match std::env::var("LC_ALL").or_else(|_| std::env::var("LANG")) {
        Ok(v) if !v.trim().is_empty() => v.to_ascii_lowercase().starts_with("zh"),
        _ => true,
    }
}

pub(crate) fn loc(zh: &'static str, en: &'static str) -> &'static str {
    if is_zh() { zh } else { en }
}

/// 每个页面加载前注入：网页据此知道自己在壳里（`server/web/lib/shell.ts`），仅注入顶层窗口
fn init_script(version: &str) -> String {
    format!(
        "if(window===window.top&&!window.ardelvaShell)Object.defineProperty(window,'ardelvaShell',{{value:Object.freeze({{platform:'windows',version:{},systemAudio:true}})}});",
        serde_json::to_string(version).unwrap_or_else(|_| "\"\"".into())
    )
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Config {
    /// 服务器的源（`https://host[:port]`），没设置时打开连接页
    server: Option<String>,
    /// 首次关窗口缩到托盘的系统提示是否已经弹过
    #[serde(default)]
    tray_hint_shown: bool,
    /// 关闭窗口时是否缩到托盘（None 视为 true）
    #[serde(default)]
    close_to_tray: Option<bool>,
}

impl Config {
    fn minimize_to_tray(&self) -> bool {
        self.close_to_tray.unwrap_or(true)
    }
}

/// 发起登录时记下的 PKCE verifier，等 `ardelva://auth` 回调时兑换
struct PendingLogin {
    verifier: String,
    server: String,
    return_to: String,
}

#[derive(Default)]
struct Shell {
    config: Mutex<Config>,
    pending: Mutex<Option<PendingLogin>>,
    /// 当前是否处于通话或会议录音等关键任务中（由服务器网页通过 `shell_busy` 上报）
    busy_reason: Mutex<Option<String>>,
    /// 会议录音正在进行的 WASAPI Loopback 系统音频采集线程
    system_audio: Mutex<Option<audio::LoopbackCapture>>,
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("config.json"))
}

fn load_config(app: &AppHandle) -> Config {
    config_path(app)
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, config: &Config) -> Result<(), String> {
    let path = config_path(app).ok_or_else(|| loc("找不到配置目录", "Config directory unavailable").to_string())?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&path, serde_json::to_vec_pretty(config).unwrap()).map_err(|e| e.to_string())
}

pub(crate) fn server(app: &AppHandle) -> Option<String> {
    app.state::<Shell>().config.lock().unwrap().server.clone()
}

fn stop_system_audio(app: &AppHandle) {
    let cap = app.state::<Shell>().system_audio.lock().unwrap().take();
    if let Some(mut c) = cap {
        c.stop();
    }
}

fn clear_busy(app: &AppHandle) {
    *app.state::<Shell>().busy_reason.lock().unwrap() = None;
    stop_system_audio(app);
}

fn is_busy(app: &AppHandle) -> bool {
    app.state::<Shell>().busy_reason.lock().unwrap().is_some()
}

/// 用户填的地址规范成源：补 https://，只保留协议、主机和端口（网页版的接口都是 /api、/auth 开头的绝对路径）
fn normalize_server(input: &str) -> Result<String, String> {
    let s = input.trim();
    let s = if s.contains("://") { s.to_string() } else { format!("https://{s}") };
    let url = Url::parse(&s).map_err(|_| loc("地址格式不对", "Invalid server address").to_string())?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err(loc("只支持 http 和 https 地址", "Only http and https URLs are supported").into());
    }
    if url.host_str().is_none() {
        return Err(loc("地址里缺少主机名", "Server address is missing a hostname").into());
    }
    Ok(url.origin().ascii_serialization())
}

pub(crate) fn same_origin(url: &Url, origin: &str) -> bool {
    url.origin().ascii_serialization() == origin
}

/// 壳内置页面（连接页 / 离线页）的地址：Windows 上是 http://tauri.localhost，其他平台是 tauri://localhost
fn local_url(path: &str) -> Url {
    let base = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(base).unwrap().join(path).unwrap()
}

fn is_local(url: &Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost")) | ("https", Some("tauri.localhost"))
    )
}

/// 允许服务器网页调用壳的命令。同一个标识重复添加时 Tauri 会报错，所以每个源用自己的标识
fn allow_server(app: &AppHandle, origin: &str) {
    let id = format!("server-{}", origin.replace(|c: char| !c.is_ascii_alphanumeric(), "-"));
    let cap = CapabilityBuilder::new(id)
        .remote(format!("{origin}/*"))
        .window(MAIN)
        .permission("allow-shell-login")
        .permission("allow-shell-notify")
        .permission("allow-shell-call-alert")
        .permission("allow-shell-call-dismiss")
        .permission("allow-shell-change-server")
        .permission("allow-shell-busy")
        .permission("allow-shell-quit")
        .permission("allow-shell-device-tool")
        .permission("allow-shell-system-audio");
    // 已经添加过（例如切换回之前的服务器）时忽略
    let _ = app.add_capability(cap);
}

fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

pub(crate) fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

pub(crate) fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub(crate) fn clear_attention(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.request_user_attention(None);
    }
}

/// 按当前显示器工作区尺寸收敛初始窗口大小（解决 1080p@150% DPI 下 1280×820 底部被任务栏裁切的问题）
fn clamp_window_to_monitor(w: &WebviewWindow) {
    let monitor = w.current_monitor().ok().flatten().or_else(|| w.primary_monitor().ok().flatten());
    let Some(m) = monitor else { return };
    let sf = m.scale_factor().max(1.0);
    let wa = m.work_area();
    let max_w = ((wa.size.width as f64) / sf - 24.0).max(720.0);
    let max_h = ((wa.size.height as f64) / sf - 32.0).max(520.0);
    if let Ok(phys) = w.inner_size() {
        let cur_w = (phys.width as f64) / sf;
        let cur_h = (phys.height as f64) / sf;
        if cur_w > max_w || cur_h > max_h {
            let _ = w.set_size(Size::Logical(LogicalSize::new(cur_w.min(max_w), cur_h.min(max_h))));
        }
    }
}

/// 启动加载配置服务器时并发探测连通性：若服务器不可达或返回 5xx，自动切到内置 `offline.html`，避免露出 WebView2 原生报错页
fn probe_server_or_offline(app: AppHandle, origin: String) {
    tauri::async_runtime::spawn(async move {
        let reachable = http_with_timeout(Duration::from_secs(6))
            .get(format!("{origin}/api/health"))
            .send()
            .await
            .is_ok_and(|res| !res.status().is_server_error());
        if reachable {
            return;
        }
        if server(&app).as_deref() != Some(origin.as_str()) {
            return;
        }
        if let Some(w) = main_window(&app) {
            let already_local = w.url().ok().is_some_and(|u| is_local(&u));
            if !already_local {
                clear_busy(&app);
                let _ = w.navigate(local_url("offline.html"));
            }
        }
    });
}

fn create_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let url = match server(app).and_then(|s| Url::parse(&s).ok()) {
        Some(parsed) => WebviewUrl::External(parsed),
        None => WebviewUrl::App("index.html".into()),
    };
    let nav = app.clone();
    let popup = app.clone();
    let load_app = app.clone();
    let w = WebviewWindowBuilder::new(app, MAIN, url)
        .title("Ardelva")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 520.0)
        .prevent_overflow()
        .visible(!std::env::args().any(|a| a == BACKGROUND_ARG))
        // 网页的 Ctrl+P（命令面板）、Ctrl+O、Ctrl+L、Ctrl+J 等不被浏览器快捷键抢走；缩放快捷键保留
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(true)
        // 允许团队 Huddle 音视频通话自动播放远端音轨（Windows WebView2 仍由系统弹窗确认麦克风/摄像头/屏幕共享权限）
        .additional_browser_args("--autoplay-policy=no-user-gesture-required")
        .initialization_script(init_script(&app.package_info().version.to_string()))
        // 缩到托盘时网页照常运行：WebSocket 保持连接，任务完成能弹通知、设备工具能执行
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        // 只在窗口里打开服务器和内置页，其他地址（含顶层 data: 页面）交给系统浏览器或拦截
        .on_navigation(move |url| {
            if is_local(url) {
                clear_busy(&nav);
                return true;
            }
            if matches!(url.scheme(), "about" | "blob") {
                return true;
            }
            if server(&nav).is_some_and(|s| same_origin(url, &s)) {
                return true;
            }
            open_external(&nav, url);
            false
        })
        // WebView2 导航失败落到 chrome-error:// 时立即切至内置离线兜底页；刷新或整页导航时停掉残留的系统音频采集
        .on_page_load(move |window, payload| {
            if payload.event() == PageLoadEvent::Started {
                stop_system_audio(&load_app);
            } else if payload.event() == PageLoadEvent::Finished && payload.url().scheme() == "chrome-error" {
                clear_busy(&load_app);
                let _ = window.navigate(local_url("offline.html"));
            }
        })
        // target=_blank / window.open：
        // - 同源 `/print/` 打印页与可预览 `blob:` 放行开副窗口（不打断主窗口通话与录音，且副窗口没有壳命令 capability）
        // - 其他同源站内页面留在主窗口打开；外部地址交给系统浏览器
        .on_new_window(move |url, _| {
            if server(&popup).is_some_and(|s| same_origin(&url, &s)) {
                if url.path().starts_with("/print/") {
                    return NewWindowResponse::Allow;
                }
                if let Some(w) = popup.get_webview_window(MAIN) {
                    let _ = w.navigate(url);
                }
            } else if url.scheme() == "blob" {
                return NewWindowResponse::Allow;
            } else if !matches!(url.scheme(), "about" | "data") {
                open_external(&popup, &url);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    clamp_window_to_monitor(&w);
    Ok(w)
}

/// 站内路径（以 `/` 开头、不是 `//` 或 `/\`，且不含控制字符），防止 WHATWG URL 将 `/\evil.com` 解析为外部域名跳转
fn site_path(path: Option<&str>) -> Option<&str> {
    path.filter(|p| {
        p.starts_with('/')
            && !p.starts_with("//")
            && !p.starts_with("/\\")
            && !p.bytes().any(|b| b < 0x20 || b == 0x7f)
    })
}

fn ensure_server_caller(app: &AppHandle, webview: &tauri::Webview) -> Result<String, String> {
    let configured = server(app).ok_or_else(|| loc("还没有设置服务器地址", "Server address is not configured").to_string())?;
    let current = webview.url().map_err(|e| e.to_string())?;
    if !same_origin(&current, &configured) {
        return Err(loc("这个页面不能调用壳的命令", "This page cannot invoke shell commands").into());
    }
    Ok(configured)
}

fn ensure_local_caller(webview: &tauri::Webview) -> Result<(), String> {
    let current = webview.url().map_err(|e| e.to_string())?;
    if !is_local(&current) {
        return Err(loc("这个页面不能调用壳的命令", "This page cannot invoke shell commands").into());
    }
    Ok(())
}

fn random_verifier() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Windows".into())
}

fn http_with_timeout(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(concat!("Ardelva-Windows/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("HTTP 客户端初始化失败")
}

fn http() -> reqwest::Client {
    http_with_timeout(Duration::from_secs(15))
}

/// 触发托盘的退出或更换服务器：若当前有进行中的通话/录音且主窗口在服务器页面上，先交由网页弹确认框
fn request_guarded_action(app: &AppHandle, action: &str) -> bool {
    if !is_busy(app) {
        return false;
    }
    let (Some(w), Some(origin)) = (main_window(app), server(app)) else { return false };
    let on_server = w.url().ok().is_some_and(|u| same_origin(&u, &origin));
    if !on_server {
        clear_busy(app);
        return false;
    }
    show_main(app);
    let _ = w.eval(format!(
        "window.dispatchEvent(new CustomEvent('ardelva-shell-action',{{detail:{}}}))",
        serde_json::to_string(action).unwrap()
    ));
    true
}

// MARK: 命令

/// 服务器网页的「登录 / 注册」：用系统浏览器打开登录页（PKCE），结果从 ardelva://auth 回来
#[tauri::command]
fn shell_login(app: AppHandle, webview: tauri::Webview, return_to: Option<String>) -> Result<(), String> {
    let server = ensure_server_caller(&app, &webview)?;
    let verifier = random_verifier();
    let mut url = Url::parse(&format!("{server}/auth/login")).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("client", "windows")
        .append_pair("challenge", &challenge_for(&verifier))
        .append_pair("device", &device_name());
    // 只接受站内路径，和服务器的 return 参数规则一致
    let return_to = site_path(return_to.as_deref()).unwrap_or("/").to_string();
    *app.state::<Shell>().pending.lock().unwrap() = Some(PendingLogin { verifier, server, return_to });
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn shell_get_server(app: AppHandle, webview: tauri::Webview) -> Result<Option<String>, String> {
    ensure_local_caller(&webview)?;
    Ok(server(&app))
}

/// 连接页 / 离线页：检查地址上确实是 Ardelva 服务器（/api/health），保存后打开它
#[tauri::command]
async fn shell_set_server(app: AppHandle, webview: tauri::Webview, url: String) -> Result<String, String> {
    ensure_local_caller(&webview)?;
    let origin = normalize_server(&url)?;
    let res = http()
        .get(format!("{origin}/api/health"))
        .send()
        .await
        .map_err(|e| format!("{}{e}", loc("连不上服务器：", "Can't reach server: ")))?;
    let ok = res.status().is_success()
        && res.json::<serde_json::Value>().await.ok().and_then(|v| v.get("ok").and_then(|b| b.as_bool())) == Some(true);
    if !ok {
        return Err(loc("这个地址不是 Ardelva 服务器", "This URL is not an Ardelva server").into());
    }
    {
        let state = app.state::<Shell>();
        let mut config = state.config.lock().unwrap();
        config.server = Some(origin.clone());
        save_config(&app, &config)?;
    }
    allow_server(&app, &origin);
    if let Some(w) = main_window(&app) {
        w.navigate(Url::parse(&origin).unwrap()).map_err(|e| e.to_string())?;
    }
    Ok(origin)
}

#[cfg_attr(not(windows), allow(dead_code))]
/// 让服务器网页打开某个站内页面（点通知时），网页那一侧见 server/web/lib/shell.ts 的 onShellOpen
pub(crate) fn open_in_page(app: &AppHandle, path: &str) {
    show_main(app);
    let (Some(w), Some(server)) = (main_window(app), server(app)) else { return };
    let Some(path) = site_path(Some(path)) else {
        return;
    };
    match w.url() {
        Ok(current) if same_origin(&current, &server) => {
            let _ = w.eval(format!(
                "window.dispatchEvent(new CustomEvent('ardelva-shell-open',{{detail:{}}}))",
                serde_json::to_string(path).unwrap()
            ));
        }
        // 窗口里不是服务器网页（比如在连接页/离线页）：直接打开那个地址
        _ => {
            if let Ok(url) = Url::parse(&server).and_then(|u| u.join(path)) {
                if same_origin(&url, &server) {
                    let _ = w.navigate(url);
                }
            }
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
/// 来电 Toast 点「拒绝」时通知网页同步拒接
pub(crate) fn decline_call_in_page(app: &AppHandle, meeting_id: &str) {
    let (Some(w), Some(server)) = (main_window(app), server(app)) else { return };
    if w.url().ok().is_some_and(|current| same_origin(&current, &server)) {
        let _ = w.eval(format!(
            "window.dispatchEvent(new CustomEvent('ardelva-shell-call-decline',{{detail:{}}}))",
            serde_json::to_string(meeting_id).unwrap()
        ));
    }
}

/// 网页在窗口不在前台时请求的系统通知（任务完成、需要确认），点了打开 path
#[tauri::command]
fn shell_notify(app: AppHandle, webview: tauri::Webview, title: String, body: String, path: Option<String>) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    let safe_path = site_path(path.as_deref()).map(str::to_string);
    device::notify(&app, &title, &body, safe_path)
}

/// 团队 Huddle 来电高优先级提醒：任务栏闪烁提醒并弹出长驻来电 Toast，点了直达对应会话
#[tauri::command]
fn shell_call_alert(
    app: AppHandle,
    webview: tauri::Webview,
    title: String,
    body: String,
    path: Option<String>,
    meeting_id: Option<String>,
) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    let safe_path = site_path(path.as_deref()).map(str::to_string);
    if let Some(w) = main_window(&app) {
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
    device::notify_call(&app, &title, &body, safe_path, meeting_id.filter(|s| !s.trim().is_empty()))
}

/// 来电被接听、拒绝或挂断后停止任务栏闪烁
#[tauri::command]
fn shell_call_dismiss(
    app: AppHandle,
    webview: tauri::Webview,
    meeting_id: Option<String>,
) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    let _ = meeting_id;
    clear_attention(&app);
    Ok(())
}

/// 从应用内「设置」进入壳内置的「更换服务器」页
#[tauri::command]
fn shell_change_server(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    clear_busy(&app);
    show_main(&app);
    if let Some(w) = main_window(&app) {
        w.navigate(local_url("index.html?change=1")).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 网页同步当前是否处于通话/录音状态，用于托盘「退出」与「更换服务器」二次确认保护
#[tauri::command]
fn shell_busy(app: AppHandle, webview: tauri::Webview, busy: bool, reason: Option<String>) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    *app.state::<Shell>().busy_reason.lock().unwrap() = if busy {
        Some(reason.unwrap_or_default())
    } else {
        None
    };
    Ok(())
}

/// 用户在通话/录音确认框里点击确认退出后结束进程
#[tauri::command]
fn shell_quit(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    clear_busy(&app);
    app.exit(0);
    Ok(())
}

/// 服务器交给这台设备的工具调用，返回给模型的结果文字
#[tauri::command]
async fn shell_device_tool(app: AppHandle, webview: tauri::Webview, name: String, arguments: String) -> Result<String, String> {
    let _ = ensure_server_caller(&app, &webview)?;
    device::run(&app, &name, &arguments).await
}

/// 会议录音启停 Windows 原生 WASAPI Loopback 系统音频直采（16 kHz 单声道 PCM 通过 `ardelva-shell-audio` 推送）
#[tauri::command]
fn shell_system_audio(app: AppHandle, webview: tauri::Webview, active: bool) -> Result<(), String> {
    let _ = ensure_server_caller(&app, &webview)?;
    stop_system_audio(&app);
    if active {
        let capture = audio::LoopbackCapture::start(app.clone())?;
        *app.state::<Shell>().system_audio.lock().unwrap() = Some(capture);
    }
    Ok(())
}

// MARK: 登录回调

#[derive(Deserialize)]
struct RedeemResponse {
    token: Option<String>,
    error: Option<String>,
}

fn dispatch_auth_error(w: &WebviewWindow, message: &str) {
    let _ = w.eval(format!(
        "window.dispatchEvent(new CustomEvent('ardelva-shell-auth-error',{{detail:{}}}))",
        serde_json::to_string(message).unwrap()
    ));
}

async fn redeem(app: AppHandle, code: String) -> Result<(), String> {
    let pending = app
        .state::<Shell>()
        .pending
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| loc("没有进行中的登录，请在 App 里重新点登录", "No pending sign-in found. Please click Sign in again in the app.").to_string())?;
    let res = http()
        .post(format!("{}/auth/redeem", pending.server))
        .json(&serde_json::json!({ "code": code, "verifier": pending.verifier, "name": device_name(), "platform": "windows" }))
        .send()
        .await
        .map_err(|e| format!("{}{e}", loc("兑换登录失败：", "Sign-in failed: ")))?;
    let body: RedeemResponse = res
        .json()
        .await
        .map_err(|e| format!("{}{e}", loc("兑换登录失败：", "Sign-in failed: ")))?;
    let token = body
        .token
        .ok_or_else(|| body.error.unwrap_or_else(|| loc("兑换登录失败", "Sign-in failed").into()))?;
    let w = main_window(&app).ok_or_else(|| loc("主窗口不在", "Main window unavailable").to_string())?;
    // 只往服务器那个源的页面里写令牌
    let current = w.url().map_err(|e| e.to_string())?;
    if !same_origin(&current, &pending.server) {
        return Err(loc("窗口里打开的不是服务器网页", "Active window is not on the configured server").into());
    }
    let fail_msg = loc("登录失败，请重试", "Sign-in failed. Please try again.");
    let js = format!(
        r#"if(location.origin==={})fetch('/api/me',{{headers:{{authorization:'Bearer '+{},'x-ardelva-browser':'1'}},redirect:'error',cache:'no-store'}}).then(r=>{{if(!r.ok)throw Error();localStorage.removeItem('ardelva.token');localStorage.removeItem('ardelva.signedOut');location.replace({})}}).catch(()=>window.dispatchEvent(new CustomEvent('ardelva-shell-auth-error',{{detail:{}}})))"#,
        serde_json::to_string(&current.origin().ascii_serialization()).unwrap(),
        serde_json::to_string(&token).unwrap(),
        serde_json::to_string(&pending.return_to).unwrap(),
        serde_json::to_string(fail_msg).unwrap()
    );
    w.eval(&js).map_err(|e| e.to_string())
}

fn handle_deep_link(app: &AppHandle, url: &Url) {
    if url.scheme() != "ardelva" || url.host_str() != Some("auth") {
        return;
    }
    show_main(app);
    let Some(code) = url.query_pairs().find(|(k, _)| k == "code").map(|(_, v)| v.into_owned()) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = redeem(app.clone(), code).await {
            if let Some(w) = main_window(&app) {
                dispatch_auth_error(&w, &e);
            }
        }
    });
}

// MARK: 托盘

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", loc("打开 Ardelva", "Open Ardelva"), true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload", loc("重新载入", "Reload"), true, None::<&str>)?;
    let server_item = MenuItem::with_id(app, "server", loc("更换服务器…", "Change server…"), true, None::<&str>)?;
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(app, "autostart", loc("开机启动", "Launch at startup"), true, autostart_on, None::<&str>)?;
    let tray_on = app.state::<Shell>().config.lock().unwrap().minimize_to_tray();
    let close_tray = CheckMenuItem::with_id(
        app,
        "close_to_tray",
        loc("关闭窗口时缩到托盘", "Minimize to tray on close"),
        true,
        tray_on,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", loc("退出", "Quit"), true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &reload, &server_item, &sep1, &autostart, &close_tray, &sep2, &quit])?;
    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("缺少应用图标"))
        .tooltip("Ardelva")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "reload" => {
                show_main(app);
                if let Some(w) = main_window(app) {
                    let _ = w.reload();
                }
            }
            "autostart" => {
                let manager = app.autolaunch();
                let on = manager.is_enabled().unwrap_or(false);
                let _ = if on { manager.disable() } else { manager.enable() };
                let _ = autostart.set_checked(manager.is_enabled().unwrap_or(!on));
            }
            "close_to_tray" => {
                let state = app.state::<Shell>();
                let mut cfg = state.config.lock().unwrap();
                let next = !cfg.minimize_to_tray();
                cfg.close_to_tray = Some(next);
                let _ = save_config(app, &cfg);
                let _ = close_tray.set_checked(next);
            }
            "server" => {
                if !request_guarded_action(app, "change_server") {
                    clear_busy(app);
                    show_main(app);
                    if let Some(w) = main_window(app) {
                        let _ = w.navigate(local_url("index.html?change=1"));
                    }
                }
            }
            "quit" => {
                if !request_guarded_action(app, "quit") {
                    stop_system_audio(app);
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        // 必须最先注册：第二次启动（包括浏览器打开 ardelva:// 链接）时把参数交给已经在运行的实例
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![BACKGROUND_ARG])))
        // 窗口是否显示不记（开机启动时只在托盘）
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() - tauri_plugin_window_state::StateFlags::VISIBLE)
                .build(),
        )
        // 只用 Rust 接口（设备工具），不给网页授权
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![
            shell_login,
            shell_get_server,
            shell_set_server,
            shell_notify,
            shell_call_alert,
            shell_call_dismiss,
            shell_change_server,
            shell_busy,
            shell_quit,
            shell_device_tool,
            shell_system_audio
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let config = load_config(&handle);
            let configured_server = config.server.clone().filter(|s| Url::parse(s).is_ok());
            if let Some(s) = &configured_server {
                allow_server(&handle, s);
            }
            *app.state::<Shell>().config.lock().unwrap() = config;

            // 安装包会注册 ardelva:// 协议；开发时（tauri dev）在这里注册，失败（例如 Linux 上没有 xdg-mime）不影响启动
            #[cfg(all(debug_assertions, any(windows, target_os = "linux")))]
            if let Err(e) = app.deep_link().register_all() {
                eprintln!("注册 ardelva:// 失败：{e}");
            }
            let links = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_deep_link(&links, &url);
                }
            });

            create_main_window(&handle)?;
            setup_tray(&handle)?;
            if let Some(origin) = configured_server {
                probe_server_or_offline(handle.clone(), origin);
            }
            device::restore_reminders(&handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN {
                    let app = window.app_handle();
                    let minimize = app.state::<Shell>().config.lock().unwrap().minimize_to_tray();
                    if minimize {
                        api.prevent_close();
                        let _ = window.hide();
                        let show_hint = {
                            let state = app.state::<Shell>();
                            let mut cfg = state.config.lock().unwrap();
                            if !cfg.tray_hint_shown {
                                cfg.tray_hint_shown = true;
                                let _ = save_config(app, &cfg);
                                true
                            } else {
                                false
                            }
                        };
                        if show_hint {
                            let _ = device::notify(
                                app,
                                loc("Ardelva 仍在后台运行", "Ardelva is still running in the background"),
                                loc(
                                    "任务通知和团队消息会继续接收，可在右下角托盘图标重新打开或退出。",
                                    "Notifications and team messages stay active. Click the tray icon to reopen or quit.",
                                ),
                                None,
                            );
                        }
                    } else if request_guarded_action(app, "quit") {
                        api.prevent_close();
                    } else {
                        stop_system_audio(app);
                        app.exit(0);
                    }
                }
            } else if let WindowEvent::Destroyed = event {
                if window.label() == MAIN {
                    stop_system_audio(window.app_handle());
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("Ardelva 启动失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_server_addresses() {
        assert_eq!(normalize_server("agent.ardelva.ai").unwrap(), "https://agent.ardelva.ai");
        assert_eq!(normalize_server(" https://agent.ardelva.ai/chat?x=1 ").unwrap(), "https://agent.ardelva.ai");
        assert_eq!(normalize_server("http://10.0.0.5:8787/").unwrap(), "http://10.0.0.5:8787");
        assert!(normalize_server("ftp://x").is_err());
        assert!(normalize_server("").is_err());
    }

    #[test]
    fn pkce_challenge_matches_server_format() {
        // 服务器用 base64url(SHA-256(verifier))，43 位
        let v = random_verifier();
        assert_eq!(v.len(), 43);
        let c = challenge_for(&v);
        assert_eq!(c.len(), 43);
        assert!(c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'));
        // 和服务器 sha256()（server/src/oidc.ts）对同一个字符串的结果一致
        assert_eq!(challenge_for("dBjftJeZ4CVP-mJ92K9qXbIfCgVCZFvD84d4ZdB8Ru0"), "lOiDq94PMVGkEQVSDfdNvfzUNyHwjkWxgnz5WXCXDCU");
    }

    #[test]
    fn local_urls_are_local() {
        assert!(is_local(&local_url("index.html")));
        assert!(is_local(&local_url("offline.html")));
        assert!(!is_local(&Url::parse("https://agent.ardelva.ai/").unwrap()));
    }

    #[test]
    fn filters_site_paths_against_open_redirects() {
        assert_eq!(site_path(Some("/c/123?tab=1")), Some("/c/123?tab=1"));
        assert_eq!(site_path(Some("//evil.example")), None);
        assert_eq!(site_path(Some("/\\evil.example")), None);
        assert_eq!(site_path(Some("/c/1\nSet-Cookie: x")), None);
        assert_eq!(site_path(Some("https://evil.example")), None);
        assert_eq!(site_path(None), None);
    }

    #[test]
    fn detects_chinese_windows_lang_ids() {
        assert!(is_chinese_lang_id(0x0804)); // zh-CN
        assert!(is_chinese_lang_id(0x0404)); // zh-TW
        assert!(is_chinese_lang_id(0x0c04)); // zh-HK
        assert!(!is_chinese_lang_id(0x0409)); // en-US
        assert!(!is_chinese_lang_id(0x0411)); // ja-JP
    }

    #[test]
    fn exposes_system_audio_capability_in_init_script() {
        let s = init_script("0.1.0");
        assert!(s.contains("platform:'windows'"));
        assert!(s.contains("systemAudio:true"));
    }
}

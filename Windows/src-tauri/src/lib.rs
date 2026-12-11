//! Ardelva Windows 版：一个 Tauri 2 壳，直接加载用户设置的服务器（云端版或私有化地址）上的网页版。
//!
//! - 第一次打开显示内置的连接页（`shell/index.html`），填服务器地址；之后直接打开服务器网页，
//!   网页版本永远和服务器一致，私有化客户换地址不改代码。
//! - 登录：内置网页里不能做 Google 等第三方登录，所以和 iOS 一样用系统浏览器走
//!   `/auth/login?client=windows` + PKCE，服务器跳回 `ardelva://auth?code=…`，壳用 verifier 兑换设备令牌，
//!   写进网页的 `localStorage["ardelva.token"]`（`server/web/lib/api.ts` 用它发 Bearer）。
//! - 服务器网页只能调用 `shell_login`、`shell_notify`、`shell_device_tool`；连接页只能调用读写服务器地址的命令
//!   （见 build.rs、capabilities/）。
//! - 系统通知（任务完成、需要确认）点了回到对应对话；设备工具（剪贴板、本地通知、打开链接）见 `device` 模块。
//! - 站外链接和新窗口一律交给系统浏览器打开。
//! - 关窗口时缩到托盘，托盘菜单里可以重新载入、更换服务器、开机启动（启动时只在托盘）、退出。
//! - 关掉 WebView2 的浏览器快捷键（Ctrl+P 打印、Ctrl+L 等），让网页的 Ctrl 快捷键生效；Ctrl +/- 缩放保留。
//! - 记住窗口大小和位置。
//! - 会议录音（麦克风 + 电脑播放的声音两路，分段上传转写），见 `recorder`、`uploader` 模块。

mod device;
mod echo;
mod recorder;
mod uploader;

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
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;

const MAIN: &str = "main";
/// 开机启动时带这个参数：只在托盘里，不弹窗口
const BACKGROUND_ARG: &str = "--background";

/// 每个页面加载前注入：网页据此知道自己在壳里（`server/web/lib/shell.ts`）
fn init_script(version: &str) -> String {
    format!(
        "if(!window.ardelvaShell)Object.defineProperty(window,'ardelvaShell',{{value:Object.freeze({{platform:'windows',version:{}}})}});",
        serde_json::to_string(version).unwrap_or_else(|_| "\"\"".into())
    )
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Config {
    /// 服务器的源（`https://host[:port]`），没设置时打开连接页
    server: Option<String>,
    /// 上传会议录音用的设备令牌（开始录音时网页交来；和网页 localStorage 里的是同一个）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    upload_token: Option<String>,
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
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("config.json"))
}

fn load_config(app: &AppHandle) -> Config {
    config_path(app)
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, config: &Config) -> Result<(), String> {
    let path = config_path(app).ok_or("找不到配置目录")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&path, serde_json::to_vec_pretty(config).unwrap()).map_err(|e| e.to_string())
}

/// 上传录音的服务器和令牌
pub(crate) fn upload_target(app: &AppHandle) -> (Option<String>, Option<String>) {
    let c = app.state::<Shell>().config.lock().unwrap().clone();
    (c.server, c.upload_token)
}

fn server(app: &AppHandle) -> Option<String> {
    app.state::<Shell>().config.lock().unwrap().server.clone()
}

/// 用户填的地址规范成源：补 https://，只保留协议、主机和端口（网页版的接口都是 /api、/auth 开头的绝对路径）
fn normalize_server(input: &str) -> Result<String, String> {
    let s = input.trim();
    let s = if s.contains("://") {
        s.to_string()
    } else {
        format!("https://{s}")
    };
    let url = Url::parse(&s).map_err(|_| "地址格式不对".to_string())?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err("只支持 http 和 https 地址".into());
    }
    if url.host_str().is_none() {
        return Err("地址里缺少主机名".into());
    }
    Ok(url.origin().ascii_serialization())
}

fn same_origin(url: &Url, origin: &str) -> bool {
    url.origin().ascii_serialization() == origin
}

/// 调试运行（`tauri dev`）时连接页由 Tauri CLI 的开发服务器提供（没配 devUrl 时是 http://127.0.0.1:1430），
/// 打包后是内置协议
fn dev_url(app: &AppHandle) -> Option<Url> {
    if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    }
}

/// 壳内置页面（连接页）的地址：Windows 上是 http://tauri.localhost，其他平台是 tauri://localhost，调试时是开发服务器
fn local_url(app: &AppHandle, path: &str) -> Url {
    let base = dev_url(app).unwrap_or_else(|| {
        Url::parse(if cfg!(windows) {
            "http://tauri.localhost/"
        } else {
            "tauri://localhost/"
        })
        .unwrap()
    });
    base.join(path).unwrap()
}

fn is_local(app: &AppHandle, url: &Url) -> bool {
    is_bundled(url) || dev_url(app).is_some_and(|d| d.origin() == url.origin())
}

fn is_bundled(url: &Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost"))
            | ("http", Some("tauri.localhost"))
            | ("https", Some("tauri.localhost"))
    )
}

/// 允许服务器网页调用壳的命令。同一个标识重复添加时 Tauri 会报错，所以每个源用自己的标识
fn allow_server(app: &AppHandle, origin: &str) {
    let id = format!(
        "server-{}",
        origin.replace(|c: char| !c.is_ascii_alphanumeric(), "-")
    );
    let cap = CapabilityBuilder::new(id)
        .remote(format!("{origin}/*"))
        .window(MAIN)
        .permission("allow-shell-login")
        .permission("allow-shell-notify")
        .permission("allow-shell-device-tool")
        .permission("allow-shell-record-start")
        .permission("allow-shell-record-stop")
        .permission("allow-shell-record-status");
    // 已经添加过（例如切换回之前的服务器）时忽略
    let _ = app.add_capability(cap);
}

fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

pub(crate) fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn create_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let url = match server(app) {
        Some(s) => WebviewUrl::External(Url::parse(&s).expect("配置里的服务器地址无效")),
        None => WebviewUrl::App("index.html".into()),
    };
    let nav = app.clone();
    let popup = app.clone();
    WebviewWindowBuilder::new(app, MAIN, url)
        .title("Ardelva")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 520.0)
        .visible(!std::env::args().any(|a| a == BACKGROUND_ARG))
        // 网页的 Ctrl+P（命令面板）、Ctrl+O、Ctrl+L、Ctrl+J 等不被浏览器快捷键抢走；缩放快捷键保留
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(true)
        .initialization_script(init_script(&app.package_info().version.to_string()))
        // 缩到托盘时网页照常运行：WebSocket 保持连接，任务完成能弹通知、设备工具能执行
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        // 只在窗口里打开服务器和连接页，其他地址交给系统浏览器
        .on_navigation(move |url| {
            if is_local(&nav, url) || matches!(url.scheme(), "about" | "data" | "blob") {
                return true;
            }
            if server(&nav).is_some_and(|s| same_origin(url, &s)) {
                return true;
            }
            open_external(&nav, url);
            false
        })
        // target=_blank / window.open：同样用系统浏览器
        .on_new_window(move |url, _| {
            open_external(&popup, &url);
            NewWindowResponse::Deny
        })
        .build()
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

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("Ardelva-Windows/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("HTTP 客户端初始化失败")
}

// MARK: 命令

/// 服务器网页的「登录 / 注册」：用系统浏览器打开登录页（PKCE），结果从 ardelva://auth 回来
#[tauri::command]
fn shell_login(app: AppHandle, return_to: Option<String>) -> Result<(), String> {
    let server = server(&app).ok_or("还没有设置服务器地址")?;
    let verifier = random_verifier();
    let mut url = Url::parse(&format!("{server}/auth/login")).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("client", "windows")
        .append_pair("challenge", &challenge_for(&verifier))
        .append_pair("device", &device_name());
    // 只接受站内路径，和服务器的 return 参数规则一致
    let return_to = return_to
        .filter(|r| r.starts_with('/') && !r.starts_with("//"))
        .unwrap_or_else(|| "/".into());
    *app.state::<Shell>().pending.lock().unwrap() = Some(PendingLogin {
        verifier,
        server,
        return_to,
    });
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn shell_get_server(app: AppHandle) -> Option<String> {
    server(&app)
}

/// 连接页：检查地址上确实是 Ardelva 服务器（/api/health），保存后打开它
#[tauri::command]
async fn shell_set_server(app: AppHandle, url: String) -> Result<String, String> {
    let origin = normalize_server(&url)?;
    let res = http()
        .get(format!("{origin}/api/health"))
        .send()
        .await
        .map_err(|e| format!("连不上服务器：{e}"))?;
    let ok = res.status().is_success()
        && res
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|v| v.get("ok").and_then(|b| b.as_bool()))
            == Some(true);
    if !ok {
        return Err("这个地址不是 Ardelva 服务器".into());
    }
    {
        let state = app.state::<Shell>();
        let mut config = state.config.lock().unwrap();
        config.server = Some(origin.clone());
        save_config(&app, &config)?;
    }
    allow_server(&app, &origin);
    if let Some(w) = main_window(&app) {
        w.navigate(Url::parse(&origin).unwrap())
            .map_err(|e| e.to_string())?;
    }
    Ok(origin)
}

#[cfg_attr(not(windows), allow(dead_code))]
/// 让服务器网页打开某个站内页面（点通知时），网页那一侧见 server/web/lib/shell.ts 的 onShellOpen
pub(crate) fn open_in_page(app: &AppHandle, path: &str) {
    show_main(app);
    let (Some(w), Some(server)) = (main_window(app), server(app)) else {
        return;
    };
    if !path.starts_with('/') || path.starts_with("//") {
        return;
    }
    match w.url() {
        Ok(current) if same_origin(&current, &server) => {
            let _ = w.eval(format!(
                "window.dispatchEvent(new CustomEvent('ardelva-shell-open',{{detail:{}}}))",
                serde_json::to_string(path).unwrap()
            ));
        }
        // 窗口里不是服务器网页（比如在连接页）：直接打开那个地址
        _ => {
            if let Ok(url) = Url::parse(&server).and_then(|u| u.join(path)) {
                let _ = w.navigate(url);
            }
        }
    }
}

/// 网页在窗口不在前台时请求的系统通知（任务完成、需要确认），点了打开 path
#[tauri::command]
fn shell_notify(
    app: AppHandle,
    title: String,
    body: String,
    path: Option<String>,
) -> Result<(), String> {
    device::notify(&app, &title, &body, path)
}

/// 服务器交给这台设备的工具调用，返回给模型的结果文字
#[tauri::command]
async fn shell_device_tool(
    app: AppHandle,
    name: String,
    arguments: String,
) -> Result<String, String> {
    device::run(&app, &name, &arguments).await
}

// MARK: 会议录音

/// 网页的会议笔记点「开始录音」：在壳里录（麦克风 + 电脑播放的声音）
#[tauri::command]
fn shell_record_start(
    app: AppHandle,
    meeting_id: String,
    title: String,
    with_system: bool,
    token: String,
) -> Result<recorder::Status, String> {
    if token.trim().is_empty() {
        return Err("请先登录".into());
    }
    {
        let state = app.state::<Shell>();
        let mut config = state.config.lock().unwrap();
        if config.upload_token.as_deref() != Some(token.as_str()) {
            config.upload_token = Some(token);
            save_config(&app, &config)?;
        }
    }
    let rec = app.state::<recorder::Recorder>();
    rec.start(&app, meeting_id, title, with_system)?;
    update_tray(&app);
    Ok(rec.status(&app))
}

#[tauri::command]
fn shell_record_stop(app: AppHandle) -> recorder::Status {
    let rec = app.state::<recorder::Recorder>();
    rec.stop();
    update_tray(&app);
    rec.status(&app)
}

#[tauri::command]
fn shell_record_status(app: AppHandle) -> recorder::Status {
    app.state::<recorder::Recorder>().status(&app)
}

/// 托盘：录音时提示文字和「停止录音」可用
fn update_tray(app: &AppHandle) {
    let recording = app.state::<recorder::Recorder>().is_recording();
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(if recording {
            "Ardelva · 正在录音"
        } else {
            "Ardelva"
        }));
    }
    if let Some(item) = app
        .state::<TrayItems>()
        .stop_recording
        .lock()
        .unwrap()
        .as_ref()
    {
        let _ = item.set_enabled(recording);
    }
}

#[derive(Default)]
struct TrayItems {
    stop_recording: Mutex<Option<MenuItem<tauri::Wry>>>,
}

// MARK: 登录回调

#[derive(Deserialize)]
struct RedeemResponse {
    token: Option<String>,
    error: Option<String>,
}

async fn redeem(app: AppHandle, code: String) -> Result<(), String> {
    let pending = app
        .state::<Shell>()
        .pending
        .lock()
        .unwrap()
        .take()
        .ok_or("没有进行中的登录，请在 App 里重新点登录")?;
    let res = http()
        .post(format!("{}/auth/redeem", pending.server))
        .json(&serde_json::json!({ "code": code, "verifier": pending.verifier, "name": device_name(), "platform": "windows" }))
        .send()
        .await
        .map_err(|e| format!("兑换登录失败：{e}"))?;
    let body: RedeemResponse = res.json().await.map_err(|e| format!("兑换登录失败：{e}"))?;
    let token = body
        .token
        .ok_or_else(|| body.error.unwrap_or_else(|| "兑换登录失败".into()))?;
    let w = main_window(&app).ok_or("主窗口不在")?;
    // 只往服务器那个源的页面里写令牌
    let current = w.url().map_err(|e| e.to_string())?;
    if !same_origin(&current, &pending.server) {
        return Err("窗口里打开的不是服务器网页".into());
    }
    let js = format!(
        "localStorage.setItem('ardelva.token',{});localStorage.removeItem('ardelva.signedOut');location.replace({});",
        serde_json::to_string(&token).unwrap(),
        serde_json::to_string(&pending.return_to).unwrap()
    );
    w.eval(&js).map_err(|e| e.to_string())
}

fn handle_deep_link(app: &AppHandle, url: &Url) {
    if url.scheme() != "ardelva" || url.host_str() != Some("auth") {
        return;
    }
    show_main(app);
    let Some(code) = url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = redeem(app.clone(), code).await {
            if let Some(w) = main_window(&app) {
                let _ = w.eval(format!("alert({})", serde_json::to_string(&e).unwrap()));
            }
        }
    });
}

// MARK: 托盘

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "打开 Ardelva", true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload", "重新载入", true, None::<&str>)?;
    let server = MenuItem::with_id(app, "server", "更换服务器…", true, None::<&str>)?;
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机启动",
        true,
        autostart_on,
        None::<&str>,
    )?;
    let stop_rec = MenuItem::with_id(app, "stop-recording", "停止录音", false, None::<&str>)?;
    *app.state::<TrayItems>().stop_recording.lock().unwrap() = Some(stop_rec.clone());
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &stop_rec,
            &sep,
            &reload,
            &server,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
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
                let _ = if on {
                    manager.disable()
                } else {
                    manager.enable()
                };
                let _ = autostart.set_checked(manager.is_enabled().unwrap_or(!on));
            }
            "server" => {
                show_main(app);
                if let Some(w) = main_window(app) {
                    let _ = w.navigate(local_url(app, "index.html?change=1"));
                }
            }
            "stop-recording" => {
                app.state::<recorder::Recorder>().stop();
                update_tray(app);
            }
            // 退出前把正在录的这一段写进队列，下次打开接着传
            "quit" => {
                app.state::<recorder::Recorder>().stop();
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        // 必须最先注册：第二次启动（包括浏览器打开 ardelva:// 链接）时把参数交给已经在运行的实例
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app)
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![BACKGROUND_ARG]),
        ))
        // 窗口是否显示不记（开机启动时只在托盘）
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        )
        // 只用 Rust 接口（设备工具），不给网页授权
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Shell::default())
        .manage(recorder::Recorder::default())
        .manage(uploader::Uploader::default())
        .manage(TrayItems::default())
        .invoke_handler(tauri::generate_handler![
            shell_login,
            shell_get_server,
            shell_set_server,
            shell_notify,
            shell_device_tool,
            shell_record_start,
            shell_record_stop,
            shell_record_status
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let config = load_config(&handle);
            if let Some(s) = &config.server {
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
            uploader::spawn(handle.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 关窗口只是缩到托盘，后台任务完成时还能收到通知；退出用托盘菜单
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN {
                    api.prevent_close();
                    let _ = window.hide();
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
        assert_eq!(
            normalize_server("agent.ardelva.ai").unwrap(),
            "https://agent.ardelva.ai"
        );
        assert_eq!(
            normalize_server(" https://agent.ardelva.ai/chat?x=1 ").unwrap(),
            "https://agent.ardelva.ai"
        );
        assert_eq!(
            normalize_server("http://10.0.0.5:8787/").unwrap(),
            "http://10.0.0.5:8787"
        );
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
        assert!(c
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'));
        // 和服务器 sha256()（server/src/oidc.ts）对同一个字符串的结果一致
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mJ92K9qXbIfCgVCZFvD84d4ZdB8Ru0"),
            "lOiDq94PMVGkEQVSDfdNvfzUNyHwjkWxgnz5WXCXDCU"
        );
    }

    #[test]
    fn local_urls_are_local() {
        assert!(is_bundled(
            &Url::parse("http://tauri.localhost/index.html").unwrap()
        ));
        assert!(is_bundled(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(!is_bundled(
            &Url::parse("https://agent.ardelva.ai/").unwrap()
        ));
    }
}

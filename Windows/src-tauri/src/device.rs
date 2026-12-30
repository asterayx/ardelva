//! 设备工具（服务器 `src/devicetools.ts` 的标准）在 Windows 上的实现：剪贴板、本地通知、打开链接；
//! 以及系统通知本身。网页在 WebSocket hello 里上报能执行的工具（`server/web/lib/shellTools.ts`），
//! 服务器把调用交给这台设备时网页调用 `shell_device_tool`，结果文字交回服务器给模型看。

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};

use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

/// 读剪贴板时最多交给模型的字符数（和网页版一致）
const CLIPBOARD_LIMIT: usize = 20_000;
/// 本地通知最多能排到多久以后
const MAX_DELAY: Duration = Duration::from_secs(30 * 86_400);
/// 应用重启时，若提醒刚错过不超过 5 分钟则立即补发，超过则视为已过期清理
const MISSED_GRACE_MS: i64 = 5 * 60 * 1000;

static REMINDER_LOCK: Mutex<()> = Mutex::new(());
static REMINDER_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PersistedReminder {
    id: String,
    title: String,
    body: String,
    fire_at_ms: i64,
}

fn reminders_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("reminders.json"))
}

fn load_reminders(path: &PathBuf) -> Vec<PersistedReminder> {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_reminders(path: &PathBuf, list: &[PersistedReminder]) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(list) {
        let _ = fs::write(path, bytes);
    }
}

fn persist_add(app: &AppHandle, item: PersistedReminder) {
    let Some(path) = reminders_path(app) else { return };
    let _g = REMINDER_LOCK.lock().unwrap();
    let mut list = load_reminders(&path);
    list.push(item);
    save_reminders(&path, &list);
}

fn persist_remove(app: &AppHandle, id: &str) {
    let Some(path) = reminders_path(app) else { return };
    let _g = REMINDER_LOCK.lock().unwrap();
    let mut list = load_reminders(&path);
    let before = list.len();
    list.retain(|r| r.id != id);
    if list.len() != before {
        save_reminders(&path, &list);
    }
}

/// 将已持久化的提醒按当前时间分成（未来待触发、刚错过需补发、已过期丢弃）
fn partition_reminders(
    list: Vec<PersistedReminder>,
    now_ms: i64,
) -> (Vec<PersistedReminder>, Vec<PersistedReminder>) {
    let mut future = Vec::new();
    let mut fire_now = Vec::new();
    for r in list {
        if r.fire_at_ms > now_ms {
            future.push(r);
        } else if now_ms - r.fire_at_ms <= MISSED_GRACE_MS {
            fire_now.push(r);
        }
    }
    (future, fire_now)
}

fn spawn_reminder(app: AppHandle, item: PersistedReminder, delay: Duration) {
    tauri::async_runtime::spawn(async move {
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        let _ = notify(&app, &item.title, &item.body, None);
        persist_remove(&app, &item.id);
    });
}

/// 启动时恢复上次退出前尚未触发的提醒（刚错过 5 分钟内的立即补发，更早的清理）
pub fn restore_reminders(app: &AppHandle) {
    let Some(path) = reminders_path(app) else { return };
    let now_ms = Local::now().timestamp_millis();
    let (future, fire_now) = {
        let _g = REMINDER_LOCK.lock().unwrap();
        let existing = load_reminders(&path);
        if existing.is_empty() {
            return;
        }
        let (future, fire_now) = partition_reminders(existing, now_ms);
        save_reminders(&path, &future);
        (future, fire_now)
    };
    for item in fire_now {
        let _ = notify(app, &item.title, &item.body, None);
    }
    for item in future {
        let wait_ms = (item.fire_at_ms - now_ms).max(0) as u64;
        spawn_reminder(app.clone(), item, Duration::from_millis(wait_ms));
    }
}

pub async fn run(app: &AppHandle, name: &str, arguments: &str) -> Result<String, String> {
    let args: Value = serde_json::from_str(if arguments.trim().is_empty() { "{}" } else { arguments })
        .map_err(|e| format!("参数不是有效的 JSON：{e}"))?;
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
    match name {
        "clipboard_read" => {
            let text = app.clipboard().read_text().unwrap_or_default();
            if text.is_empty() {
                return Ok("剪贴板为空（或者里面不是文字）。".into());
            }
            Ok(truncate(&text, CLIPBOARD_LIMIT))
        }
        "clipboard_write" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
            app.clipboard().write_text(text).map_err(|e| format!("写入剪贴板失败：{e}"))?;
            Ok(format!("已复制 {} 个字符。", text.chars().count()))
        }
        "open_url" => {
            let raw = s("url").ok_or("缺少 url")?;
            let url = Url::parse(raw).map_err(|_| format!("不是有效的链接：{raw}"))?;
            if !matches!(url.scheme(), "http" | "https" | "mailto" | "tel" | "sms") {
                return Err(format!("不支持在电脑上打开 {}: 链接", url.scheme()));
            }
            app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| format!("打开失败：{e}"))?;
            Ok(format!("已在电脑上打开：{url}"))
        }
        "schedule_notification" => {
            let title = s("title").ok_or("缺少 title")?.to_string();
            let body = s("body").unwrap_or_default().to_string();
            let now = Local::now();
            let delay = match (args.get("delay_seconds").and_then(Value::as_f64), s("fire_at")) {
                (Some(secs), _) if secs >= 0.0 => Duration::from_secs_f64(secs),
                (_, Some(at)) => {
                    let at = parse_local_time(at).ok_or_else(|| format!("看不懂时间「{at}」，请用 yyyy-MM-dd HH:mm"))?;
                    (at - now).to_std().map_err(|_| "提醒时间已经过了".to_string())?
                }
                _ => return Err("需要 delay_seconds 或 fire_at".into()),
            };
            if delay > MAX_DELAY {
                return Err("最多只能安排 30 天以内的提醒".into());
            }
            let when = now + chrono::Duration::from_std(delay).unwrap_or_default();
            let seq = REMINDER_SEQ.fetch_add(1, Ordering::Relaxed);
            let item = PersistedReminder {
                id: format!("{}-{seq}", now.timestamp_millis()),
                title: title.clone(),
                body,
                fire_at_ms: when.timestamp_millis(),
            };
            persist_add(app, item.clone());
            spawn_reminder(app.clone(), item, delay);
            Ok(format!(
                "已安排在 {} 提醒「{title}」（重启 Ardelva 后会自动恢复未触发的提醒）。",
                when.format("%Y-%m-%d %H:%M")
            ))
        }
        _ => Err(format!("这台设备不能执行 {name}")),
    }
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit).collect();
    out.push_str("\n…（已截断）");
    out
}

/// 设备工具标准里的时间：本地时间 `yyyy-MM-dd HH:mm[:ss]`（也接受 T 分隔），或带时区的 ISO8601
fn parse_local_time(s: &str) -> Option<DateTime<Local>> {
    if let Ok(t) = DateTime::parse_from_rfc3339(s) {
        return Some(t.with_timezone(&Local));
    }
    ["%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%dT%H:%M:%S"]
        .iter()
        .find_map(|f| NaiveDateTime::parse_from_str(s, f).ok())
        .and_then(|n| Local.from_local_datetime(&n).earliest())
}

/// 系统通知；path 不为空时点通知打开服务器网页上的这个页面
#[cfg(windows)]
pub fn notify(app: &AppHandle, title: &str, body: &str, path: Option<String>) -> Result<(), String> {
    show_toast(app, title, body, path, None, false)
}

/// 团队 Huddle 来电高优先级通知（IncomingCall 场景 + 长驻 + 查看/拒绝按钮），点击拉起主窗口并直达对应会话
#[cfg(windows)]
pub fn notify_call(
    app: &AppHandle,
    title: &str,
    body: &str,
    path: Option<String>,
    meeting_id: Option<String>,
) -> Result<(), String> {
    show_toast(app, title, body, path, meeting_id, true)
}

#[cfg(windows)]
fn show_toast(
    app: &AppHandle,
    title: &str,
    body: &str,
    path: Option<String>,
    meeting_id: Option<String>,
    incoming_call: bool,
) -> Result<(), String> {
    use tauri_winrt_notification::{Duration as ToastDuration, Scenario, Toast};
    // 安装后开始菜单快捷方式带着应用标识（AUMID）；开发时借用 PowerShell 的标识，否则通知不显示
    let app_id = if tauri::is_dev() { Toast::POWERSHELL_APP_ID.to_string() } else { app.config().identifier.clone() };
    let handle = app.clone();
    let mut toast = Toast::new(&app_id).title(title).text1(body);
    if incoming_call {
        toast = toast
            .scenario(Scenario::IncomingCall)
            .duration(ToastDuration::Long)
            .add_button(crate::loc("查看来电", "View call"), "open")
            .add_button(crate::loc("拒绝", "Decline"), "decline");
    }
    toast
        .on_activated(move |action| {
            let h = handle.clone();
            let p = path.clone();
            let mid = meeting_id.clone();
            let declined = action.as_deref() == Some("decline");
            let _ = handle.run_on_main_thread(move || {
                crate::clear_attention(&h);
                if declined {
                    if let Some(id) = mid {
                        crate::decline_call_in_page(&h, &id);
                    }
                    return;
                }
                match p {
                    Some(p) => crate::open_in_page(&h, &p),
                    None => crate::show_main(&h),
                }
            });
            Ok(())
        })
        .show()
        .map_err(|e| format!("通知失败：{e}"))?;
    Ok(())
}

/// 其他平台只用于开发调试：打印出来
#[cfg(not(windows))]
pub fn notify(_app: &AppHandle, title: &str, body: &str, path: Option<String>) -> Result<(), String> {
    eprintln!("[通知] {title}：{body} {}", path.unwrap_or_default());
    Ok(())
}

#[cfg(not(windows))]
pub fn notify_call(
    _app: &AppHandle,
    title: &str,
    body: &str,
    path: Option<String>,
    _meeting_id: Option<String>,
) -> Result<(), String> {
    eprintln!("[来电通知] {title}：{body} {}", path.unwrap_or_default());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Datelike, Timelike};

    #[test]
    fn parses_standard_times() {
        let t = parse_local_time("2026-12-11 09:30").unwrap();
        assert_eq!((t.year(), t.month(), t.day(), t.hour(), t.minute()), (2026, 12, 11, 9, 30));
        assert!(parse_local_time("2026-12-11T09:30:15").is_some());
        let z = parse_local_time("2026-12-11T01:30:00Z").unwrap();
        assert_eq!(z.with_timezone(&chrono::Utc).hour(), 1);
        assert!(parse_local_time("明天早上").is_none());
    }

    #[test]
    fn truncates_long_clipboard() {
        assert_eq!(truncate("abc", 5), "abc");
        assert!(truncate(&"字".repeat(10), 3).starts_with("字字字\n"));
    }

    #[test]
    fn partitions_persisted_reminders_by_grace_window() {
        let now = 1_000_000;
        let list = vec![
            PersistedReminder { id: "old".into(), title: "old".into(), body: "".into(), fire_at_ms: now - MISSED_GRACE_MS - 1 },
            PersistedReminder { id: "recent".into(), title: "recent".into(), body: "".into(), fire_at_ms: now - 60_000 },
            PersistedReminder { id: "future".into(), title: "future".into(), body: "".into(), fire_at_ms: now + 60_000 },
        ];
        let (future, fire_now) = partition_reminders(list, now);
        assert_eq!(future.len(), 1);
        assert_eq!(future[0].id, "future");
        assert_eq!(fire_now.len(), 1);
        assert_eq!(fire_now[0].id, "recent");
    }
}

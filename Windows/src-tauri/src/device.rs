//! 设备工具（服务器 `src/devicetools.ts` 的标准）在 Windows 上的实现：剪贴板、本地通知、打开链接；
//! 以及系统通知本身。网页在 WebSocket hello 里上报能执行的工具（`server/web/lib/shellTools.ts`），
//! 服务器把调用交给这台设备时网页调用 `shell_device_tool`，结果文字交回服务器给模型看。

use std::time::Duration;

use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde_json::Value;
use tauri::{AppHandle, Url};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

/// 读剪贴板时最多交给模型的字符数（和网页版一致）
const CLIPBOARD_LIMIT: usize = 20_000;
/// 本地通知最多能排到多久以后
const MAX_DELAY: Duration = Duration::from_secs(30 * 86_400);

pub async fn run(app: &AppHandle, name: &str, arguments: &str) -> Result<String, String> {
    let args: Value = serde_json::from_str(if arguments.trim().is_empty() {
        "{}"
    } else {
        arguments
    })
    .map_err(|e| format!("参数不是有效的 JSON：{e}"))?;
    let s = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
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
            app.clipboard()
                .write_text(text)
                .map_err(|e| format!("写入剪贴板失败：{e}"))?;
            Ok(format!("已复制 {} 个字符。", text.chars().count()))
        }
        "open_url" => {
            let raw = s("url").ok_or("缺少 url")?;
            let url = Url::parse(raw).map_err(|_| format!("不是有效的链接：{raw}"))?;
            if !matches!(url.scheme(), "http" | "https" | "mailto" | "tel" | "sms") {
                return Err(format!("不支持在电脑上打开 {}: 链接", url.scheme()));
            }
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|e| format!("打开失败：{e}"))?;
            Ok(format!("已在电脑上打开：{url}"))
        }
        "schedule_notification" => {
            let title = s("title").ok_or("缺少 title")?.to_string();
            let body = s("body").unwrap_or_default().to_string();
            let now = Local::now();
            let delay = match (
                args.get("delay_seconds").and_then(Value::as_f64),
                s("fire_at"),
            ) {
                (Some(secs), _) if secs >= 0.0 => Duration::from_secs_f64(secs),
                (_, Some(at)) => {
                    let at = parse_local_time(at)
                        .ok_or_else(|| format!("看不懂时间「{at}」，请用 yyyy-MM-dd HH:mm"))?;
                    (at - now)
                        .to_std()
                        .map_err(|_| "提醒时间已经过了".to_string())?
                }
                _ => return Err("需要 delay_seconds 或 fire_at".into()),
            };
            if delay > MAX_DELAY {
                return Err("最多只能安排 30 天以内的提醒".into());
            }
            let when = now + chrono::Duration::from_std(delay).unwrap_or_default();
            let handle = app.clone();
            let t = title.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(delay).await;
                let _ = notify(&handle, &t, &body, None);
            });
            Ok(format!(
                "已安排在 {} 提醒「{title}」（这台电脑上的 Ardelva 要保持运行，关掉窗口缩在托盘里也可以）。",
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
    [
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%dT%H:%M:%S",
    ]
    .iter()
    .find_map(|f| NaiveDateTime::parse_from_str(s, f).ok())
    .and_then(|n| Local.from_local_datetime(&n).earliest())
}

/// 系统通知；path 不为空时点通知打开服务器网页上的这个页面
#[cfg(windows)]
pub fn notify(
    app: &AppHandle,
    title: &str,
    body: &str,
    path: Option<String>,
) -> Result<(), String> {
    use tauri::Manager;
    use tauri_winrt_notification::Toast;
    // 安装后开始菜单快捷方式带着应用标识（AUMID）；开发时借用 PowerShell 的标识，否则通知不显示
    let app_id = if tauri::is_dev() {
        Toast::POWERSHELL_APP_ID.to_string()
    } else {
        app.config().identifier.clone()
    };
    let handle = app.clone();
    Toast::new(&app_id)
        .title(title)
        .text1(body)
        .on_activated(move |_| {
            let h = handle.clone();
            let p = path.clone();
            let _ = handle.run_on_main_thread(move || match p {
                Some(p) => crate::open_in_page(&h, &p),
                None => crate::show_main(&h),
            });
            Ok(())
        })
        .show()
        .map_err(|e| format!("通知失败：{e}"))?;
    Ok(())
}

/// 其他平台只用于开发调试：打印出来
#[cfg(not(windows))]
pub fn notify(
    _app: &AppHandle,
    title: &str,
    body: &str,
    path: Option<String>,
) -> Result<(), String> {
    eprintln!("[通知] {title}：{body} {}", path.unwrap_or_default());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Datelike, Timelike};

    #[test]
    fn parses_standard_times() {
        let t = parse_local_time("2026-12-11 09:30").unwrap();
        assert_eq!(
            (t.year(), t.month(), t.day(), t.hour(), t.minute()),
            (2026, 12, 11, 9, 30)
        );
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
}

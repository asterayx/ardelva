//! 录音上传队列（磁盘）：`%APPDATA%\ai.ardelva.windows\meetings\queue` 里每段一个 `.wav` + `.json`，
//! 按时间顺序上传，断网、退出都不丢，下次打开接着传（和 Mac 录音助手的 Uploader 一样）。
//! 上传用开始录音时网页交来的设备令牌（存在配置里，退出登录后下次录音会换新的）。

use std::{fs, path::PathBuf, sync::Mutex, time::Duration};

use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

use crate::recorder::Meta;

pub fn queue_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("meetings")
        .join("queue");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(Default)]
pub struct Uploader {
    notify: Notify,
    state: Mutex<(usize, Option<String>)>,
}

impl Uploader {
    /// 还没传上去的段数、最近的上传错误
    pub fn summary(&self) -> (usize, Option<String>) {
        self.state.lock().unwrap().clone()
    }

    pub fn kick(&self) {
        self.notify.notify_one();
    }

    fn set(&self, pending: usize, error: Option<String>) {
        *self.state.lock().unwrap() = (pending, error);
    }
}

fn items(dir: &PathBuf) -> Vec<(PathBuf, Meta)> {
    let mut out: Vec<(PathBuf, Meta)> = fs::read_dir(dir)
        .map(|r| {
            r.filter_map(|e| e.ok())
                .map(|e| e.path())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.extension().is_some_and(|x| x == "wav"))
        .filter_map(|p| {
            let meta =
                serde_json::from_slice::<Meta>(&fs::read(p.with_extension("json")).ok()?).ok()?;
            Some((p, meta))
        })
        .collect();
    out.sort_by_key(|(_, m)| m.at);
    out
}

fn remove(p: &PathBuf) {
    let _ = fs::remove_file(p);
    let _ = fs::remove_file(p.with_extension("json"));
}

enum Outcome {
    Done,
    /// 服务器不收（会议被删了等）：丢掉这段
    Rejected(String),
    Retry(String),
}

async fn upload(
    client: &reqwest::Client,
    server: &str,
    token: &str,
    file: &PathBuf,
    m: &Meta,
) -> Outcome {
    let Ok(body) = tokio::fs::read(file).await else {
        return Outcome::Rejected("读不了录音文件".into());
    };
    let mut url = match reqwest::Url::parse(&format!("{server}/api/meetings/")) {
        Ok(u) => u,
        Err(e) => return Outcome::Retry(e.to_string()),
    };
    url.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(&m.meeting_id)
        .push("chunks");
    url.query_pairs_mut()
        .append_pair("session", &m.session)
        .append_pair("track", &m.track)
        .append_pair("seq", &m.seq.to_string())
        .append_pair("at", &m.at.to_string())
        .append_pair("start", &m.start.to_string())
        .append_pair("duration", &m.duration.to_string());
    let res = client
        .post(url)
        .bearer_auth(token)
        .header("content-type", "audio/wav")
        .timeout(Duration::from_secs(120))
        .body(body)
        .send()
        .await;
    match res {
        Ok(r) if r.status().is_success() => Outcome::Done,
        Ok(r) => {
            let code = r.status().as_u16();
            let msg = r
                .text()
                .await
                .ok()
                .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
                .and_then(|v| v.get("error")?.as_str().map(String::from));
            match code {
                401 => Outcome::Retry("登录已失效，请重新登录（录音先存在这台电脑上）".into()),
                408 | 429 => Outcome::Retry("上传失败，稍后自动重试".into()),
                400..=499 => Outcome::Rejected(
                    msg.unwrap_or_else(|| format!("服务器不接收这段录音（{code}）")),
                ),
                _ => Outcome::Retry("上传失败，稍后自动重试".into()),
            }
        }
        Err(_) => Outcome::Retry("网络断了，恢复后自动补传".into()),
    }
}

/// 后台一直运行：有新段或者每隔一会儿就把队列传一遍
pub fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::builder()
            .user_agent(concat!("Ardelva-Windows/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("HTTP 客户端初始化失败");
        let mut tries = 0u32;
        loop {
            let up = app.state::<Uploader>();
            let Ok(dir) = queue_dir(&app) else { return };
            let list = items(&dir);
            let pending = list.len();
            let wait = if let Some((file, meta)) = list.first() {
                let (server, token) = crate::upload_target(&app);
                match (server, token) {
                    (Some(server), Some(token)) => {
                        match upload(&client, &server, &token, file, meta).await {
                            Outcome::Done => {
                                remove(file);
                                tries = 0;
                                up.set(pending - 1, None);
                                continue;
                            }
                            Outcome::Rejected(e) => {
                                remove(file);
                                up.set(pending - 1, Some(e));
                                continue;
                            }
                            Outcome::Retry(e) => {
                                tries += 1;
                                up.set(pending, Some(e));
                                Duration::from_secs((3u64 << tries.min(5)).min(300))
                            }
                        }
                    }
                    _ => {
                        up.set(pending, Some("没有登录，录音先存在这台电脑上".into()));
                        Duration::from_secs(300)
                    }
                }
            } else {
                up.set(0, None);
                Duration::from_secs(3600)
            };
            let _ = tokio::time::timeout(wait, up.notify.notified()).await;
        }
    });
}

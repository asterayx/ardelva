//! 会议录音（移植 `Mac/` 录音助手）：麦克风（「我」）和电脑播放的声音（「对方」，WASAPI 环回）各一路，
//! 转成 16 kHz 单声道，每 30 秒一段 WAV，先存进磁盘队列再按时间顺序上传到
//! `POST /api/meetings/:id/chunks`，断网、退出都不丢，下次打开接着传。
//! 系统声音录不了时只录麦克风，这一路记成「现场」（不分说话人）。
//!
//! 开始 / 停止由网页的会议笔记调用（`server/web/lib/meetings.ts` 在壳里改用这里），录音在壳里进行：
//! 网页刷新、窗口缩到托盘都不影响。

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::echo::EchoCanceller;

pub const SAMPLE_RATE: u32 = 16_000;
const SEGMENT_SECONDS: u32 = 30;
/// 整段最大音量低于这个（约 -50 dB）不上传
const SILENCE_PEAK: f32 = 0.003;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// MARK: 一路声音

/// 给界面看的音量、是否收到过声音
#[derive(Default)]
struct Meter {
    level: AtomicU32,
    heard: AtomicBool,
}

impl Meter {
    fn level(&self) -> f32 {
        f32::from_bits(self.level.load(Ordering::Relaxed))
    }
}

enum Msg {
    Samples {
        mono: Vec<f32>,
        rate: u32,
        arrived: i64,
    },
    Finish(mpsc::Sender<()>),
}

/// 上传队列里一段的信息（和 Mac 录音助手的 Uploader.Meta 一样）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Meta {
    pub meeting_id: String,
    pub session: String,
    pub track: String,
    pub seq: u32,
    pub at: i64,
    pub start: i64,
    pub duration: i64,
}

/// 一路声音的写入线程：重采样到 16 kHz，攒够 30 秒写一个 WAV 进队列
struct TrackWriter {
    tx: mpsc::Sender<Msg>,
    meter: Arc<Meter>,
}

impl TrackWriter {
    fn new(
        track: &str,
        meeting_id: &str,
        session: &str,
        start: i64,
        queue: PathBuf,
        on_segment: Arc<dyn Fn() + Send + Sync>,
        echo: Option<(Arc<EchoCanceller>, Role)>,
    ) -> Self {
        let (tx, rx) = mpsc::channel::<Msg>();
        let meter = Arc::new(Meter::default());
        let base = Meta {
            meeting_id: meeting_id.into(),
            session: session.into(),
            track: track.into(),
            seq: 0,
            at: 0,
            start,
            duration: 0,
        };
        thread::Builder::new()
            .name(format!("ardelva-track-{track}"))
            .spawn(move || {
                let mut seg = Segmenter::new(base, queue, on_segment, echo);
                for msg in rx {
                    match msg {
                        Msg::Samples {
                            mono,
                            rate,
                            arrived,
                        } => seg.push(&mono, rate, arrived),
                        Msg::Finish(done) => {
                            seg.finish();
                            let _ = done.send(());
                            break;
                        }
                    }
                }
            })
            .expect("无法启动录音线程");
        TrackWriter { tx, meter }
    }

    /// 音频线程送进来一块交错的样本
    fn append(&self, interleaved: &[f32], channels: usize, rate: u32) {
        let mono = downmix(interleaved, channels);
        if mono.is_empty() {
            return;
        }
        let (mut sum, mut nonzero) = (0f32, false);
        for v in &mono {
            sum += v * v;
            nonzero |= *v != 0.0;
        }
        let rms = (sum / mono.len() as f32).sqrt();
        self.meter
            .level
            .store((rms * 6.0).min(1.0).to_bits(), Ordering::Relaxed);
        if nonzero {
            self.meter.heard.store(true, Ordering::Relaxed);
        }
        let arrived = now_ms() - (mono.len() as i64 * 1000 / rate.max(1) as i64);
        let _ = self.tx.send(Msg::Samples {
            mono,
            rate,
            arrived,
        });
    }

    /// 停止：把当前这一段写完（等写入线程做完）
    fn finish(&self) {
        let (done, wait) = mpsc::channel();
        if self.tx.send(Msg::Finish(done)).is_ok() {
            let _ = wait.recv_timeout(Duration::from_secs(10));
        }
        self.meter.level.store(0f32.to_bits(), Ordering::Relaxed);
    }
}

fn downmix(data: &[f32], channels: usize) -> Vec<f32> {
    let ch = channels.max(1);
    let use_ch = ch.min(2);
    data.chunks(ch)
        .map(|f| f.iter().take(use_ch).sum::<f32>() / use_ch as f32)
        .collect()
}

/// 线性插值重采样（先做一阶低通，减轻 48 kHz → 16 kHz 的混叠；语音识别够用）
struct Resampler {
    rate: u32,
    t: f64,
    prev: f32,
    lp: f32,
}

impl Resampler {
    fn new(rate: u32) -> Self {
        Resampler {
            rate,
            t: 0.0,
            prev: 0.0,
            lp: 0.0,
        }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        let step = self.rate as f64 / SAMPLE_RATE as f64;
        let a = if self.rate > SAMPLE_RATE {
            1.0 - (-2.0 * std::f32::consts::PI * 7000.0 / self.rate as f32).exp()
        } else {
            1.0
        };
        let mut x = Vec::with_capacity(input.len() + 1);
        x.push(self.prev);
        for &v in input {
            self.lp += a * (v - self.lp);
            x.push(self.lp);
        }
        let mut t = self.t;
        while t + 1.0 < x.len() as f64 {
            let i = t as usize;
            let f = (t - i as f64) as f32;
            out.push(x[i] * (1.0 - f) + x[i + 1] * f);
            t += step;
        }
        self.t = t - (x.len() - 1) as f64;
        self.prev = *x.last().unwrap();
    }
}

/// 这一路在回声消除里的角色：电脑的声音是参考信号，麦克风要消回声
#[derive(Clone, Copy)]
pub enum Role {
    Render,
    Capture,
}

struct Segmenter {
    meta: Meta,
    queue: PathBuf,
    on_segment: Arc<dyn Fn() + Send + Sync>,
    echo: Option<(Arc<EchoCanceller>, Role)>,
    resampler: Option<Resampler>,
    buf: Vec<f32>,
    at: i64,
    peak: f32,
}

impl Segmenter {
    fn new(
        meta: Meta,
        queue: PathBuf,
        on_segment: Arc<dyn Fn() + Send + Sync>,
        echo: Option<(Arc<EchoCanceller>, Role)>,
    ) -> Self {
        Segmenter {
            meta,
            queue,
            on_segment,
            echo,
            resampler: None,
            buf: Vec::new(),
            at: 0,
            peak: 0.0,
        }
    }

    fn push(&mut self, mono: &[f32], rate: u32, arrived: i64) {
        if self.resampler.as_ref().map(|r| r.rate) != Some(rate) {
            self.resampler = Some(Resampler::new(rate));
        }
        let mut out = Vec::with_capacity(mono.len());
        self.resampler.as_mut().unwrap().process(mono, &mut out);
        match self.echo.clone() {
            Some((aec, Role::Render)) => {
                aec.render(&out, arrived);
                self.add(&out, arrived);
            }
            Some((aec, Role::Capture)) => {
                let (clean, ts) = aec.capture(&out, arrived, now_ms());
                if let Some(ts) = ts {
                    self.add(&clean, ts);
                }
            }
            None => self.add(&out, arrived),
        }
    }

    fn add(&mut self, samples: &[f32], ts: i64) {
        if samples.is_empty() {
            return;
        }
        if self.buf.is_empty() {
            self.at = ts;
            self.peak = 0.0;
        }
        for v in samples {
            self.peak = self.peak.max(v.abs());
        }
        self.buf.extend_from_slice(samples);
        if self.buf.len() >= (SEGMENT_SECONDS * SAMPLE_RATE) as usize {
            self.flush();
        }
    }

    /// 停止：回声消除里排队的也写出来，再把最后一段写完
    fn finish(&mut self) {
        if let Some((aec, Role::Capture)) = self.echo.clone() {
            let (clean, ts) = aec.flush();
            if let Some(ts) = ts {
                self.add(&clean, ts);
            }
        }
        self.flush();
    }

    fn flush(&mut self) {
        if self.buf.is_empty() {
            return;
        }
        let samples = std::mem::take(&mut self.buf);
        let seconds = samples.len() as f32 / SAMPLE_RATE as f32;
        let seq = self.meta.seq;
        self.meta.seq += 1;
        // 整段都很安静（外放时只有被消掉的回声也算）或太短的不传
        if self.peak < SILENCE_PEAK || seconds < 0.5 {
            return;
        }
        let meta = Meta {
            seq,
            at: self.at,
            duration: (seconds * 1000.0) as i64,
            ..self.meta.clone()
        };
        let name = format!("{}-{}-{}-{}", meta.at, meta.session, meta.track, seq);
        let wav = self.queue.join(format!("{name}.wav"));
        if write_wav(&wav, &samples).is_err() {
            let _ = fs::remove_file(&wav);
            return;
        }
        // 写好 .json 这一段才算进了队列
        if fs::write(
            wav.with_extension("json"),
            serde_json::to_vec(&meta).unwrap(),
        )
        .is_ok()
        {
            (self.on_segment)();
        }
    }
}

fn write_wav(path: &Path, samples: &[f32]) -> Result<(), hound::Error> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: SAMPLE_RATE,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec)?;
    for &v in samples {
        w.write_sample((v.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)?;
    }
    w.finalize()
}

// MARK: 采集（cpal：麦克风是输入设备；电脑的声音是把默认输出设备当输入，WASAPI 会自动用环回模式）

fn build_stream(
    device: &cpal::Device,
    config: cpal::SupportedStreamConfig,
    writer: Arc<TrackWriter>,
) -> Result<cpal::Stream, String> {
    let channels = config.channels() as usize;
    let rate = config.sample_rate();
    let format = config.sample_format();
    let cfg = config.config();
    let err = |e: cpal::Error| eprintln!("录音出错：{e}");
    macro_rules! build {
        ($t:ty) => {{
            let w = writer.clone();
            device.build_input_stream::<$t, _, _>(
                cfg,
                move |data: &[$t], _| {
                    let f: Vec<f32> = data
                        .iter()
                        .map(|s| <f32 as cpal::FromSample<$t>>::from_sample_(*s))
                        .collect();
                    w.append(&f, channels, rate);
                },
                err,
                None,
            )
        }};
    }
    let stream = match format {
        cpal::SampleFormat::F32 => build!(f32),
        cpal::SampleFormat::I16 => build!(i16),
        cpal::SampleFormat::I32 => build!(i32),
        cpal::SampleFormat::U16 => build!(u16),
        cpal::SampleFormat::U8 => build!(u8),
        cpal::SampleFormat::I8 => build!(i8),
        cpal::SampleFormat::F64 => build!(f64),
        other => return Err(format!("不支持的声音格式 {other:?}")),
    }
    .map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(stream)
}

fn mic_stream(writer: Arc<TrackWriter>) -> Result<cpal::Stream, String> {
    let host = cpal::default_host();
    let device = host.default_input_device().ok_or("没有找到麦克风")?;
    let config = device
        .default_input_config()
        .map_err(|e| format!("打不开麦克风：{e}"))?;
    build_stream(&device, config, writer)
        .map_err(|e| format!("无法开始录音（麦克风可能正被其他程序独占）：{e}"))
}

fn system_stream(
    writer: Arc<TrackWriter>,
) -> Result<(cpal::Stream, Option<cpal::DeviceId>), String> {
    let host = cpal::default_host();
    let device = host.default_output_device().ok_or("没有声音输出设备")?;
    let config = device.default_output_config().map_err(|e| e.to_string())?;
    let id = device.id().ok();
    Ok((build_stream(&device, config, writer)?, id))
}

fn default_output_id() -> Option<cpal::DeviceId> {
    cpal::default_host()
        .default_output_device()
        .and_then(|d| d.id().ok())
}

// MARK: 一次录音

struct Session {
    meeting_id: String,
    title: String,
    started_at: i64,
    with_system: bool,
    mic: Arc<TrackWriter>,
    system: Option<Arc<TrackWriter>>,
    stop: mpsc::Sender<()>,
    thread: Option<thread::JoinHandle<()>>,
    error: Arc<Mutex<Option<String>>>,
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub recording: bool,
    pub meeting_id: Option<String>,
    pub title: String,
    pub started_at: i64,
    /// 在录电脑的声音（「我」和「对方」分开）
    pub mixed: bool,
    pub level: f32,
    pub system_level: f32,
    /// 录了 20 秒还没收到电脑的声音
    pub system_silent: bool,
    pub queued: usize,
    pub upload_error: Option<String>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct Recorder {
    session: Mutex<Option<Session>>,
    /// 最近一次开始失败或录音中出的错
    error: Mutex<Option<String>>,
}

impl Recorder {
    pub fn status(&self, app: &AppHandle) -> Status {
        let up = app.state::<crate::uploader::Uploader>();
        let (queued, upload_error) = up.summary();
        let s = self.session.lock().unwrap();
        let mut st = Status {
            queued,
            upload_error,
            error: self.error.lock().unwrap().clone(),
            ..Default::default()
        };
        if let Some(s) = s.as_ref() {
            st.recording = true;
            st.meeting_id = Some(s.meeting_id.clone());
            st.title = s.title.clone();
            st.started_at = s.started_at;
            st.mixed = s.with_system;
            st.level = s.mic.meter.level();
            if let Some(sys) = &s.system {
                st.system_level = sys.meter.level();
                st.system_silent =
                    now_ms() - s.started_at > 20_000 && !sys.meter.heard.load(Ordering::Relaxed);
            }
            if let Some(e) = s.error.lock().unwrap().clone() {
                st.error = Some(e);
            }
        }
        st
    }

    pub fn start(
        &self,
        app: &AppHandle,
        meeting_id: String,
        title: String,
        with_system: bool,
    ) -> Result<(), String> {
        let mut guard = self.session.lock().unwrap();
        if guard.is_some() {
            return Err("已经在录音了".into());
        }
        *self.error.lock().unwrap() = None;
        let queue = crate::uploader::queue_dir(app)?;
        let session = format!("{:08x}", rand::random::<u32>());
        let start = now_ms();
        let up = app.clone();
        let on_segment: Arc<dyn Fn() + Send + Sync> =
            Arc::new(move || up.state::<crate::uploader::Uploader>().kick());
        let writer = |track: &str, echo: Option<(Arc<EchoCanceller>, Role)>| {
            Arc::new(TrackWriter::new(
                track,
                &meeting_id,
                &session,
                start,
                queue.clone(),
                on_segment.clone(),
                echo,
            ))
        };

        // 录电脑的声音时它就是扬声器的参考信号，麦克风那一路消回声（外放开会时对方的声音不会记成「我」）
        let echo = with_system.then(|| Arc::new(EchoCanceller::new()));
        let system = echo
            .as_ref()
            .map(|e| writer("others", Some((e.clone(), Role::Render))));
        let mic = match &echo {
            Some(e) => writer("me", Some((e.clone(), Role::Capture))),
            None => writer("room", None),
        };
        let error = Arc::new(Mutex::new(None::<String>));

        // cpal 的 Stream 不一定能跨线程：在自己的线程里建、拿着，直到停止
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<bool, String>>();
        let (m, s, e) = (mic.clone(), system.clone(), error.clone());
        let handle = thread::Builder::new()
            .name("ardelva-capture".into())
            .spawn(move || {
                let mic_stream = match mic_stream(m) {
                    Ok(st) => st,
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                };
                let mut sys = s.as_ref().map(|w| system_stream(w.clone()));
                let mut sys_ok = matches!(sys, Some(Ok(_)));
                if let Some(Err(err)) = &sys {
                    *e.lock().unwrap() =
                        Some(format!("录不了电脑播放的声音，这次只录麦克风：{err}"));
                }
                let _ = ready_tx.send(Ok(sys_ok));
                // 换了声音输出设备（插拔耳机）：重新接上环回
                while let Err(mpsc::RecvTimeoutError::Timeout) =
                    stop_rx.recv_timeout(Duration::from_secs(2))
                {
                    if let (Some(w), Some(Ok((_, id)))) = (&s, &sys) {
                        let now = default_output_id();
                        if now.is_some() && &now != id {
                            sys = Some(system_stream(w.clone()));
                            sys_ok = matches!(sys, Some(Ok(_)));
                            if !sys_ok {
                                *e.lock().unwrap() =
                                    Some("换了声音输出设备后录不了电脑的声音".into());
                            }
                        }
                    }
                }
                drop(sys);
                drop(mic_stream);
            })
            .map_err(|e| e.to_string())?;

        let sys_ok = match ready_rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(ok)) => ok,
            Ok(Err(err)) => {
                let _ = handle.join();
                mic.finish();
                if let Some(s) = &system {
                    s.finish();
                }
                *self.error.lock().unwrap() = Some(err.clone());
                return Err(err);
            }
            Err(_) => return Err("打开录音设备超时".into()),
        };
        *guard = Some(Session {
            meeting_id,
            title,
            started_at: start,
            with_system: sys_ok,
            mic,
            system: if sys_ok { system } else { None },
            stop: stop_tx,
            thread: Some(handle),
            error,
        });
        Ok(())
    }

    pub fn stop(&self) {
        let Some(mut s) = self.session.lock().unwrap().take() else {
            return;
        };
        let _ = s.stop.send(());
        if let Some(h) = s.thread.take() {
            let _ = h.join();
        }
        s.mic.finish();
        if let Some(sys) = &s.system {
            sys.finish();
        }
    }

    pub fn is_recording(&self) -> bool {
        self.session.lock().unwrap().is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_48k_to_16k_across_chunks() {
        let mut r = Resampler::new(48_000);
        let mut out = Vec::new();
        let tone: Vec<f32> = (0..48_000)
            .map(|i| (i as f32 * 2.0 * std::f32::consts::PI * 440.0 / 48_000.0).sin() * 0.5)
            .collect();
        for chunk in tone.chunks(480) {
            r.process(chunk, &mut out);
        }
        assert!((out.len() as i64 - 16_000).abs() <= 2, "{}", out.len());
        let peak = out.iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.4 && peak <= 0.51, "{peak}");
    }

    #[test]
    fn writes_segments_and_skips_silence() {
        let dir = std::env::temp_dir().join(format!("ardelva-seg-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        let count = Arc::new(AtomicU32::new(0));
        let c = count.clone();
        let meta = Meta {
            meeting_id: "M".into(),
            session: "s".into(),
            track: "me".into(),
            seq: 0,
            at: 0,
            start: 1,
            duration: 0,
        };
        let mut seg = Segmenter::new(
            meta,
            dir.clone(),
            Arc::new(move || {
                c.fetch_add(1, Ordering::Relaxed);
            }),
            None,
        );
        // 31 秒的声音（48 kHz）：切出一整段 30 秒，剩下 1 秒在停止时写出
        // 440 Hz（4800 个样本正好 44 个周期，接起来连续）
        let loud: Vec<f32> = (0..4_800)
            .map(|i| (i as f32 * 2.0 * std::f32::consts::PI * 440.0 / 48_000.0).sin() * 0.3)
            .collect();
        for i in 0..310 {
            seg.push(&loud, 48_000, i * 100);
        }
        seg.finish();
        // 只有静音：不写
        let quiet = Meta {
            session: "q".into(),
            ..seg.meta.clone()
        };
        let c2 = count.clone();
        let mut silent = Segmenter::new(
            quiet,
            dir.clone(),
            Arc::new(move || {
                c2.fetch_add(1, Ordering::Relaxed);
            }),
            None,
        );
        silent.push(&vec![0.0; 48_000], 48_000, 99_000);
        silent.finish();
        assert_eq!(count.load(Ordering::Relaxed), 2);
        let mut metas: Vec<Meta> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .map(|e| serde_json::from_slice(&fs::read(e.path()).unwrap()).unwrap())
            .collect();
        metas.sort_by_key(|m| m.seq);
        assert_eq!(metas.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![0, 1]);
        assert!(
            (metas[0].duration - 30_000).abs() < 50,
            "{}",
            metas[0].duration
        );
        let r = hound::WavReader::open(dir.join(format!("{}-s-me-0.wav", metas[0].at))).unwrap();
        assert_eq!(r.spec().sample_rate, SAMPLE_RATE);
        fs::remove_dir_all(dir).unwrap();
    }
}

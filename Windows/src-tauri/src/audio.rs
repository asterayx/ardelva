//! Windows 原生系统音频直采（WASAPI Loopback）。
//!
//! 会议录音选择「麦克风 + 会议声音」时，直接采集默认音频输出设备（耳机 / 扬声器）上的播放混音，
//! 无需走浏览器 `getDisplayMedia` 共享屏幕弹窗即可录下腾讯会议、飞书、Zoom 等桌面端会议声音。
//! 采集线程将多声道浮点/整型 PCM 实时下混为单声道并重采样到 16 kHz 16-bit LE PCM，
//! 每 100 ms（1600 samples）通过 `ardelva-shell-audio` CustomEvent（Base64）推送给同源主窗口。

use base64::{engine::general_purpose::STANDARD, Engine as _};

/// 网页端 SpeechCutter 与语音转写使用的统一采样率（16 kHz 单声道 16-bit PCM）
pub const TARGET_RATE: u32 = 16_000;

/// 每批推送到 WebView 的样本数：1600 samples = 100 ms @ 16 kHz
#[cfg_attr(not(windows), allow(dead_code))]
const EMIT_SAMPLES: usize = 1600;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum SampleFormat {
    F32,
    I16,
    I24,
    I32,
}

/// 将交错多声道原始音频字节解码并下混为单声道 f32（范围 [-1.0, 1.0]）
#[cfg_attr(not(windows), allow(dead_code))]
pub fn decode_to_mono_f32(bytes: &[u8], channels: usize, format: SampleFormat) -> Vec<f32> {
    if channels == 0 || bytes.is_empty() {
        return Vec::new();
    }
    let bps = match format {
        SampleFormat::F32 | SampleFormat::I32 => 4,
        SampleFormat::I24 => 3,
        SampleFormat::I16 => 2,
    };
    let frame_bytes = channels.saturating_mul(bps);
    if frame_bytes == 0 {
        return Vec::new();
    }
    let frames = bytes.len() / frame_bytes;
    let inv_ch = 1.0f32 / (channels as f32);
    let mut out = Vec::with_capacity(frames);

    for f in 0..frames {
        let base = f * frame_bytes;
        let mut sum = 0.0f32;
        for ch in 0..channels {
            let off = base + ch * bps;
            let sample = match format {
                SampleFormat::F32 => {
                    let v = f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
                    if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 }
                }
                SampleFormat::I16 => {
                    let v = i16::from_le_bytes([bytes[off], bytes[off + 1]]);
                    (v as f32) / 32768.0
                }
                SampleFormat::I24 => {
                    // 24-bit signed little-endian -> 符号扩展到 i32
                    let b0 = bytes[off] as u32;
                    let b1 = (bytes[off + 1] as u32) << 8;
                    let b2 = (bytes[off + 2] as u32) << 16;
                    let sign = if bytes[off + 2] & 0x80 != 0 { 0xff00_0000 } else { 0 };
                    let v = (b0 | b1 | b2 | sign) as i32;
                    (v as f32) / 8_388_608.0
                }
                SampleFormat::I32 => {
                    let v = i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
                    (v as f32) / 2_147_483_648.0
                }
            };
            sum += sample;
        }
        out.push((sum * inv_ch).clamp(-1.0, 1.0));
    }
    out
}

/// 将单声道 f32 转为 i16（带限幅）
#[cfg_attr(not(windows), allow(dead_code))]
#[inline]
fn f32_to_i16(v: f32) -> i16 {
    if !v.is_finite() {
        return 0;
    }
    (v.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

/// 带跨包状态保持的线性重采样器（任意设备采样率 -> 16 kHz i16）
#[cfg_attr(not(windows), allow(dead_code))]
pub struct LinearResampler {
    src_rate: u32,
    pos: f64,
    prev: f32,
    has_prev: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl LinearResampler {
    pub fn new(src_rate: u32) -> Self {
        Self {
            src_rate: src_rate.max(1),
            pos: 0.0,
            prev: 0.0,
            has_prev: false,
        }
    }

    pub fn push(&mut self, mono: &[f32], out: &mut Vec<i16>) {
        if mono.is_empty() {
            return;
        }
        if self.src_rate == TARGET_RATE {
            out.reserve(mono.len());
            for &s in mono {
                out.push(f32_to_i16(s));
            }
            self.prev = *mono.last().unwrap_or(&0.0);
            self.has_prev = true;
            return;
        }
        let step = (self.src_rate as f64) / (TARGET_RATE as f64);
        let len = mono.len() as f64;
        let est = ((len / step).ceil() as usize).saturating_add(2);
        out.reserve(est);

        while self.pos < len {
            let idx = self.pos.floor() as isize;
            let frac = (self.pos - (idx as f64)) as f32;
            let s0 = if idx < 0 {
                if self.has_prev { self.prev } else { mono[0] }
            } else {
                mono[idx as usize]
            };
            let next_idx = idx + 1;
            let s1 = if next_idx < 0 {
                s0
            } else if (next_idx as usize) < mono.len() {
                mono[next_idx as usize]
            } else {
                mono[mono.len() - 1]
            };
            out.push(f32_to_i16(s0 + (s1 - s0) * frac));
            self.pos += step;
        }
        self.pos -= len;
        self.prev = mono[mono.len() - 1];
        self.has_prev = true;
    }
}

/// 将 16-bit PCM 样本编码为小端字节序 Base64，供网页 `onShellAudio` 解码
#[cfg_attr(not(windows), allow(dead_code))]
pub fn encode_pcm16_base64(samples: &[i16]) -> String {
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    STANDARD.encode(&bytes)
}

#[cfg(windows)]
mod imp {
    use std::{
        ffi::c_void,
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };

    use tauri::AppHandle;
    use windows::{
        core::GUID,
        Win32::{
            Media::Audio::{
                eCommunications, eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
                MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
            },
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
            },
        },
    };

    use super::{decode_to_mono_f32, encode_pcm16_base64, LinearResampler, SampleFormat, EMIT_SAMPLES};

    const WAVE_FORMAT_PCM_TAG: u16 = 0x0001;
    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 0x0003;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    const KSDATAFORMAT_SUBTYPE_PCM_GUID: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct MixFormatGuard(*mut WAVEFORMATEX);
    impl Drop for MixFormatGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0 as *const c_void)) };
            }
        }
    }

    struct ActiveLoopback {
        client: IAudioClient,
        capture: IAudioCaptureClient,
        channels: usize,
        sample_rate: u32,
        format: SampleFormat,
        block_align: usize,
    }

    impl Drop for ActiveLoopback {
        fn drop(&mut self) {
            let _ = unsafe { self.client.Stop() };
        }
    }

    unsafe fn parse_mix_format(ptr: *const WAVEFORMATEX) -> Result<(usize, u32, SampleFormat, usize), String> {
        let wf = std::ptr::read_unaligned(ptr);
        let channels = wf.nChannels as usize;
        let sample_rate = wf.nSamplesPerSec;
        let bits = wf.wBitsPerSample;
        let block_align = wf.nBlockAlign as usize;
        if channels == 0 || sample_rate == 0 || block_align == 0 {
            return Err("音频输出设备格式无效".into());
        }
        let tag = wf.wFormatTag;
        let fmt = if tag == WAVE_FORMAT_IEEE_FLOAT_TAG && bits == 32 {
            SampleFormat::F32
        } else if tag == WAVE_FORMAT_PCM_TAG {
            match bits {
                16 => SampleFormat::I16,
                24 => SampleFormat::I24,
                32 => SampleFormat::I32,
                _ => return Err(format!("不支持的 PCM 位深：{bits}")),
            }
        } else if tag == WAVE_FORMAT_EXTENSIBLE_TAG {
            let ext = std::ptr::read_unaligned(ptr as *const WAVEFORMATEXTENSIBLE);
            let sub = ext.SubFormat;
            if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID && bits == 32 {
                SampleFormat::F32
            } else if sub == KSDATAFORMAT_SUBTYPE_PCM_GUID {
                match bits {
                    16 => SampleFormat::I16,
                    24 => SampleFormat::I24,
                    32 => SampleFormat::I32,
                    _ => return Err(format!("不支持的扩展 PCM 位深：{bits}")),
                }
            } else {
                return Err("不支持的音频输出编码格式".into());
            }
        } else {
            return Err(format!("不支持的音频格式标记：0x{tag:04x}"));
        };
        Ok((channels, sample_rate, fmt, block_align))
    }

    unsafe fn open_loopback() -> Result<ActiveLoopback, String> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| format!("初始化音频枚举失败：{e}"))?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .or_else(|_| enumerator.GetDefaultAudioEndpoint(eRender, eCommunications))
            .map_err(|e| format!("未找到默认音频输出设备：{e}"))?;
        let client: IAudioClient = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("激活系统音频客户端失败：{e}"))?;
        let mix_ptr = client
            .GetMixFormat()
            .map_err(|e| format!("读取系统混音格式失败：{e}"))?;
        let _fmt_guard = MixFormatGuard(mix_ptr);
        let (channels, sample_rate, format, block_align) = parse_mix_format(mix_ptr)?;

        // 1 秒共享环形缓冲，配合 20 ms 轮询足够防止丢包
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                10_000_000,
                0,
                mix_ptr as *const WAVEFORMATEX,
                None,
            )
            .map_err(|e| format!("初始化 WASAPI Loopback 失败：{e}"))?;
        let capture: IAudioCaptureClient = client
            .GetService()
            .map_err(|e| format!("获取系统音频采集句柄失败：{e}"))?;
        client
            .Start()
            .map_err(|e| format!("启动系统音频采集失败：{e}"))?;

        Ok(ActiveLoopback {
            client,
            capture,
            channels,
            sample_rate,
            format,
            block_align,
        })
    }

    fn emit_chunk(app: &AppHandle, samples: &[i16]) {
        if samples.is_empty() {
            return;
        }
        let Some(w) = crate::main_window(app) else { return };
        let (Some(origin), Ok(current)) = (crate::server(app), w.url()) else { return };
        if !crate::same_origin(&current, &origin) {
            return;
        }
        let b64 = encode_pcm16_base64(samples);
        let _ = w.eval(format!(
            "window.dispatchEvent(new CustomEvent('ardelva-shell-audio',{{detail:\"{b64}\"}}))"
        ));
    }

    fn emit_ended(app: &AppHandle) {
        let Some(w) = crate::main_window(app) else { return };
        let (Some(origin), Ok(current)) = (crate::server(app), w.url()) else { return };
        if !crate::same_origin(&current, &origin) {
            return;
        }
        let _ = w.eval("window.dispatchEvent(new CustomEvent('ardelva-shell-audio-ended'))");
    }

    pub struct LoopbackCapture {
        stop: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl LoopbackCapture {
        pub fn start(app: AppHandle) -> Result<Self, String> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = stop.clone();
            let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);

            let handle = thread::Builder::new()
                .name("ardelva-wasapi".into())
                .spawn(move || {
                    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                    if hr.is_err() {
                        let _ = tx.send(Err(format!("COM 初始化失败：0x{:08x}", hr.0 as u32)));
                        return;
                    }
                    let _com = ComGuard;

                    let mut active = match unsafe { open_loopback() } {
                        Ok(a) => {
                            let _ = tx.send(Ok(()));
                            a
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            return;
                        }
                    };

                    let mut resampler = LinearResampler::new(active.sample_rate);
                    let mut pcm_out: Vec<i16> = Vec::with_capacity(EMIT_SAMPLES * 2);
                    let mut last_tick = Instant::now();
                    let mut reopen_failures: u32 = 0;

                    while !stop_flag.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(20));
                        if stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        let now = Instant::now();
                        let elapsed = now.saturating_duration_since(last_tick);
                        last_tick = now;

                        let mut frames_read: usize = 0;
                        let mut stream_err = false;

                        loop {
                            let next_frames = match unsafe { active.capture.GetNextPacketSize() } {
                                Ok(n) => n,
                                Err(_) => {
                                    stream_err = true;
                                    break;
                                }
                            };
                            if next_frames == 0 {
                                break;
                            }
                            let mut data_ptr: *mut u8 = std::ptr::null_mut();
                            let mut num_frames: u32 = 0;
                            let mut flags: u32 = 0;
                            if unsafe {
                                active
                                    .capture
                                    .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                            }
                            .is_err()
                            {
                                stream_err = true;
                                break;
                            }
                            let n = num_frames as usize;
                            if n > 0 {
                                frames_read += n;
                                let silent =
                                    (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0 || data_ptr.is_null();
                                if silent {
                                    let zeros = vec![0.0f32; n];
                                    resampler.push(&zeros, &mut pcm_out);
                                } else {
                                    let byte_len = n.saturating_mul(active.block_align);
                                    let raw = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                                    let mono = decode_to_mono_f32(raw, active.channels, active.format);
                                    resampler.push(&mono, &mut pcm_out);
                                }
                            }
                            if unsafe { active.capture.ReleaseBuffer(num_frames) }.is_err() {
                                stream_err = true;
                                break;
                            }
                        }

                        if stream_err {
                            // 耳机插拔或默认输出设备切换导致句柄失效：尝试重连新的默认输出设备
                            reopen_failures += 1;
                            if reopen_failures > 5 {
                                emit_ended(&app);
                                break;
                            }
                            thread::sleep(Duration::from_millis(400));
                            if stop_flag.load(Ordering::Relaxed) {
                                break;
                            }
                            match unsafe { open_loopback() } {
                                Ok(new_active) => {
                                    resampler = LinearResampler::new(new_active.sample_rate);
                                    active = new_active;
                                    last_tick = Instant::now();
                                    reopen_failures = 0;
                                }
                                Err(_) => continue,
                            }
                        } else {
                            reopen_failures = 0;
                            // WASAPI Loopback 在无程序播放声音时不会吐包；按实际经过时间补静音帧，
                            // 保证对方轨时间戳与麦克风轨对齐，且 SpeechCutter 能在句尾静音处及时切段。
                            if frames_read == 0 {
                                let silent_samples = ((elapsed.as_secs_f64() * 16_000.0).round() as usize).clamp(160, 1600);
                                pcm_out.resize(pcm_out.len() + silent_samples, 0);
                            }
                        }

                        while pcm_out.len() >= EMIT_SAMPLES {
                            let chunk: Vec<i16> = pcm_out.drain(..EMIT_SAMPLES).collect();
                            emit_chunk(&app, &chunk);
                        }
                    }

                    if !pcm_out.is_empty() {
                        emit_chunk(&app, &pcm_out);
                    }
                })
                .map_err(|e| format!("启动系统音频采集线程失败：{e}"))?;

            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(Ok(())) => Ok(Self {
                    stop,
                    handle: Some(handle),
                }),
                Ok(Err(e)) => {
                    stop.store(true, Ordering::Relaxed);
                    let _ = handle.join();
                    Err(e)
                }
                Err(_) => {
                    stop.store(true, Ordering::Relaxed);
                    let _ = handle.join();
                    Err("系统音频采集初始化超时".into())
                }
            }
        }

        pub fn stop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for LoopbackCapture {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    pub struct LoopbackCapture;

    impl LoopbackCapture {
        pub fn start(_app: AppHandle) -> Result<Self, String> {
            Err("WASAPI loopback is only available on Windows".into())
        }

        pub fn stop(&mut self) {}
    }
}

pub use imp::LoopbackCapture;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downmixes_stereo_f32_and_clamps() {
        let samples = [0.5f32, -0.5f32, 1.5f32, 1.5f32, f32::NAN, 0.4f32];
        let mut bytes = Vec::new();
        for s in samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        let mono = decode_to_mono_f32(&bytes, 2, SampleFormat::F32);
        assert_eq!(mono.len(), 3);
        assert!((mono[0] - 0.0).abs() < 1e-6);
        assert!((mono[1] - 1.0).abs() < 1e-6);
        assert!((mono[2] - 0.2).abs() < 1e-6);
    }

    #[test]
    fn downmixes_i16_i24_and_i32_pcm() {
        // Stereo i16: +16384 and 0 -> +0.25
        let mut b16 = Vec::new();
        b16.extend_from_slice(&16384i16.to_le_bytes());
        b16.extend_from_slice(&0i16.to_le_bytes());
        let m16 = decode_to_mono_f32(&b16, 2, SampleFormat::I16);
        assert_eq!(m16.len(), 1);
        assert!((m16[0] - 0.25).abs() < 1e-4);

        // Mono i24: -4194304 (-0.5) = 0xC00000 -> LE [0x00, 0x00, 0xC0]
        let m24 = decode_to_mono_f32(&[0x00, 0x00, 0xC0], 1, SampleFormat::I24);
        assert_eq!(m24.len(), 1);
        assert!((m24[0] + 0.5).abs() < 1e-4);

        // Mono i32: +1073741824 (+0.5)
        let b32 = 1_073_741_824i32.to_le_bytes();
        let m32 = decode_to_mono_f32(&b32, 1, SampleFormat::I32);
        assert_eq!(m32.len(), 1);
        assert!((m32[0] - 0.5).abs() < 1e-4);
    }

    #[test]
    fn resamples_48khz_and_44100hz_to_16khz() {
        // 48 kHz -> 16 kHz across 4 chunks (total 4800 samples = 100 ms -> 1600 samples)
        let mut r48 = LinearResampler::new(48_000);
        let mut out48 = Vec::new();
        for c in 0..4 {
            let chunk: Vec<f32> = (0..1200)
                .map(|i| {
                    let t = (c * 1200 + i) as f32 / 48_000.0;
                    (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.5
                })
                .collect();
            r48.push(&chunk, &mut out48);
        }
        assert_eq!(out48.len(), 1600);
        let peak = out48.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
        assert!(peak > 15_000 && peak < 17_000, "unexpected peak: {peak}");

        // 44.1 kHz -> 16 kHz across 10 chunks (total 44100 samples = 1 s -> ~16000 samples)
        let mut r44 = LinearResampler::new(44_100);
        let mut out44 = Vec::new();
        for _ in 0..10 {
            r44.push(&vec![0.25f32; 4410], &mut out44);
        }
        assert!((out44.len() as isize - 16_000).abs() <= 2, "len={}", out44.len());
        assert!((out44[100] as i32 - 8192).abs() <= 2);
    }

    #[test]
    fn encodes_pcm16_as_little_endian_base64() {
        let encoded = encode_pcm16_base64(&[0x0102, -1]);
        let decoded = STANDARD.decode(encoded).unwrap();
        assert_eq!(decoded, vec![0x02, 0x01, 0xff, 0xff]);
    }
}

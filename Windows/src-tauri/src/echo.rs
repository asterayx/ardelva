//! 回声消除：用外放开会时，对方的声音从扬声器出来又被麦克风录进去，会被记成「我」说的。
//! 这里用 WebRTC AEC3（sonora，纯 Rust 移植，不用编译 C++）：电脑播放的声音（WASAPI 环回那一路）
//! 就是扬声器的参考信号，把它从麦克风里减掉。两路都在 16 kHz 单声道上做，每帧 10 ms。
//!
//! 两路声音来自不同的线程，到达顺序不保证：麦克风的帧先排队，等参考信号送到同一时刻（或者等了
//! 250 ms 还没有，比如电脑没在放声音时环回不出数据）再处理，保证 AEC 先看到扬声器放了什么。

use std::{collections::VecDeque, sync::Mutex};

use sonora::{config::EchoCanceller as AecConfig, AudioProcessing, Config, StreamConfig};

use crate::recorder::SAMPLE_RATE;

const FRAME: usize = (SAMPLE_RATE / 100) as usize;
const FRAME_MS: i64 = 10;
/// 参考信号最多等多久
const MAX_WAIT_MS: i64 = 250;

struct State {
    apm: AudioProcessing,
    /// 参考信号送到了哪一刻（毫秒时间戳，这一刻之前的扬声器声音 AEC 都见过了）
    render_until: i64,
    render_buf: Vec<f32>,
    render_ts: i64,
    capture_buf: Vec<f32>,
    capture_ts: i64,
    /// 等参考信号的麦克风帧：(这一帧开始的时间, 样本)
    waiting: VecDeque<(i64, Vec<f32>)>,
}

pub struct EchoCanceller {
    state: Mutex<State>,
}

impl EchoCanceller {
    pub fn new() -> Self {
        let config = Config {
            echo_canceller: Some(AecConfig::default()),
            ..Default::default()
        };
        let apm = AudioProcessing::builder()
            .config(config)
            .capture_config(StreamConfig::new(SAMPLE_RATE, 1))
            .render_config(StreamConfig::new(SAMPLE_RATE, 1))
            .build();
        EchoCanceller {
            state: Mutex::new(State {
                apm,
                render_until: 0,
                render_buf: Vec::new(),
                render_ts: 0,
                capture_buf: Vec::new(),
                capture_ts: 0,
                waiting: VecDeque::new(),
            }),
        }
    }

    /// 送进电脑播放的声音（16 kHz），`ts` 是第一个样本的时间
    pub fn render(&self, samples: &[f32], ts: i64) {
        let mut s = self.state.lock().unwrap();
        if s.render_buf.is_empty() {
            s.render_ts = ts;
        }
        s.render_buf.extend_from_slice(samples);
        while s.render_buf.len() >= FRAME {
            let frame: Vec<f32> = s.render_buf.drain(..FRAME).collect();
            let mut out = vec![0f32; FRAME];
            let _ = s.apm.process_render_f32(&[&frame], &mut [&mut out]);
            s.render_ts += FRAME_MS;
            s.render_until = s.render_until.max(s.render_ts);
        }
    }

    /// 送进麦克风的声音（16 kHz），返回已经消掉回声的样本（可能是之前排队的）和它们开始的时间。
    /// `now` 是当前时间，用来判断参考信号是不是等不来了
    pub fn capture(&self, samples: &[f32], ts: i64, now: i64) -> (Vec<f32>, Option<i64>) {
        let mut s = self.state.lock().unwrap();
        if s.capture_buf.is_empty() {
            s.capture_ts = ts;
        }
        s.capture_buf.extend_from_slice(samples);
        while s.capture_buf.len() >= FRAME {
            let frame: Vec<f32> = s.capture_buf.drain(..FRAME).collect();
            let t = s.capture_ts;
            s.waiting.push_back((t, frame));
            s.capture_ts += FRAME_MS;
        }
        let until = s.render_until;
        Self::drain(&mut s, |t| t + FRAME_MS <= until || now - t > MAX_WAIT_MS)
    }

    /// 停止录音：剩下排队的全部处理掉
    pub fn flush(&self) -> (Vec<f32>, Option<i64>) {
        let mut s = self.state.lock().unwrap();
        Self::drain(&mut s, |_| true)
    }

    fn drain(s: &mut State, ready: impl Fn(i64) -> bool) -> (Vec<f32>, Option<i64>) {
        let mut out = Vec::new();
        let mut first = None;
        while let Some((t, _)) = s.waiting.front() {
            if !ready(*t) {
                break;
            }
            let (t, frame) = s.waiting.pop_front().unwrap();
            first.get_or_insert(t);
            let mut dest = vec![0f32; FRAME];
            if s.apm
                .process_capture_f32(&[&frame], &mut [&mut dest])
                .is_err()
            {
                dest = frame;
            }
            out.extend_from_slice(&dest);
        }
        (out, first)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn energy(x: &[f32]) -> f32 {
        x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32
    }

    /// 合成的外放回声：扬声器放一段噪声，麦克风录到延迟 40 ms、衰减过的同一段；处理后回声大幅减弱
    #[test]
    fn removes_synthetic_echo() {
        let aec = EchoCanceller::new();
        let n = SAMPLE_RATE as usize * 6;
        let mut seed = 12345u32;
        let far: Vec<f32> = (0..n)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 0.4
            })
            .collect();
        let delay = 40 * SAMPLE_RATE as usize / 1000;
        let near: Vec<f32> = (0..n)
            .map(|i| {
                if i >= delay {
                    far[i - delay] * 0.5
                } else {
                    0.0
                }
            })
            .collect();
        let mut out = Vec::new();
        for (k, (r, c)) in far
            .chunks(FRAME * 2)
            .zip(near.chunks(FRAME * 2))
            .enumerate()
        {
            let ts = k as i64 * 20;
            aec.render(r, ts);
            let (o, _) = aec.capture(c, ts, ts);
            out.extend(o);
        }
        out.extend(aec.flush().0);
        assert!(out.len() >= n - FRAME * 2);
        // 前 2 秒在收敛，看最后 2 秒
        let tail = n - 2 * SAMPLE_RATE as usize;
        let before = energy(&near[tail..]);
        let after = energy(&out[tail..out.len().min(n)]);
        assert!(
            after < before * 0.1,
            "回声只减到了 {:.1}%",
            after / before * 100.0
        );
    }

    /// 参考信号一直不来（电脑没在放声音）：麦克风的声音最多等 250 ms 就照常输出
    #[test]
    fn does_not_wait_forever_for_reference() {
        let aec = EchoCanceller::new();
        let (o, _) = aec.capture(&vec![0.1; FRAME * 5], 0, 0);
        assert!(o.is_empty());
        let (o, first) = aec.capture(&vec![0.1; FRAME], 50, 1000);
        assert_eq!(o.len(), FRAME * 6);
        assert_eq!(first, Some(0));
    }
}

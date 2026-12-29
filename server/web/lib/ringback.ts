// 回铃音：打给对方、对方还没接时自己听到的「嘟——嘟——」。
// 国内电话的节奏：450 Hz，响 1 秒、停 4 秒；App 在 Ardelva/Cloud/RingbackTone.swift 里用同样的数值
const FREQUENCY = 450, ON = 1, CYCLE = 5, LEVEL = 0.2, FADE = 0.02;

/** 开始响，返回停止的函数。没有声音设备、浏览器不让播放时不报错 */
export function startRingback(): () => void {
  if (typeof AudioContext === "undefined") return () => undefined;
  let ctx: AudioContext;
  try { ctx = new AudioContext(); } catch { return () => undefined; }
  const beep = () => {
    if (ctx.state === "closed") return;
    const at = ctx.currentTime + 0.05;
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = FREQUENCY;
    // 两头渐变，不然会有「啪」的一声
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(LEVEL, at + FADE);
    gain.gain.setValueAtTime(LEVEL, at + ON - FADE);
    gain.gain.linearRampToValueAtTime(0, at + ON);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + ON);
  };
  void ctx.resume().catch(() => undefined);
  beep();
  const timer = setInterval(beep, CYCLE * 1000);
  return () => {
    clearInterval(timer);
    void ctx.close().catch(() => undefined);
  };
}

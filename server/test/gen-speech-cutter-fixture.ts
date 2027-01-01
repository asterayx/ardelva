// 生成 test/fixtures/speech-cutter.json（改了切段规则后运行：npx tsx test/gen-speech-cutter-fixture.ts，再确认 Swift 版也一样）
import { writeFileSync } from "node:fs";
import { SpeechCutter } from "../src/speech-cutter";
type Case = { name: string; frameMs: number; runs: [number, number][]; starts?: number[]; ends?: number[]; cuts?: number[] };
const sec = (s: number, f: number) => Math.round(s * 1000 / f);
const talk = (f: number, s: number) => [2000, sec(s, f)] as [number, number];
// 不停地说：音量一高一低（每 100 ms 换一次，说话本来就有起伏），中间没有安静下来
const fluent = (f: number, s: number): [number, number][] => { const out: [number, number][] = []; const n = Math.max(1, sec(0.1, f)); for (let t = 0; t < s * 10; t++) out.push([t % 2 ? 600 : 2500, n]); return out; };
const hush = (f: number, s: number, lvl = 30) => [lvl, sec(s, f)] as [number, number];
// 说话里夹着词间的小停顿（60 ms）
const words = (f: number, s: number): [number, number][] => { const out: [number, number][] = []; for (let t = 0; t < s; t += 1) { out.push([2000, sec(0.94, f)]); out.push([40, Math.max(1, sec(0.06, f))]); } return out; };
const cases: Case[] = [];
for (const f of [20, 100]) {
  cases.push({ name: `${f}ms：一直安静，每 15 秒切一次`, frameMs: f, runs: [hush(f, 47)] });
  cases.push({ name: `${f}ms：说 10 秒停 1 秒说 10 秒停 1 秒：满 15 秒后的第一个停顿处切`, frameMs: f, runs: [talk(f, 10), hush(f, 1), talk(f, 10), hush(f, 1), talk(f, 3)] });
  cases.push({ name: `${f}ms：不停地说（音量有起伏）：连续 65 秒不被噪声底误截断，满 30 秒切`, frameMs: f, runs: fluent(f, 65) });
  cases.push({ name: `${f}ms：连续稳定讲话 25 秒后停顿 1 秒：说话期间不误触发结束`, frameMs: f, runs: [hush(f, 1), talk(f, 25), hush(f, 1)] });
  cases.push({ name: `${f}ms：词和词之间有小停顿：过了 27 秒在小停顿处切`, frameMs: f, runs: words(f, 62) });
  cases.push({ name: `${f}ms：环境噪声变大（噪声底跟上），说话照样认得出`, frameMs: f, runs: [hush(f, 3, 30), hush(f, 20, 400), [6000, sec(8, f)], hush(f, 2, 400), [6000, sec(8, f)], hush(f, 2, 400)] });
  if (f === 20) cases.push({ name: `${f}ms：咔哒一声（20 ms）不算开始说话`, frameMs: f, runs: [hush(f, 2), [3000, 1], hush(f, 2)] });
}
for (const c of cases) {
  const k = new SpeechCutter({ frameMs: c.frameMs });
  c.starts = []; c.ends = []; c.cuts = [];
  let i = 0;
  for (const [lvl, n] of c.runs) for (let j = 0; j < n; j++, i++) {
    const s = k.push(lvl);
    if (s.started) c.starts.push(i);
    if (s.ended) c.ends.push(i);
    if (s.cut) c.cuts.push(i);
  }
}
writeFileSync("test/fixtures/speech-cutter.json", JSON.stringify({ note: "会议录音切段的对照用例（src/speech-cutter.ts 和 Ardelva/Notes/SpeechCutter.swift 都要得出一样的结果）。runs：[音量, 帧数]…；starts / ends / cuts：开始说话、一句说完、切段的帧号（从 0 数）", cases }, null, 1) + "\n");
console.log(cases.map((c) => `${c.name} cuts=${c.cuts!.map((x) => (x + 1) * c.frameMs / 1000).join(",")} ends=${c.ends!.length}`).join("\n"));

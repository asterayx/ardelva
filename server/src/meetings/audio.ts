// 导入的会议录音切段：在沙盒里用 ffmpeg 转成 16 kHz 单声道 mp3，每 30 秒一段（和 App 录音的分段一样长，转写稿的时间点一样细）。
// 原文件可能有几百 MB：从 R2 按 8 MB 分块读出来写进沙盒，在沙盒里拼回去；切好的段一段段读回来存进 R2，Worker 内存里不放整个文件。
import type { SandboxHandle } from "../tools/sandbox";
import type { AudioSegment } from "./index";

const PART = 8 * 1024 * 1024;
export const SEGMENT_SECONDS = 30;

const SCRIPT = `
import json, os, subprocess, glob, shutil
job = json.load(open(os.environ["JOB"]))
d = job["dir"]
src = os.path.join(d, "src." + job["ext"])
with open(src, "wb") as out:
    for p in sorted(glob.glob(os.path.join(d, "part-*"))):
        with open(p, "rb") as f:
            shutil.copyfileobj(f, out)
        os.remove(p)
if not shutil.which("ffmpeg"):
    raise SystemExit("沙盒里没有 ffmpeg")
seg = os.path.join(d, "seg")
os.makedirs(seg, exist_ok=True)
r = subprocess.run([
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-ac", "1", "-ar", "16000",
    "-c:a", "libmp3lame", "-b:a", "32k", "-f", "segment", "-segment_time", str(job["seconds"]), "-reset_timestamps", "1",
    "-segment_list", os.path.join(d, "list.csv"), "-segment_list_type", "csv", os.path.join(seg, "%05d.mp3"),
], capture_output=True, text=True)
if r.returncode != 0:
    raise SystemExit("读不出这个音频：" + (r.stderr.strip().splitlines() or ["ffmpeg 失败"])[-1][:200])
os.remove(src)
out = []
for line in open(os.path.join(d, "list.csv")):
    parts = line.strip().split(",")
    if len(parts) < 3:
        continue
    name, start, end = parts[0], float(parts[1]), float(parts[2])
    path = os.path.join(seg, os.path.basename(name))
    if os.path.getsize(path) < 1024 or end - start < 0.3:
        continue
    out.append({"path": path, "ms": round(start * 1000), "duration": round((end - start) * 1000)})
json.dump({"segments": out}, open(os.path.join(d, "result.json"), "w"))
`;

export interface SplitDeps {
  box: SandboxHandle;
  bucket: R2Bucket;
  newId(): string;
  recordSandbox?(r: { start: number; prepMs: number; cold?: boolean; ok: boolean; status: number; error: string | null; bytesIn: number; bytesOut: number }): void;
}

export async function splitAudioInSandbox(d: SplitDeps, src: { key: string; name: string; size: number }, outPrefix: string, signal: AbortSignal): Promise<AudioSegment[]> {
  const runId = `audio-${d.newId().replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
  const dir = `/workspace/.att/${runId}`;
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(src.name)?.[1] ?? "bin").toLowerCase();
  const stat = { start: Date.now(), prepMs: 0, cold: undefined as boolean | undefined, ok: false, status: 0, error: null as string | null, bytesIn: 0, bytesOut: src.size };
  try {
    stat.cold = (await d.box.prepare()) ?? undefined;
    stat.prepMs = Date.now() - stat.start;
    for (let off = 0, i = 0; off < src.size; off += PART, i++) {
      if (signal.aborted) throw new Error("已取消");
      const obj = await d.bucket.get(src.key, { range: { offset: off, length: Math.min(PART, src.size - off) } });
      if (!obj) throw new Error("音频文件不见了");
      await d.box.writeFile(`${dir}/part-${String(i).padStart(5, "0")}`, new Uint8Array(await obj.arrayBuffer()));
    }
    await d.box.writeFile(`${dir}/job.json`, new TextEncoder().encode(JSON.stringify({ dir, ext, seconds: SEGMENT_SECONDS })));
    // 两小时的录音转码大约一两分钟，留足余量
    const timeout = Math.min(1800, 120 + Math.ceil(src.size / (1024 * 1024)) * 6);
    const r = await d.box.runPython(runId, `import os\nos.environ["JOB"] = ${JSON.stringify(`${dir}/job.json`)}\n${SCRIPT}`, timeout);
    stat.status = r.timedOut ? 504 : r.exitCode === 0 ? 200 : 500;
    if (r.exitCode !== 0) {
      const last = r.stderr.trim().split("\n").pop() ?? "";
      throw new Error(r.timedOut ? "切分音频超时" : last || `切分音频失败（退出码 ${r.exitCode}）`);
    }
    const res = JSON.parse(new TextDecoder().decode(await d.box.readFile(`${dir}/result.json`))) as { segments: { path: string; ms: number; duration: number }[] };
    const out: AudioSegment[] = [];
    for (const [i, s] of res.segments.entries()) {
      const data = await d.box.readFile(s.path);
      const key = `${outPrefix}${String(i).padStart(5, "0")}`;
      await d.bucket.put(key, data, { httpMetadata: { contentType: "audio/mpeg" } });
      stat.bytesIn += data.byteLength;
      out.push({ key, ms: s.ms, duration: s.duration, type: "audio/mpeg" });
    }
    stat.ok = true;
    return out;
  } catch (e) {
    stat.error ??= (e instanceof Error ? e.message : String(e)).slice(0, 300);
    throw e;
  } finally {
    d.recordSandbox?.(stat);
    await d.box.runPython(`${runId}-rm`, `import shutil\nshutil.rmtree(${JSON.stringify(dir)}, ignore_errors=True)`, 60).catch(() => undefined);
  }
}

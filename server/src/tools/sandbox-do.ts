// run_python 的沙箱：一个 Durable Object 管一个 Cloudflare Container（每个对话一个，见 sandboxName）。
// @cloudflare/sandbox 1.x 不再提供 Sandbox 基类，容器的启动 / 执行用平台自带的 this.ctx.container，
// 文件读写用 SDK 的 Files（需要镜像里有 /usr/local/bin/sandbox-shim，见 sandbox/Dockerfile）。
// 单独放一个文件：这里引用了 cloudflare:workers，Node 单元测试只加载 sandbox.ts。
import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import { WORKDIR, INPUT_DIR, OUTPUT_DIR, type RunResult, type SandboxEntry, type SandboxHandle } from "./sandbox";

/// 无操作多久后回收容器（容器的磁盘是临时的，回收后 /workspace 里的文件全部清空）
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const RUNS_DIR = `${WORKDIR}/.runs`;
/// stdout 读开头、stderr 读结尾，避免超长输出撑爆 Durable Object 内存
const STDOUT_BYTES = 64 * 1024;
const STDERR_BYTES = 16 * 1024;
const MAX_LIST = 500;
const WRITE_CHUNK = 64 * 1024;

/// exec 不继承 start() 的环境变量，每次都显式传
const EXEC_ENV: Record<string, string> = {
  PATH: "/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: WORKDIR,
  LANG: "C.UTF-8",
  PYTHONIOENCODING: "utf-8",
  PYTHONDONTWRITEBYTECODE: "1",
  MPLBACKEND: "Agg",
  MPLCONFIGDIR: "/opt/mplconfig",
  // 镜像里 Playwright 的浏览器装在这里（sandbox/Dockerfile）；不给的话技能里的 render.py 找不到浏览器
  PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-browsers",
};

// $0 = 超时秒数，$1 = 代码文件，$2 = 输出文件前缀。后台启动后记下 pid，取消时用它终止；
// timeout 到时先发 TERM，5 秒后还没退出就 KILL。退出码 124 / 137 表示超时
const RUN_SCRIPT = `timeout -k 5 "$0" python3 -u "$1" >"$2.out" 2>"$2.err" </dev/null &
echo $! >"$2.pid"
wait $!`;

export class Sandbox extends DurableObject<Env> implements SandboxHandle {
  private readonly runs = new Map<string, AbortController>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const c = ctx.container;
    // 每个 Durable Object 实例都要自己设置超时，不会继承
    if (c?.running) void ctx.blockConcurrencyWhile(() => c.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
  }

  async prepare(): Promise<boolean> {
    const cold = !this.ctx.container?.running;
    const files = await this.files();
    await files.mkdir(INPUT_DIR, { recursive: true });
    await files.mkdir(OUTPUT_DIR, { recursive: true });
    await files.mkdir(RUNS_DIR, { recursive: true });
    return cold;
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    const p = checkPath(path);
    const files = await this.files();
    // 上级目录不存在时先建好（附件处理用 /workspace/.att/<任务>/ 这样的临时目录）
    const dir = p.slice(0, p.lastIndexOf("/"));
    if (dir && dir !== WORKDIR) await files.mkdir(dir, { recursive: true });
    // 分块写入：整块数据一次塞进 stdin 时，本机（wrangler dev / 私有化部署）的容器在几 MB 的文件上会卡住
    let off = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (off >= data.byteLength) { c.close(); return; }
        c.enqueue(data.slice(off, off + WRITE_CHUNK));
        off += WRITE_CHUNK;
      },
    });
    await files.writeFile(p, stream);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await (await this.files()).readFile(checkPath(path));
    return new Uint8Array(await res.arrayBuffer());
  }

  async listFiles(dir: string): Promise<SandboxEntry[]> {
    const files = await this.files();
    const root = checkPath(dir);
    const out: SandboxEntry[] = [];
    const walk = async (rel: string, depth: number) => {
      let entries;
      try {
        entries = await files.readDirectory(rel ? `${root}/${rel}` : root);
      } catch (e) {
        if (SandboxFileError.is(e) && (e.code === "ENOENT" || e.code === "ENOTDIR")) return;
        throw e;
      }
      for (const ent of entries) {
        if (out.length >= MAX_LIST) return;
        const path = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.type === "directory" && depth < 4) await walk(path, depth + 1);
        else if (ent.type === "file") {
          const st = await files.stat(`${root}/${path}`);
          out.push({ path, size: Number(st.size), mtime: st.modifiedAt.getTime() });
        }
      }
    };
    await walk("", 0);
    return out;
  }

  async runPython(runId: string, code: string, timeoutSec: number): Promise<RunResult> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) throw new Error("runId 无效");
    const files = await this.files();
    const container = this.container();
    const base = `${RUNS_DIR}/${runId}`;
    await files.mkdir(RUNS_DIR, { recursive: true });
    await files.writeFile(`${base}.py`, code);

    // 兜底：timeout 命令本身没能结束进程时，超过时限 20 秒后直接中止 exec
    const ac = new AbortController();
    this.runs.set(runId, ac);
    const timer = setTimeout(() => ac.abort(new Error("timeout")), (timeoutSec + 20) * 1000);
    const started = Date.now();
    let exitCode = -1;
    try {
      const proc = await container.exec(["sh", "-c", RUN_SCRIPT, String(timeoutSec), `${base}.py`, base], {
        cwd: WORKDIR, env: EXEC_ENV, signal: ac.signal, stdout: "ignore", stderr: "ignore",
      });
      exitCode = await proc.exitCode;
    } catch {
      exitCode = 137;
    } finally {
      clearTimeout(timer);
      this.runs.delete(runId);
    }
    const durationMs = Date.now() - started;

    const [stdout, stderr, sizes] = await Promise.all([
      this.sh(`head -c ${STDOUT_BYTES} "$0.out" 2>/dev/null`, base),
      this.sh(`tail -c ${STDERR_BYTES} "$0.err" 2>/dev/null`, base),
      this.sh(`stat -c %s "$0.out" "$0.err" 2>/dev/null`, base),
    ]);
    const [outBytes, errBytes] = sizes.split(/\s+/).map((n) => Number(n) || 0);
    await this.sh(`rm -f "$0.py" "$0.out" "$0.err" "$0.pid"`, base).catch(() => undefined);
    const timedOut = (exitCode === 124 || exitCode === 137) && durationMs >= timeoutSec * 1000;
    return { exitCode, stdout, stderr, stdoutBytes: outBytes ?? 0, stderrBytes: errBytes ?? 0, timedOut, durationMs };
  }

  async abort(runId: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(runId) || !this.runs.has(runId)) return;
    await this.sh(`kill -TERM "$(cat "$0.pid")" 2>/dev/null`, `${RUNS_DIR}/${runId}`).catch(() => undefined);
    // 进程 10 秒内没退出就直接中止 exec
    const ac = this.runs.get(runId);
    setTimeout(() => ac?.abort(new Error("cancelled")), 10_000);
  }

  // MARK: 内部

  private container(): Container {
    const c = this.ctx.container;
    if (!c) throw new Error("容器未启用（wrangler.jsonc 的 containers 配置缺失，或本地开发时关闭了 dev.enable_containers）");
    if (!c.running) {
      c.start({ image: c.images.sandbox, instance: "basic", enableInternet: false });
      // 返回的 Promise 不必等：设置失败不影响本次执行
      c.setInactivityTimeout(INACTIVITY_TIMEOUT_MS).catch((e) => console.error("sandbox setInactivityTimeout", e));
    }
    return c;
  }

  private async files(): Promise<Files> {
    return new Files(this.container());
  }

  /// 运行一条短命令，返回 stdout 文本；$0 是 arg
  private async sh(script: string, arg: string): Promise<string> {
    const proc = await this.container().exec(["sh", "-c", script, arg], { cwd: WORKDIR, env: EXEC_ENV });
    const out = await proc.output();
    return new TextDecoder().decode(out.stdout);
  }
}

/// 只允许 /workspace 下的绝对路径
function checkPath(p: string): string {
  if (typeof p !== "string" || !p.startsWith(`${WORKDIR}/`) && p !== WORKDIR || p.split("/").includes("..") || p.includes("\0")) {
    throw new Error(`路径不允许：${p}`);
  }
  return p;
}

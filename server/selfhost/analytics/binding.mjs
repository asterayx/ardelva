import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const defaultScript = fileURLToPath(new URL("./worker.py", import.meta.url));

// The supervisor has no database connection. Every request gets a fresh
// address space, file descriptors and rlimits without reimporting Python.
function supervisor(state, pool, { script, Response, fail }) {
  const proc = spawn("python3", ["-B", "-S", script, state], {
    detached: true,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
  });
  proc.stderr.resume();
  proc.stdin.on("error", () => {});

  let dead = false;
  function retire() {
    dead = true;
    pool.delete(worker);
  }
  proc.once("error", retire);
  proc.once("close", retire);
  const stop = () => {
    if (dead || !proc.pid) return;
    dead = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  };
  function run(input, signal, remaining) {
    if (dead || proc.exitCode !== null || proc.signalCode !== null) return fail("RESOURCE_LIMIT");
    return new Promise((resolve) => {
      let bytes = 0;
      const chunks = [];
      const closed = () => finish(fail("RESOURCE_LIMIT"));
      const cancel = () => {
        stop();
        finish(fail("TIMEOUT"));
      };
      const timer = setTimeout(cancel, remaining);
      function finish(response) {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        proc.removeListener("close", closed);
        proc.removeListener("error", closed);
        proc.stdout.removeListener("data", receive);
        resolve(response);
      }
      function receive(chunk) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024 + 1) {
          stop();
          finish(fail("OUTPUT_LIMIT"));
          return;
        }
        chunks.push(chunk);
        if (chunk.at(-1) === 10) finish(new Response(Buffer.concat(chunks)));
      }
      proc.once("close", closed);
      proc.once("error", closed);
      signal.addEventListener("abort", cancel, { once: true });
      proc.stdout.on("data", receive);
      proc.stdin.write(input + "\n");
    });
  }
  const worker = {
    stop,
    run,
    get dead() {
      return dead;
    },
  };
  pool.add(worker);
  return worker;
}

// The host supplies its Response implementation and a trusted script path.
export function analyticsBinding(state, { Response = globalThis.Response, script = defaultScript } = {}) {
  const fail = (error) => Response.json({ error });
  const idle = [];
  const queue = [];
  let active = 0;
  const pool = new Set();
  let stopped = false;
  const binding = async (request) => {
    const start = Date.now();
    const input = await request.text();
    if (input.length > 65536 || /[\r\n]/.test(input)) return fail("QUERY_LIMIT");
    if (stopped) return fail("RESOURCE_LIMIT");
    if (active >= 4) {
      if (queue.length >= 20) return fail("BUSY");
      await new Promise((resolve) => queue.push(resolve));
    } else active++;
    try {
      if (stopped) return fail("RESOURCE_LIMIT");
      const remaining = 15000 - (Date.now() - start);
      if (remaining <= 0 || request.signal.aborted) return fail("TIMEOUT");
      while (idle.at(-1)?.dead) idle.pop();
      const worker = idle.pop() ?? supervisor(state, pool, { script, Response, fail });
      const response = await worker.run(input, request.signal, remaining);
      if (!worker.dead) idle.push(worker);
      if (Date.now() - start > 1000) console.warn("Slow analytics request (ms)", Date.now() - start);
      return response;
    } finally {
      if (queue.length) queue.shift()();
      else active--;
    }
  };
  binding.stop = () => {
    stopped = true;
    for (const worker of pool) worker.stop();
    idle.length = 0;
    for (const resume of queue.splice(0)) resume();
  };
  return binding;
}

// Only the private Miniflare service can reach this adapter. No host directories,
// API credentials, Docker socket or network interfaces enter the code container.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Response } from "miniflare";

const helper = readFileSync(new URL("./sandbox_worker.py", import.meta.url), "utf8");
const maxBytes = 32 * 1024 * 1024;
const idleMs = 600_000;
// VFS copies the full image for each new container. Keep cold starts separate
// from the execution deadline, which starts only once Python is running.
const coldStartMs = 300_000;

export function sandboxBinding(image, socket, binary = "docker") {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || !socket?.startsWith("unix:///"))
    throw new Error("Expected an inspected local sandbox image and Unix Docker socket");
  const session = process.env.SELFHOST_SANDBOX_SESSION || randomUUID();
  const pool = new Map();
  let stopped = false;

  function docker(args, input, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        binary,
        ["--host", socket, ...args],
        {
          encoding: "buffer",
          timeout,
          maxBuffer: maxBytes,
          killSignal: "SIGKILL",
        },
        (err, stdout) => {
          if (!err) return resolve(stdout);
          console.warn("Docker sandbox", args[0], err.code);
          reject(new Error("Docker sandbox operation failed"));
        },
      );
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  }

  async function retire(box) {
    clearTimeout(box.timer);
    if (pool.get(box.key) === box) pool.delete(box.key);
    try {
      await box.ready;
      await docker(["rm", "-f", box.id]);
    } catch {
      /* --rm and the PID 1 deadline also bound lifetime */
    }
  }

  function create(key) {
    if (pool.size >= 8) throw new Error("Sandbox capacity reached");
    const box = { key, id: "ardelva-" + randomUUID(), runs: new Set(), active: 0 };
    box.ready = docker([
      "run",
      "--detach",
      "--rm",
      "--name",
      box.id,
      "--pull=never",
      "--label",
      "ardelva.session=" + session,
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--user=65534:65534",
      "--pids-limit=128",
      "--memory=1024m",
      "--cpus=1",
      "--tmpfs=/workspace:rw,nosuid,nodev,size=512m,mode=1777",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=256m,mode=1777",
      "--workdir=/workspace",
      "--env=HOME=/workspace",
      "--env=MPLCONFIGDIR=/tmp/mplconfig",
      "--env=PYTHONDONTWRITEBYTECODE=1",
      "--env=PYTHONIOENCODING=utf-8",
      "--entrypoint=/bin/sleep",
      image,
      "3600",
    ], undefined, coldStartMs);
    pool.set(key, box);
    return box;
  }

  async function binding(request) {
    const key = request.headers.get("box");
    const op = new URL(request.url).pathname.slice(1);
    const id = request.headers.get("run") || "";
    if (
      stopped ||
      !/^[0-9a-f]{64}$/.test(key ?? "") ||
      !["prepare", "write", "read", "list", "run", "abort"].includes(op) ||
      (["abort", "run"].includes(op) && !/^[A-Za-z0-9-]{1,64}$/.test(id))
    )
      return new Response(null, { status: 400 });
    const old = pool.get(key);
    if (op === "abort") {
      if (old?.runs.has(id)) await retire(old);
      return Response.json(null);
    }
    const seconds = Number(request.headers.get("seconds") || 60);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300)
      return new Response(null, { status: 400 });
    let path;
    try {
      path = decodeURIComponent(request.headers.get("file") || "/workspace");
    } catch {
      return new Response(null, { status: 400 });
    }
    if (
      !(path === "/workspace" || path.startsWith("/workspace/")) ||
      path.includes("\0") ||
      path.split("/").includes("..")
    )
      return new Response(null, { status: 400 });
    if (!old && op !== "prepare") return new Response(null, { status: 410 });
    if (!old && pool.size >= 8) return new Response(null, { status: 503 });
    const box = old ?? create(key);
    box.active++;
    clearTimeout(box.timer);
    if (op === "run") box.runs.add(id);
    try {
      await box.ready;
      const data = Buffer.from(await request.arrayBuffer());
      if (data.length > maxBytes) return new Response(null, { status: 413 });
      const result = await docker(
        ["exec", "-i", box.id, "python3", "-I", "-c", helper, op, path, String(seconds)],
        data,
        (seconds + 15) * 1000,
      );
      if (op === "prepare") return Response.json(!old);
      if (op === "read") return new Response(result);
      if (op === "run" && JSON.parse(result).timedOut) await retire(box);
      return new Response(result);
    } catch {
      if (pool.get(key) === box) await retire(box);
      return new Response(null, { status: 502 });
    } finally {
      if (op === "run") box.runs.delete(id);
      if (!--box.active && pool.get(key) === box)
        box.timer = setTimeout(() => void retire(box), idleMs).unref();
    }
  }
  binding.stop = async () => {
    stopped = true;
    await Promise.all([...pool.values()].map(retire));
  };
  return binding;
}

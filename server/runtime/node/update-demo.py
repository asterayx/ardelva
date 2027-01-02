#!/usr/bin/env python3
"""Update only the app of an existing local Ardelva Compose deployment."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

REPO = "https://github.com/asterayx/ardelva.git"
DEMO = "https://api.github.com/repos/asterayx/ardelva/actions/workflows/demo.yml/runs"
VERSION = 'require("/app/client/version.json").hash'
PROBE = """
(async () => {
  const origin = "http://127.0.0.1:" + (process.env.PORT || 8787);
  for (const [path, field, expected] of [
    ["/api/health", "ok", true], ["/version.json", "hash", process.argv[1]]
  ]) {
    const response = await fetch(origin + path, {signal: AbortSignal.timeout(10000)});
    if (!response.ok || (await response.json())[field] !== expected) process.exit(1);
  }
})().catch(() => process.exit(1));
"""


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, stdin=subprocess.DEVNULL, **kwargs)


def output(*args, **kwargs):
    return run(*args, stdout=subprocess.PIPE, text=True, **kwargs).stdout.strip()


def revision(value):
    require(isinstance(value, str) and re.fullmatch("[0-9a-f]{40}", value), "无法确认完整版本号")
    return value


def latest():
    target = revision(output("git", "ls-remote", "--exit-code", REPO, "refs/heads/demo",
                             timeout=60).split("\t")[0])
    # VPS-only commits pass the demo workflow without publishing a Worker.
    url = DEMO + "?branch=demo&event=push&per_page=1&head_sha=" + target
    runs = json.loads(output("curl", "-qfsS", "--max-time", "25", url))["workflow_runs"]
    require(runs and runs[0]["head_sha"] == target and runs[0]["conclusion"] == "success",
            "当前 demo 提交尚未通过 GitHub 的 demo 工作流，请稍后再试")
    return target


def build(old, target, tag):
    # Only the checked-out source is mounted. No server credentials, data, or Docker socket.
    with tempfile.TemporaryDirectory(prefix="ardelva-build-") as tmp:
        run("git", "clone", "--quiet", "--no-checkout", "--filter=blob:none", "--single-branch",
            "--branch", "demo", "--no-tags", REPO, tmp)
        git = ["git", "-C", tmp]
        require(output(*git, "rev-parse", "HEAD") == target, "demo 已变化，请重试")
        require(subprocess.call([*git, "merge-base", "--is-ancestor", old, target]) == 0,
                "当前版本不在 demo 历史中，拒绝降级或覆盖分叉版本")
        # Checking out a pathspec in a partial clone fetches each missing blob
        # separately. A sparse branch checkout batches the server files.
        run(*git, "sparse-checkout", "set", "--cone", "server")
        run(*git, "checkout", "--quiet", "demo")
        server = Path(tmp) / "server"
        run("docker", "run", "--rm", "--user", f"{os.getuid()}:{os.getgid()}",
            "--mount", f"type=bind,src={server},dst=/src", "-w", "/src", "-e", "HOME=/tmp",
            "-e", "BUILD_HASH=" + target, "node:24-bookworm-slim", "sh", "-ec",
            "npm ci --no-audit --no-fund && npm run vps:build")
        run("docker", "build", "-f", "runtime/node/Dockerfile", "-t", tag, ".", cwd=server)
    require(output("docker", "run", "--rm", "--network", "none", "--entrypoint", "node",
                   tag, "-p", VERSION) == target, "构建版本不一致")


def inspect(container):
    return json.loads(output("docker", "inspect", "--type", "container", container))[0]


def mounts(info):
    return {m["Destination"]: (m["Source"], m["RW"]) for m in info["Mounts"]}


def image_id(image):
    return output("docker", "image", "inspect", "-f", "{{.Id}}", image)


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def override(image):
    return f"services:\n  app:\n    image: {image}\n".encode()


def image_change(files, old, new, image):
    env = Path.cwd() / ".env"
    if env.is_file() and not env.is_symlink():
        original = env.read_bytes()
        changed, n = re.subn(rb"(?m)^ARDELVA_IMAGE=.*$", b"ARDELVA_IMAGE=" + new.encode(), original)
        if n == 1 and image(dict(os.environ, ARDELVA_IMAGE=new)) == new:
            return env, original, changed
    # Support a static image, including an image-only override from a previous update.
    main = files[0]
    require(re.fullmatch(r"(docker-)?compose\.ya?ml", main.name), "无法安全覆盖镜像配置")
    path = main.with_suffix(".override" + main.suffix)
    if files == [main, path] and path.read_bytes() == override(old):
        return path, path.read_bytes(), override(new)
    require(len(files) == 1 and not any(Path.cwd().glob("*compose.override.y*ml"))
            and not path.is_symlink() and not os.getenv("COMPOSE_FILE"), "已有自定义覆盖配置，停止更新")
    return path, None, override(new)


class Deployment:
    def __init__(self, project):
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", project), "无效的 Compose 项目名")
        self.project = project
        self.container = project + "-app-1"
        self.before = info = inspect(self.container)
        labels = info["Config"]["Labels"]
        prefix = "com.docker.compose."
        require(labels.get(prefix + "project") == project and labels.get(prefix + "service") == "app"
                and labels.get(prefix + "project.working_dir") == str(Path.cwd()), "实例与当前目录不符")
        self.files = [Path(p) for p in labels[prefix + "project.config_files"].split(",")]
        require(all(p.parent == Path.cwd() and p.is_file() and not p.is_symlink() for p in self.files),
                "无法确认 Compose 文件")
        self.env = Path.cwd() / "private/ardelva.env"
        self.ref = info["Config"]["Image"]
        require(self.env.is_file() and self.env.resolve() == self.env
                and mounts(info).get("/config/ardelva.env") == (str(self.env), False)
                and "/data" in mounts(info) and not any(p == "/app" or p.startswith("/app/") for p in mounts(info)),
                "无法确认应用配置或数据挂载")
        self.validate()
        self.old = revision(output("docker", "exec", self.container, "node", "-p", VERSION))
        self.probe(self.old, info["Image"])

    def compose(self):
        return ["docker", "compose", "-p", self.project, *[a for p in self.files for a in ("-f", p)]]

    def image(self, env=None):
        config = json.loads(output(*self.compose(), "config", "--format", "json", env=env))
        return config["services"]["app"]["image"]

    def validate(self):
        require(output(*self.compose(), "ps", "-q", "app") == self.before["Id"]
                and self.image() == self.ref and image_id(self.ref) == self.before["Image"],
                "当前容器、镜像与 Compose 配置不一致")
        run("docker", "exec", self.container, "test", "-s", "/data/node-v1/catalog.db")

    def capacity(self):
        size = int(output("docker", "exec", self.container, "du", "-sb", "/data/node-v1").split()[0])
        free = int(output("docker", "exec", self.container, "df", "-B1", "--output=avail", "/data").split()[-1])
        require(free > size + 256 * 1024**2, "数据卷没有足够空间保存升级前快照")

    def probe(self, target, expected_image):
        current = inspect(self.container)
        require(current["Image"] == expected_image and mounts(current) == mounts(self.before),
                "镜像或数据挂载不符")
        run("docker", "exec", self.container, "node", "-e", PROBE, target)

    def create(self, expected):
        # Inspect mounts *before* the new app is allowed to open any database.
        run(*self.compose(), "up", "--no-start", "--no-deps", "--no-build", "--pull", "never",
            "--force-recreate", "app")
        info = inspect(self.container)
        require(info["Image"] == expected and mounts(info) == mounts(self.before)
                and not info["State"]["Running"], "镜像或挂载发生意外变化")

    def start(self, target, expected):
        run("docker", "start", self.container)
        for _ in range(75):
            state = inspect(self.container)["State"]
            if state.get("Health", {}).get("Status") == "healthy":
                self.probe(target, expected)
                return
            time.sleep(2)
        raise RuntimeError("应用未就绪")

    def offline(self, folder, script):
        info = inspect(self.container)
        require(not info["State"]["Running"] and mounts(info) == mounts(self.before), "必须操作原停机数据卷")
        run("docker", "run", "--rm", "--network", "none", "--volumes-from", info["Id"],
            "--entrypoint", "sh", self.before["Image"], "-ec", script, "sh", "/data/.demo-" + folder.name)

    def snapshot(self, folder):
        # A verified same-volume copy allows rollback by rename even if space runs low.
        self.offline(folder, """
            umask 077
            mkdir "$1"
            cp -a --reflink=auto /data/node-v1 "$1/node-v1"
            node /app/verify-volume.mjs "$1/node-v1"
        """)
        (folder / "snapshot.ok").touch()

    def restore(self, folder):
        run("docker", "stop", "-t", "35", self.container)
        self.offline(folder, """
            test -s "$1/node-v1/catalog.db" && test ! -e "$1/failed" || exit 1
            mv -T /data/node-v1 "$1/failed"
            mv -T "$1/node-v1" /data/node-v1
        """)
        print("已还原快照，切换期间的数据保留在", "/data/.demo-" + folder.name + "/failed", file=sys.stderr)

    def update(self, check):
        target = latest()
        print(f"{self.project}  {self.old} → {target}", flush=True)
        if self.old == target:
            print("已是最新 demo，服务正常。")
            return
        self.capacity()
        tag = f"ardelva-demo:{self.project}-{target}"
        path, original, changed = image_change(self.files, self.ref, tag, self.image)
        inputs = [*self.files, self.env, Path.cwd() / ".env"]
        require(not any(p.is_symlink() for p in inputs), "配置文件不能为符号链接")
        config = {p: p.read_bytes() for p in inputs if p.exists()}
        if check:
            print("预检通过，尚未构建、备份或切换。")
            return
        build(self.old, target, tag)
        new_id = image_id(tag)
        require(latest() == target, "构建期间 demo 已更新，请重试")
        self.validate()
        self.capacity()
        self.probe(self.old, self.before["Image"])
        root = Path(".ardelva-updates")
        root.mkdir(mode=0o700, exist_ok=True)
        require(not root.is_symlink() and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077,
                "请检查备份目录属主和权限")
        folder = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=root))
        base = f"ardelva-rollback:{self.project}-{folder.name}"
        run("docker", "image", "tag", self.before["Image"], base)
        for p, data in config.items():
            (folder / p.name).write_bytes(data)
        (folder / "versions.txt").write_text(f"{self.old} {base}\n{target} {tag}\n")
        print("开始停服备份，目录", folder.resolve(), flush=True)
        switched = started = False
        try:
            run(*self.compose(), "stop", "app")
            require(not inspect(self.container)["State"]["Running"], "应用未停止")
            self.snapshot(folder)
            require(all((p.read_bytes() if p.exists() else None) == config.get(p) for p in inputs)
                    and (path.read_bytes() if path.exists() else None) == original, "配置已变化")
            atomic_write(path, changed)
            switched = True
            if original is None:
                self.files.append(path)
            require(self.image() == tag, "新镜像未生效")
            self.create(new_id)
            started = True
            self.start(target, new_id)
        except BaseException:
            print("更新中断，正在恢复原应用和配置。", file=sys.stderr)
            if started:
                self.restore(folder)
            if switched:
                if original is None:
                    path.unlink()
                    self.files.pop()
                else:
                    atomic_write(path, original)
                self.create(self.before["Image"])
            self.start(self.old, self.before["Image"])
            print("原应用已恢复。", file=sys.stderr)
            raise
        print("升级成功", target, "回退镜像", base, "卷内快照", "/data/.demo-" + folder.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", help="现有 Compose 项目名，在对应部署目录执行")
    parser.add_argument("--check", action="store_true", help="仅预检")
    args = parser.parse_args()
    os.umask(0o077)
    os.environ.pop("ARDELVA_IMAGE", None)
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, lambda *_: sys.exit(1))
    lock = os.open(".", os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        Deployment(args.project).update(args.check)
    finally:
        os.close(lock)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError) as err:
        sys.exit(f"更新停止，错误信息为 {err}")

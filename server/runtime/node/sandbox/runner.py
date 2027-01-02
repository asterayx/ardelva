"""Trusted single-job launcher. Never import modules from the workspace (python -I)."""
import ctypes as c
import os
import resource
import signal
import subprocess
import sys
import time

libc = c.CDLL(None, use_errno=True)
sec = c.CDLL("libseccomp.so.2")
libc.prctl.argtypes = [c.c_int, c.c_ulong, c.c_ulong, c.c_ulong, c.c_ulong]
sec.seccomp_init.argtypes = [c.c_uint32]
sec.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
sec.seccomp_load.argtypes = [c.c_void_p]
sec.seccomp_release.argtypes = [c.c_void_p]
sec.seccomp_release.restype = None
sec.seccomp_init.restype = c.c_void_p
sec.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
# The filesystem and UID split do not cover persistent kernel IPC.
blocked = ("shmget shmat shmdt shmctl msgget msgsnd msgrcv msgctl semget semop "
           "semtimedop semctl mq_open mq_unlink mq_timedsend mq_timedreceive "
           "mq_notify mq_getsetattr keyctl add_key request_key ptrace "
           "process_vm_readv process_vm_writev pidfd_getfd io_uring_setup "
           "unshare setns bpf perf_event_open memfd_secret").split()


def checked(rc):
    if rc != 0:
        raise RuntimeError("isolation setup failed")


def restrict():
    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    ctx = c.c_void_p(sec.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp unavailable")
    for name in blocked:
        nr = sec.seccomp_syscall_resolve_name(name.encode())
        if nr >= 0:
            checked(sec.seccomp_rule_add(ctx, 0x50001, nr, 0))  # EPERM
    checked(sec.seccomp_load(ctx))
    sec.seccomp_release(ctx)
    for key, maximum in [(resource.RLIMIT_NPROC, 128), (resource.RLIMIT_NOFILE, 1024),
                         (resource.RLIMIT_FSIZE, 268435456), (resource.RLIMIT_CORE, 0),
                         (resource.RLIMIT_CPU, 1800)]:
        hard = resource.getrlimit(key)[1]
        cap = maximum if hard < 0 else min(hard, maximum)
        resource.setrlimit(key, (cap, cap))


def reap():
    # Descendants that daemonize or call setsid are reparented to this subreaper.
    # Don't release the next workspace until waitpid confirms ECHILD.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid:
            continue
        # /proc/.../children requires CONFIG_CHECKPOINT_RESTORE. Use PPid
        # instead. This process is the only reaper, so a matched child's PID
        # cannot be recycled before our next waitpid.
        for child in os.listdir("/proc"):
            if not child.isdecimal():
                continue
            try:
                with open(f"/proc/{child}/status", encoding="ascii", errors="replace") as status:
                    if any(line.startswith("PPid:") and line.split()[1] == str(os.getpid())
                           for line in status):
                        os.kill(int(child), signal.SIGKILL)
            except (FileNotFoundError, ProcessLookupError):
                pass
        time.sleep(0.01)
    raise RuntimeError("descendants remain")


def main():
    checked(libc.prctl(36, 1, 0, 0, 0))  # PR_SET_CHILD_SUBREAPER
    uid = int(sys.argv[1])
    if not 20000 <= uid < 60000:
        raise ValueError("invalid task uid")
    stopped = False

    def cancel(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, cancel)
    args = sys.argv[2:]
    if args == ["probe"]:
        args = ["-I", "-c", "import os; assert os.getuid() >= 20000 and not os.getgroups()"]
    elif args == ["run"]:
        args = ["-I", "-u", "-"]
    elif len(args) == 2 and args[0] in ("read", "write", "list"):
        args = ["-I", "/opt/files.py", *args]
    else:
        raise ValueError("invalid operation")
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME="/workspace", LANG="C.UTF-8",
               TMPDIR="/pool/current/tmp", MPLBACKEND="Agg", MPLCONFIGDIR="/pool/current/tmp/mpl",
               PLAYWRIGHT_BROWSERS_PATH="/opt/pw-browsers", OPENBLAS_NUM_THREADS="1",
               OMP_NUM_THREADS="1")
    # CPython changes UID/GID and clears supplementary groups before preexec_fn.
    # fd 3 is only for the parent to attest cleanup. Never inherit it into Python.
    proc = subprocess.Popen([sys.executable, *args], env=env, cwd="/workspace", close_fds=True,
                            user=uid, group=uid, extra_groups=[], umask=0o077, preexec_fn=restrict)
    os.write(3, b"ready")
    while proc.poll() is None:
        if stopped:
            proc.kill()
        try:
            proc.wait(timeout=0.05)
        except subprocess.TimeoutExpired:
            pass
    reap()
    os.write(3, b"clean")
    return proc.returncode if proc.returncode >= 0 else 128 - proc.returncode


if __name__ == "__main__":
    sys.exit(main())

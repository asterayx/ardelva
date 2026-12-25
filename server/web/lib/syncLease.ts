// Web Locks 只保护选举和续期，不跨网络请求。租约过期后，恢复的旧页面
// 必须先重新参与选举，不能继续发请求、提交旧快照或释放新页面的租约。
const ttl = 6000;
type Lease = { owner: string; until: number; done?: boolean };
class Superseded extends Error {}
export class UnloadingAbort extends Error {}

let pageUnloading = false;
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => { pageUnloading = true; });
  window.addEventListener("pagehide", () => { pageUnloading = true; });
  window.addEventListener("pageshow", () => { pageUnloading = false; });
}
export const isPageUnloading = () => pageUnloading;
export const isNavigationAbort = (e: unknown) =>
  pageUnloading ||
  e instanceof UnloadingAbort ||
  /due to access control checks/i.test(String((e as Error)?.message ?? e));

function waitForChange(key: string, lease: Lease) {
  return new Promise<void>(resolve => {
    const changed = (e: StorageEvent) => {
      if (e.key === key) wake();
    };
    function wake() {
      clearTimeout(timer);
      window.removeEventListener("storage", changed);
      resolve();
    }
    const timer = window.setTimeout(wake, Math.max(0, Math.min(ttl, lease.until - Date.now())));
    window.addEventListener("storage", changed);
    // 完成通知可能恰好在锁释放和监听器安装之间到达。
    if (localStorage.getItem(key) !== JSON.stringify(lease)) wake();
  });
}

export async function coordinateSync(
  user: string, current: () => boolean,
  work: (check: () => void) => Promise<boolean>,
  reuse: () => Promise<boolean>,
) {
  const key = "ardelva.sync." + user;
  const read = (): Lease | null => JSON.parse(localStorage.getItem(key) ?? "null");
  const write = (lease: Lease) => localStorage.setItem(key, JSON.stringify(lease));
  const locked = <T>(fn: () => T) => navigator.locks.request(key, fn);
  let waitingFor: string | undefined;
  for (;;) {
    const owner = crypto.randomUUID();
    const lease = await locked(() => {
      if (!current()) throw Error("登录身份已更新");
      const previous = read();
      const now = Date.now();
      if (previous && ((previous.until > now && previous.until <= now + ttl) ||
          (previous.done && previous.owner === waitingFor))) return previous;
      const next: Lease = { owner, until: now + ttl };
      write(next);
      return next;
    });
    if (lease.owner !== owner) {
      if (lease.done) {
        if (await reuse()) return;
        waitingFor = undefined;
      } else {
        waitingFor = lease.owner;
        await waitForChange(key, lease);
      }
      continue;
    }
    const check = () => {
      const l = read();
      if (l?.owner !== owner || l.until <= Date.now()) throw new Superseded();
      if (!current()) throw Error("登录身份已更新");
    };
    let done = false;
    let unloading = false;
    const heartbeat = window.setInterval(() => {
      void locked(() => {
        check();
        write({ owner, until: Date.now() + ttl });
      }).catch(() => clearInterval(heartbeat));
    }, ttl / 3);
    try {
      done = await work(check);
      check();
      return;
    } catch (e) {
      if (isNavigationAbort(e)) {
        unloading = true;
        return;
      }
      if (!(e instanceof Superseded)) throw e;
    } finally {
      clearInterval(heartbeat);
      if (isPageUnloading() || unloading) {
        try { if (read()?.owner === owner) write({ owner, until: 0, done }); } catch { /* 卸载中 */ }
      } else {
        await locked(() => {
          if (read()?.owner === owner) write({ owner, until: 0, done });
        }).catch(() => {
          try { if (read()?.owner === owner) write({ owner, until: 0, done }); } catch { /* 忽略 */ }
        });
      }
    }
  }
}

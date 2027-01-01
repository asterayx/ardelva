import { api, auth } from "./api";
import { CalAPI } from "./calendar";
import { deviceZone } from "./clock";
import { reminders, deviceOwnsAlerts, type Reminder } from "../../src/calendar/reminders";
import { stamp, wallChoices } from "../../src/calendar/personal";
import { t } from "./i18n";
import { shellNotifyIfAway } from "./shell";
import type { TaskItem } from "./todo";

const key = () => "ardelva.planAlerts." + auth.userId;
type Preferences = { enabled: boolean; habit: string; time: string };
export function notificationPrefs(): Preferences {
  const defaults = { enabled: false, habit: "", time: "08:00" };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(key()) ?? "{}") };
  } catch {
    return defaults;
  }
}
export function saveNotifications(p: Preferences) {
  localStorage.setItem(key(), JSON.stringify(p));
  window.dispatchEvent(new Event("plan-alerts"));
}
export function listenForAlerts(show: (title: string) => void) {
  const account = auth.userId,
    library = auth.localLibraryId;
  let live = true,
    pending = false;
  const current = () =>
    live &&
    library === auth.localLibraryId &&
    !!account &&
    !auth.changed() &&
    auth.userId === account &&
    notificationPrefs().enabled;
  async function run() {
    if (!current() || pending) return;
    pending = true;
    try {
      const now = Date.now(),
        tz = deviceZone(),
        p = notificationPrefs();
      const start = now - 120000,
        until = now + 8 * 86400000;
      const list: Reminder[] = [];
      try {
        const setup = await CalAPI.setup();
        if (!current()) return;
        // 只在服务器推送真的能送到某台登记过的设备时才让出：没装 App 的 Mac 浏览器仍要自己提醒
        const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent) && setup.push === true;
        if (deviceOwnsAlerts(auth.localLibrary, apple, !!setup.prefs.planAlerts)) {
          const home = auth.localLibrary ? tz : setup.timeZone || tz;
          const [calendar, taskList] = await Promise.all([
            CalAPI.events(start, until, home),
            api<{ tasks: TaskItem[] }>("GET", "/notes/tasks"),
          ]);
          if (!current()) return;
          if (auth.localLibrary || !("offline" in calendar && calendar.offline))
            list.push(
              ...reminders(
                // 连着系统日历时日程由它提醒，这里只提醒待办
                setup.devices?.length ? [] : calendar.events.filter((e) => e.calendar === "internal"),
                taskList.tasks,
                home,
              ),
            );
        }
      } catch {
        // The device habit must still work when the calendar is offline.
      }
      if (p.habit && p.time) {
        const date = stamp(now, tz).slice(0, 10);
        const [hours, minutes] = p.time.split(":").map(Number);
        // A habit belongs to this device. Never send this label or its location to the server.
        for (let i = hours * 60 + minutes; i < 1440; i++) {
          const at = wallChoices(date, new Date(i * 60000).toISOString().slice(11, 16), tz)[0];
          if (at != null) {
            list.push({ key: "habit-" + date, at, title: p.habit });
            break;
          }
        }
      }
      const report = () => {
        if (!current()) return;
        const seen: Record<string, number> = JSON.parse(localStorage.getItem(key() + ".sent") ?? "{}");
        for (const id of Object.keys(seen)) if (seen[id] < now - 3 * 86400000) delete seen[id];
        for (const item of list) {
          if (item.at < start || item.at > now || seen[item.key]) continue;
          seen[item.key] = now;
          localStorage.setItem(key() + ".sent", JSON.stringify(seen));
          shellNotifyIfAway("Ardelva", t("提醒") + " · " + item.title, "/plan");
          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            try {
              new Notification("Ardelva", { body: t("提醒") });
              show(t("提醒") + " · " + item.title);
              continue;
            } catch {}
          }
          show(t("提醒") + " · " + item.title);
        }
      };
      if (navigator.locks) await navigator.locks.request(key() + ".lock", report);
      else report();
    } catch {
      /* Retry on next tick. Do not display stale cached events. */
    } finally {
      pending = false;
    }
  }
  const timer = setInterval(run, 60000);
  window.addEventListener("plan-alerts", run);
  window.addEventListener("focus", run);
  void run();
  return () => {
    live = false;
    clearInterval(timer);
    window.removeEventListener("plan-alerts", run);
    window.removeEventListener("focus", run);
  };
}

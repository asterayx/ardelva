import { useState } from "react";
import { notificationPrefs, saveNotifications } from "../lib/planAlerts";
import { Toggle } from "./common";
import { t } from "../lib/i18n";
export function NotificationSettings() {
  const [value, update] = useState(notificationPrefs);
  function save(data: Partial<typeof value>) {
    const v = { ...value, ...data };
    update(v);
    saveNotifications(v);
  }
  return (
    <>
      <div className="cal-pref-row">
        <span>
          {t("在此设备提醒")}
          <small>{t("需要保持网页打开。没有通知权限时在应用内提示。")}</small>
          {value.enabled && <small>{t("等待事项默认在跟进日 09:00 提醒，已指定提醒时间时以指定时间为准。Apple 设备开启服务器推送后，网页仅提醒本机习惯。")}</small>}
        </span>
        <Toggle
          checked={value.enabled}
          onChange={(enabled) => {
            if (enabled && typeof Notification !== "undefined" && Notification.permission === "default")
              void Notification.requestPermission().catch(() => {});
            save({ enabled });
          }}
        />
      </div>
      {value.enabled && (
        <div className="cal-pref-row">
          <span>{t("每天按设备当地时间提醒")}</span>
          <input
            className="input"
            value={value.habit}
            placeholder={t("提醒内容（留空关闭）")}
            maxLength={140}
            onChange={(e) => update({ ...value, habit: e.target.value })}
            onBlur={() => save({})}
          />
          <input type="time" className="input" value={value.time} onChange={(e) => save({ time: e.target.value })} />
        </div>
      )}
    </>
  );
}

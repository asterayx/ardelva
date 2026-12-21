import { useState, useEffect } from "react";
import type { DocumentRole, Policy } from "../../src/org/spaceTypes";
import type { SpaceData } from "../../src/org/spaceTypes";
import { api } from "../lib/api";
import { Modal, errorText } from "./common";
import { t } from "../lib/i18n";

export function DocumentAccess({
  s,
  path,
  close,
  done,
}: {
  s: SpaceData;
  path: string;
  close: () => void;
  done: () => void;
}) {
  const [data, set] = useState<Policy>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  useEffect(() => {
    const c = new AbortController();
    api<Policy>("GET", path, undefined, { signal: c.signal })
      .then(set)
      .catch((e) => {
        if (!c.signal.aborted) fail(errorText(e));
      });
    return () => c.abort();
  }, [path]);
  const people = [
    ...s.groups.map((g) => ({ id: "g:" + g.id, label: t("用户组") + " · " + g.name })),
    ...s.members.map((m) => ({ id: "u:" + m.id, label: m.name })),
  ];
  const names = { reader: t("阅读"), commenter: t("评论"), reviewer: t("审阅"), editor: t("编辑") };
  return (
    <Modal title={t("文档访问权限")} onClose={close}>
      {error && <p role="alert">{error}</p>}
      {data && (
        <div className="team-card">
          <label>
            <input
              type="checkbox"
              checked={data.inherit}
              onChange={(e) => set({ ...data, inherit: e.target.checked })}
            />{" "}
            {t("继承文件夹权限")}
          </label>
          {!data.inherit && <small>{t("仅保留文件夹所有者、组织管理员及以下授权。")}</small>}
          {data.rules.map(({ subject, role }) => (
            <div key={subject} className="team-line">
              <span>{people.find((p) => p.id === subject)?.label ?? subject}</span>
              <select
                className="select"
                value={role}
                aria-label={t("权限")}
                onChange={(e) =>
                  set({
                    ...data,
                    rules: data.rules.map((r) =>
                      r.subject === subject ? { subject, role: e.target.value as DocumentRole } : r,
                    ),
                  })
                }
              >
                {Object.entries(names).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                className="btn sm"
                onClick={() => set({ ...data, rules: data.rules.filter((r) => r.subject !== subject) })}
              >
                {t("移除")}
              </button>
            </div>
          ))}
          <select
            className="select"
            aria-label={t("添加用户或用户组")}
            value=""
            onChange={(e) =>
              set({ ...data, rules: [...data.rules, { subject: e.target.value, role: "reader" }] })
            }
          >
            <option value="" disabled>
              {t("添加用户或用户组")}
            </option>
            {people
              .filter((p) => !data.rules.some((r) => r.subject === p.id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
          </select>
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              wait(true);
              fail("");
              try {
                await api("POST", path, data);
                done();
                close();
              } catch (e) {
                fail(errorText(e));
              } finally {
                wait(false);
              }
            }}
          >
            {t("保存权限")}
          </button>
        </div>
      )}
    </Modal>
  );
}

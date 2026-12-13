import { useState, useEffect } from "react";
import type { SpaceData, SpaceHome, Member } from "../../src/org/spaceTypes";
import type { Send } from "./TeamSpaces";
import { t } from "../lib/i18n";
import { api } from "../lib/api";
import { Modal, errorText, useConfirm } from "./common";

type Department = Member & { parent?: string };
type Directory = {
  admin: boolean;
  members: Member[];
  groups: Department[];
  assignments: { user: string; department: string }[];
};
export function pathName(id: string, nodes: Department[]) {
  const names: string[] = [];
  let node = nodes.find((n) => n.id === id);
  while (node && names.length < nodes.length) {
    names.unshift(node.name);
    const parent = node.parent;
    node = nodes.find((n) => n.id === parent);
  }
  return names.join(" / ");
}
export function TeamDirectory({ base, refresh }: { base: string; refresh: () => void }) {
  const [open, toggle] = useState(false);
  return (
    <div>
      <button className="btn sm" onClick={() => toggle(true)}>
        {t("组织通讯录")}
      </button>
      {open && (
        <Modal
          title={t("组织通讯录")}
          onClose={() => toggle(false)}
          actions={
            <button className="btn" onClick={() => toggle(false)}>
              {t("关闭")}
            </button>
          }
        >
          <DirectoryPanel {...{ base, refresh }} />
        </Modal>
      )}
    </div>
  );
}
function DirectoryPanel({ base, refresh }: { base: string; refresh: () => void }) {
  const [data, set] = useState<Directory>(),
    [query, search] = useState(""),
    [error, fail] = useState("");
  const [group, pick] = useState(""),
    [parent, up] = useState(""),
    [user, select] = useState(""),
    [from, previous] = useState(""),
    [name, rename] = useState("");
  const [busy, wait] = useState(false);
  const { ask, node } = useConfirm();
  const load = async () => set(await api("GET", base + "/directory"));
  useEffect(() => {
    load().catch((e) => fail(errorText(e)));
  }, [base]);
  const save = async (kind: string) => {
    wait(true);
    fail("");
    try {
      if (kind === "add") {
        await api("POST", base.replace(/\/spaces$/, "/groups"), { name });
        rename("");
      } else {
        if (!(await ask(t("更新部门"), { body: t("部门变动会同步改变继承的空间权限。") }))) return;
        await api("POST", base + "/directory", kind === "move" ? { user, from, group } : { group, parent });
      }
      select("");
      previous("");
      pick("");
      up("");
      await load();
      refresh();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  };
  const label = (g: string) => pathName(g, data?.groups ?? []);
  const departments = (id: string) =>
    data?.assignments.filter((a) => a.user === id).map((a) => a.department) ?? [];
  const options = data?.groups.map((g) => (
    <option value={g.id} key={g.id}>
      {label(g.id)}
    </option>
  ));
  return (
    <section className="team-card">
      {node}
      {error && <p role="alert">{error}</p>}
      {data?.admin && (
        <details>
          <summary>{t("部门管理")}</summary>
          <div className="team-line">
            <input
              className="input"
              placeholder={t("部门名称")}
              maxLength={60}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
            <button className="btn" disabled={busy || !name.trim()} onClick={() => save("add")}>
              {t("新建部门")}
            </button>
          </div>
          <div className="team-line">
            <select
              className="select"
              value={group}
              onChange={(e) => {
                pick(e.target.value);
                up(data.groups.find((g) => g.id === e.target.value)?.parent ?? "");
              }}
            >
              <option value="">{t("选择部门")}</option>
              {options}
            </select>
          </div>
          {group && (
            <>
              <div className="team-line">
                <select className="select" value={parent} onChange={(e) => up(e.target.value)}>
                  <option value="">{t("顶级部门")}</option>
                  {options}
                </select>
                <button className="btn" disabled={busy || parent === group} onClick={() => save("parent")}>
                  {t("设置上级部门")}
                </button>
              </div>
              <div className="team-line">
                <select
                  className="select"
                  value={user}
                  onChange={(e) => {
                    select(e.target.value);
                    previous("");
                  }}
                >
                  <option value="">{t("选择成员")}</option>
                  {data.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                <select className="select" value={from} onChange={(e) => previous(e.target.value)}>
                  <option value="">{t("保留原部门")}</option>
                  {departments(user).map((id) => (
                    <option key={id} value={id}>
                      {t("调出")} · {label(id)}
                    </option>
                  ))}
                </select>
                <button className="btn" disabled={!user || busy || from === group} onClick={() => save("move")}>
                  {t("加入所选部门")}
                </button>
              </div>
            </>
          )}
        </details>
      )}
      <input
        className="input"
        type="search"
        placeholder={t("搜索成员或部门")}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      {data?.members
        .map((m) => ({ ...m, path: departments(m.id).map(label).join(" · ") }))
        .filter((m) => (m.name + " " + m.path).toLowerCase().includes(query.trim().toLowerCase()))
        .map((m) => (
          <div className="team-line" key={m.id}>
            <b>{m.name}</b>
            <small>{m.path}</small>
          </div>
        ))}
    </section>
  );
}
export function SpaceStructure({ base, s, send }: { base: string; s: SpaceData; send: Send }) {
  const [data, set] = useState<SpaceHome>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [parent, up] = useState(s.parent ?? ""),
    [inherit, allow] = useState(!!s.inherit);
  const [from, leave] = useState(""),
    [to, join] = useState("");
  const { ask, node } = useConfirm();
  useEffect(() => {
    api<SpaceHome>("GET", base.slice(0, base.lastIndexOf("/")))
      .then(set)
      .catch((e) => fail(errorText(e)));
  }, [base]);
  const save = async (transfer: boolean) => {
    wait(true);
    fail("");
    try {
      if (
        !(await ask(transfer ? t("交接未完成任务和表格行") : t("更新空间层级"), {
          body: transfer
            ? [from, to].map((id) => s.members.find((m) => m.id === id)?.name).join(" → ")
            : t("开启继承后，上级空间的授权也将在此生效，最高继承编辑权限。"),
        }))
      )
        return;
      await send(
        transfer ? "handover" : "parent",
        transfer ? { from, to, version: s.version } : { parent, inherit, version: s.version },
      );
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  };
  return (
    <details>
      <summary>{t("空间层级与交接")}</summary>
      {node}
      <div className="team-line">
        <select
          className="select"
          value={parent}
          onChange={(e) => {
            up(e.target.value);
            allow(false);
          }}
        >
          <option value="">{t("独立空间")}</option>
          {data?.spaces
            .filter((p) => p.role === "owner" && !p.archived && p.id !== s.id)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {pathName(p.id, data.spaces)}
              </option>
            ))}
        </select>
        <label>
          <input type="checkbox" disabled={!parent} checked={inherit} onChange={(e) => allow(e.target.checked)} />
          {t("继承上级授权")}
        </label>
        <button className="btn sm" disabled={busy} onClick={() => save(false)}>
          {t("更新空间层级")}
        </button>
      </div>
      <div className="team-line">
        <select className="select" value={from} onChange={(e) => leave(e.target.value)}>
          <option value="">{t("移交人")}</option>
          {s.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <select className="select" value={to} onChange={(e) => join(e.target.value)}>
          <option value="">{t("接收人")}</option>
          {s.people
            .filter((p) => p.canEdit)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
        <button className="btn sm" disabled={busy || !from || !to || to === from} onClick={() => save(true)}>
          {t("交接未完成任务和表格行")}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}

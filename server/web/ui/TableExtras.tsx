import { useEffect, useMemo, useState } from "react";
import { Check, Copy, ExternalLink, Play, Plus, Trash2, Zap } from "lucide-react";
import { Modal, Toggle, errorText, toast } from "./common";
import {
  Tables,
  isReadOnlyColumn,
  type AutomationAction,
  type AutomationLogEntry,
  type AutomationTrigger,
  type FormFieldConfig,
  type TableAutomation,
  type TableFormConfig,
  type TableMeta,
} from "../lib/tables";
import { t } from "../lib/i18n";

const FORM_TYPES = new Set(["text", "number", "date", "select", "multi", "checkbox", "url", "email", "phone", "rating", "progress"]);

export function FormConfigDialog({ table, onClose }: { table: TableMeta; onClose: () => void }) {
  const [forms, setForms] = useState<TableFormConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState(`${table.name}${t("收集表")}`);
  const [intro, setIntro] = useState("");
  const [successMsg, setSuccessMsg] = useState(t("提交成功，感谢填写！"));
  const eligible = useMemo(() => table.columns.filter((c) => FORM_TYPES.has(c.type)), [table.columns]);
  const [selectedFields, setSelectedFields] = useState<FormFieldConfig[]>(() =>
    eligible.map((c) => ({ columnId: c.id, required: !!c.required })),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const r = await Tables.listForms(table.id);
      setForms(r.forms);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, [table.id]);

  const toggleField = (colId: string) => {
    setSelectedFields((prev) =>
      prev.some((f) => f.columnId === colId)
        ? prev.filter((f) => f.columnId !== colId)
        : [...prev, { columnId: colId }],
    );
  };

  const toggleReq = (colId: string) => {
    setSelectedFields((prev) =>
      prev.map((f) => (f.columnId === colId ? { ...f, required: !f.required } : f)),
    );
  };

  const create = async () => {
    if (!selectedFields.length || creating) return;
    setCreating(true);
    setError(null);
    try {
      const f = await Tables.createForm(table.id, {
        title: title.trim() || table.name,
        intro: intro.trim(),
        successMsg: successMsg.trim() || t("提交成功，感谢填写！"),
        fields: selectedFields,
      });
      setForms((prev) => [f, ...prev]);
      toast(t("收集表单已创建"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setCreating(false);
    }
  };

  const copyUrl = async (f: TableFormConfig) => {
    if (!f.url) return;
    try {
      await navigator.clipboard.writeText(f.url);
      setCopiedId(f.id);
      setTimeout(() => setCopiedId((cur) => (cur === f.id ? null : cur)), 1500);
      toast(t("已复制表单链接"));
    } catch {
      toast(f.url);
    }
  };

  return (
    <Modal closeButton title={t("收集表单")} onClose={onClose} actions={<button className="btn primary" onClick={onClose}>{t("完成")}</button>}>
      <div className="modal-scroll dt-extras">
        {error && <p className="error-text" role="alert">{error}</p>}

        {loading ? <p className="hint">{t("正在载入…")}</p> : forms.length > 0 && (
          <div className="dt-extra-list">
            {forms.map((f) => (
              <div key={f.id} className="dt-extra-card">
                <div className="dt-extra-head">
                  <strong>{f.title}</strong>
                  <span className="hint">{t("已收集 {n} 条", { n: f.submitCount })}</span>
                </div>
                <div className="dt-extra-actions">
                  <Toggle
                    checked={f.enabled}
                    onChange={async (on) => {
                      try {
                        const next = await Tables.updateForm(table.id, f.id, { enabled: on });
                        setForms((prev) => prev.map((x) => (x.id === f.id ? next : x)));
                      } catch (e) { toast(errorText(e), undefined, { error: true }); }
                    }}
                  />
                  <span className="hint">{f.enabled ? t("收集中") : t("已暂停")}</span>
                  <span className="dt-space" />
                  {f.url && (
                    <>
                      <button type="button" className="btn sm ghost" onClick={() => void copyUrl(f)}>
                        {copiedId === f.id ? <Check size={13} /> : <Copy size={13} />}
                        {t("复制链接")}
                      </button>
                      <a className="btn sm ghost" href={f.url} target="_blank" rel="noreferrer">
                        <ExternalLink size={13} />{t("打开")}
                      </a>
                    </>
                  )}
                  <button
                    type="button"
                    className="icon-btn xs"
                    aria-label={t("删除")}
                    onClick={async () => {
                      try {
                        await Tables.deleteForm(table.id, f.id);
                        setForms((prev) => prev.filter((x) => x.id !== f.id));
                      } catch (e) { toast(errorText(e), undefined, { error: true }); }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="dt-extra-create">
          <div className="dt-extra-sub">{t("新建收集表单")}</div>
          <label className="field">
            <span>{t("表单标题")}</span>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="field">
            <span>{t("表单说明（可选）")}</span>
            <input className="input" value={intro} onChange={(e) => setIntro(e.target.value)} placeholder={t("向填写人说明收集目的…")} />
          </label>
          <label className="field">
            <span>{t("提交后提示语")}</span>
            <input className="input" value={successMsg} onChange={(e) => setSuccessMsg(e.target.value)} />
          </label>
          <div className="field">
            <span>{t("包含字段与必填")}</span>
            <div className="dt-form-picklist">
              {eligible.map((c) => {
                const fc = selectedFields.find((x) => x.columnId === c.id);
                return (
                  <div key={c.id} className="dt-form-pickrow">
                    <label>
                      <input type="checkbox" checked={!!fc} onChange={() => toggleField(c.id)} />
                      <span>{c.name}</span>
                    </label>
                    {fc && (
                      <label className="hint">
                        <input type="checkbox" checked={!!fc.required || !!c.required} disabled={!!c.required} onChange={() => toggleReq(c.id)} />
                        <span>{t("必填")}</span>
                      </label>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <button type="button" className="btn primary sm" disabled={creating || !selectedFields.length} onClick={() => void create()}>
            <Plus size={13} />{creating ? t("正在创建…") : t("生成公开表单链接")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function AutomationsDialog({ table, onClose }: { table: TableMeta; onClose: () => void }) {
  const [rules, setRules] = useState<TableAutomation[]>([]);
  const [logs, setLogs] = useState<AutomationLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [trigType, setTrigType] = useState<AutomationTrigger["type"]>("row_added");
  const editableCols = useMemo(() => table.columns.filter((c) => !isReadOnlyColumn(c)), [table.columns]);
  const dateCols = useMemo(() => table.columns.filter((c) => c.type === "date"), [table.columns]);
  const [trigCol, setTrigCol] = useState(() => table.columns[0]?.id ?? "");
  const [trigEq, setTrigEq] = useState("");
  const [daysBefore, setDaysBefore] = useState(3);
  const [actType, setActType] = useState<AutomationAction["type"]>("set_field");
  const [actCol, setActCol] = useState(() => editableCols[0]?.id ?? "");
  const [actVal, setActVal] = useState("");
  const [notifyMsg, setNotifyMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const r = await Tables.listAutomations(table.id);
      setRules(r.automations);
      setLogs(r.logs);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, [table.id]);

  const create = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const trigger: AutomationTrigger = trigType === "row_added"
        ? { type: "row_added" }
        : trigType === "field_changed"
          ? { type: "field_changed", columnId: trigCol, ...(trigEq.trim() ? { equals: trigEq.trim() } : {}) }
          : { type: "date_approaching", columnId: dateCols[0]?.id ?? trigCol, daysBefore };
      const action: AutomationAction = actType === "set_field"
        ? { type: "set_field", columnId: actCol, value: actVal }
        : { type: "notify", message: notifyMsg.trim() };
      const created = await Tables.createAutomation(table.id, {
        name: name.trim() || t("自动化规则"),
        trigger,
        action,
      });
      setRules((prev) => [created, ...prev]);
      setName("");
      setActVal("");
      setNotifyMsg("");
      toast(t("自动化规则已创建"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const colName = (cid: string) => table.columns.find((c) => c.id === cid)?.name ?? cid;

  return (
    <Modal closeButton title={t("自动化规则")} onClose={onClose} actions={<>
      {rules.some((r) => r.enabled && r.trigger.type === "date_approaching") && (
        <button type="button" className="btn ghost" onClick={async () => {
          try {
            const res = await Tables.runDateAutomations(table.id);
            toast(t("已检查到期规则，触发 {n} 次", { n: res.triggered }));
            void load();
          } catch (e) { toast(errorText(e), undefined, { error: true }); }
        }}>
          <Play size={13} />{t("立即检查到期规则")}
        </button>
      )}
      <button className="btn primary" onClick={onClose}>{t("完成")}</button>
    </>}>
      <div className="modal-scroll dt-extras">
        {error && <p className="error-text" role="alert">{error}</p>}

        {loading ? <p className="hint">{t("正在载入…")}</p> : rules.length > 0 && (
          <div className="dt-extra-list">
            {rules.map((r) => (
              <div key={r.id} className="dt-extra-card">
                <div className="dt-extra-head">
                  <strong><Zap size={13} /> {r.name}</strong>
                  <span className="hint">{t("已执行 {n} 次", { n: r.runCount })}</span>
                </div>
                <div className="hint">
                  {r.trigger.type === "row_added" && t("当新增行时")}
                  {r.trigger.type === "field_changed" && (r.trigger.equals
                    ? t("当「{col}」变为「{val}」时", { col: colName(r.trigger.columnId), val: r.trigger.equals })
                    : t("当「{col}」变化时", { col: colName(r.trigger.columnId) }))}
                  {r.trigger.type === "date_approaching" && t("当「{col}」临近（提前 {n} 天）时", { col: colName(r.trigger.columnId), n: r.trigger.daysBefore })}
                  {" → "}
                  {r.action.type === "set_field"
                    ? t("将「{col}」设为「{val}」", { col: colName(r.action.columnId), val: String(r.action.value ?? "") })
                    : t("记录提醒：{msg}", { msg: r.action.message })}
                </div>
                <div className="dt-extra-actions">
                  <Toggle
                    checked={r.enabled}
                    onChange={async (on) => {
                      try {
                        const next = await Tables.updateAutomation(table.id, r.id, { enabled: on });
                        setRules((prev) => prev.map((x) => (x.id === r.id ? next : x)));
                      } catch (e) { toast(errorText(e), undefined, { error: true }); }
                    }}
                  />
                  <span className="hint">{r.enabled ? t("已启用") : t("已停用")}</span>
                  <span className="dt-space" />
                  <button
                    type="button"
                    className="icon-btn xs"
                    aria-label={t("删除")}
                    onClick={async () => {
                      try {
                        await Tables.deleteAutomation(table.id, r.id);
                        setRules((prev) => prev.filter((x) => x.id !== r.id));
                      } catch (e) { toast(errorText(e), undefined, { error: true }); }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="dt-extra-create">
          <div className="dt-extra-sub">{t("新建自动化规则")}</div>
          <label className="field">
            <span>{t("规则名称")}</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("例如：状态完成时自动标记复核")} />
          </label>
          <div className="field">
            <span>{t("触发条件")}</span>
            <select className="select" value={trigType} onChange={(e) => setTrigType(e.target.value as AutomationTrigger["type"])}>
              <option value="row_added">{t("新增行时")}</option>
              <option value="field_changed">{t("字段变化时")}</option>
              {dateCols.length > 0 && <option value="date_approaching">{t("日期临近时")}</option>}
            </select>
            {trigType === "field_changed" && (
              <div className="dt-filter-row" style={{ marginTop: 6 }}>
                <select className="select" value={trigCol} onChange={(e) => setTrigCol(e.target.value)}>
                  {table.columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input className="input" value={trigEq} onChange={(e) => setTrigEq(e.target.value)} placeholder={t("变为此值时（留空为任意变化）")} />
              </div>
            )}
            {trigType === "date_approaching" && dateCols.length > 0 && (
              <div className="dt-filter-row" style={{ marginTop: 6 }}>
                <select className="select" value={dateCols.some((c) => c.id === trigCol) ? trigCol : dateCols[0].id} onChange={(e) => setTrigCol(e.target.value)}>
                  {dateCols.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input className="input" type="number" min={0} max={365} value={daysBefore} onChange={(e) => setDaysBefore(Number(e.target.value))} />
              </div>
            )}
          </div>
          <div className="field">
            <span>{t("执行动作")}</span>
            <select className="select" value={actType} onChange={(e) => setActType(e.target.value as AutomationAction["type"])}>
              <option value="set_field">{t("设置字段值")}</option>
              <option value="notify">{t("记录提醒日志")}</option>
            </select>
            {actType === "set_field" ? (
              <div className="dt-filter-row" style={{ marginTop: 6 }}>
                <select className="select" value={actCol} onChange={(e) => setActCol(e.target.value)}>
                  {editableCols.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input className="input" value={actVal} onChange={(e) => setActVal(e.target.value)} placeholder={t("要写入的值（支持 {列名}）")} />
              </div>
            ) : (
              <input className="input" style={{ marginTop: 6 }} value={notifyMsg} onChange={(e) => setNotifyMsg(e.target.value)} placeholder={t("提醒内容（支持 {列名} 模板）")} />
            )}
          </div>
          <button type="button" className="btn primary sm" disabled={busy || (actType === "notify" && !notifyMsg.trim())} onClick={() => void create()}>
            <Plus size={13} />{t("添加规则")}
          </button>
        </div>

        {logs.length > 0 && (
          <div className="dt-extra-logs">
            <div className="dt-extra-sub">{t("最近执行记录")}</div>
            {logs.slice(0, 10).map((l) => (
              <div key={l.id} className={`dt-auto-log${l.status === "error" ? " err" : ""}`}>
                <span>{l.message}</span>
                <span className="hint">{new Date(l.ts).toLocaleTimeString()}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

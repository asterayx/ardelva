// 组织管理员设置音视频通话（LiveKit）：整段粘贴连接信息，测试通过才保存并启用。
import { useCallback, useEffect, useState } from "react";
import { api, newID, type ConfigState } from "../lib/api";
import { parseLiveKit } from "../lib/livekitPaste";
import { t } from "../lib/i18n";
import { errorText, useConfirm } from "./common";

type Apply = (ops: Record<string, unknown>[], secrets?: Record<string, string>) => Promise<void>;

export function CallServiceSection({ state, apply, orgId }: { state: ConfigState; apply: Apply; orgId: string }) {
  const base = `/o/${encodeURIComponent(orgId)}`;
  const services = state.config.services.filter((s) => s.kind === "livekit");
  const active = state.config.activeServiceIDs.rtc?.toUpperCase();
  const current = services.find((s) => s.id.toUpperCase() === active) ?? services[0];
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [hasDefault, setHasDefault] = useState(false);
  const { ask, node } = useConfirm();

  // 组织没有自己配置时，看服务器有没有自带的
  const loadStatus = useCallback(() => {
    void api<{ source: string | null }>("GET", base + "/im/rtc-status").then((r) => setHasDefault(r.source === "default")).catch(() => {});
  }, [base]);
  useEffect(loadStatus, [loadStatus, state.rev]);

  const found = parseLiveKit(text);
  const missing = [!found.url && t("服务器地址"), !found.apiKey && "API Key", !found.apiSecret && "API Secret"].filter(Boolean) as string[];
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(""); setNote("");
    try { await work(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const test = (body: Record<string, string>) => api("POST", base + "/config/rtc-test", body);
  const connect = () => run(async () => {
    await test({ ...found });
    const id = current?.id ?? newID();
    await apply([
      { op: "put", coll: "services", item: { ...(current ?? { model: "", language: "", extraHeaders: "" }), id, kind: "livekit", name: "LiveKit", baseURL: found.url, apiKey: found.apiKey } },
      { op: "active", category: "rtc", serviceID: id },
    ], { [`service.${id}`]: found.apiSecret });
    setText(""); setEditing(false); setNote(t("已连接，成员可以打语音和视频通话了"));
  });

  const form = !current || editing;
  return (
    <div className="section" id="org-calls">
      <div className="section-head"><h2>{t("音视频通话")}</h2></div>
      {current && !editing && <div className="list"><div className="row" style={{ alignItems: "center" }}>
        <div className="row-main">
          <div className="row-title">LiveKit</div>
          <div className="row-meta"><span className="mono">{current.baseURL}</span></div>
        </div>
        <button className="btn sm" disabled={busy} onClick={() => run(async () => { await test({ serviceId: current.id }); setNote(t("连接正常")); })}>{busy ? t("测试中…") : t("测试连接")}</button>
        <button className="btn sm" disabled={busy} onClick={() => { setEditing(true); setError(""); setNote(""); }}>{t("更换")}</button>
        <button className="btn sm danger" disabled={busy} onClick={async () => {
          if (await ask(hasDefault ? t("移除后使用服务器自带的通话服务。") : t("移除组织的通话服务？之后按服务器的默认设置处理，没有默认设置时成员不能打电话。"), { confirm: t("移除"), danger: true }))
            void run(() => apply([{ op: "delete", coll: "services", id: current.id }]));
        }}>{t("移除")}</button>
      </div></div>}
      {form && <>
        <p className="hint">{!current && hasDefault
          ? t("现在用的是服务器自带的通话服务，不用设置。想用组织自己的 LiveKit，把连接信息粘贴到下面。")
          : t("在 LiveKit 控制台新建 API Key，复制它的环境变量，整段粘贴到下面。")}</p>
        <label className="field">
          <span>{t("LiveKit 连接信息")}</span>
          <textarea className="textarea mono" rows={4} spellCheck={false} autoComplete="off" value={text} disabled={busy}
            placeholder={"LIVEKIT_URL=wss://…\nLIVEKIT_API_KEY=…\nLIVEKIT_API_SECRET=…"} onChange={(e) => { setText(e.target.value); setError(""); }} />
          {text.trim() && <div className="hint" role="status">{missing.length ? t("还缺：{items}", { items: missing.join(t("、")) }) : t("已识别服务器地址、API Key 和 API Secret")}</div>}
        </label>
        <div className="row-actions" style={{ marginTop: 8 }}>
          <button className="btn primary sm" disabled={busy || missing.length > 0} onClick={connect}>{busy ? t("正在连接…") : t("连接并启用")}</button>
          {editing && <button className="btn ghost sm" disabled={busy} onClick={() => { setEditing(false); setText(""); setError(""); }}>{t("取消")}</button>}
        </div>
      </>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {note && <p className="hint" role="status">{note}</p>}
      {node}
    </div>
  );
}

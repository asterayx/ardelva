import { useEffect, useState } from "react";
import { auth } from "../lib/api";
import { CampaignAPI } from "../lib/campaigns";
import type { RowOut, TableMeta } from "../lib/tables";
import type { Activity, CampaignSetup, Delivery, Preview, Purpose, Sender } from "../../src/mail/campaignTypes";
import { askConfirm, errorText, formatTime, Modal, toast } from "./common";
import { t } from "../lib/i18n";
import "./campaigns.css";

const label = (s: Sender) =>
  s.channel === "smartlead" ? "Smartlead #" + s.campaign : s.channel.toUpperCase() + " · " + s.from;
const states = {
  active: t("排队中"),
  paused: t("已暂停"),
  done: t("提交结束"),
  cancelled: t("已取消"),
  queued: t("待提交"),
  sending: t("提交中"),
  unknown: t("待核对"),
  failed: t("失败"),
  skipped: t("已跳过"),
  accepted: t("服务商已接收"),
  imported: t("已导入 Smartlead"),
};

export function MailCampaigns({ table, rows, close }: { table?: TableMeta; rows: RowOut[]; close: () => void }) {
  const cols = (table?.columns ?? []).filter((c) => c.type === "text");
  const detect = (pattern: RegExp) => cols.find((c) => pattern.test(c.name))?.id ?? "";
  const [email, setEmail] = useState(() => detect(/邮箱|e-?mail/i));
  const [subjectCol, setSubjectCol] = useState(() => detect(/^邮件主题$|^subject$/i));
  const [bodyCol, setBodyCol] = useState(() => detect(/^邮件正文$|^body$/i));
  const [setup, setSetup] = useState<CampaignSetup>();
  const [purpose, choose] = useState<Purpose>("outreach");
  const [sender, setSender] = useState("");
  const [topic, setTopic] = useState("Newsletter");
  const [title, setTitle] = useState(table?.name ?? "");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [start, setStart] = useState("");
  const [permission, setPermission] = useState("subscribe");
  const recovery = permission === "restore" || permission === "unblock";
  const global = permission === "block" || permission === "unblock";
  const [evidence, setEvidence] = useState("");
  const [review, setReview] = useState<Preview>();
  const [confirmed, confirm] = useState(false);
  const [details, setDetails] = useState<Delivery[]>();
  const [selected, setSelected] = useState("");
  const [tab, show] = useState<"draft" | "permission" | "history">(rows.length ? "draft" : "history");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  const load = async () => setSetup(await CampaignAPI.setup(table?.id));
  useEffect(() => {
    void run(load);
  }, []);
  const cell = (r: RowOut, id: string) => String(r.values[id] ?? "").trim();
  const field = (name: string, value: string, set: (v: string) => void, common = false) => (
    <label className="field">
      <span>{name}</span>
      <select className="input" value={value} onChange={(e) => set(e.target.value)}>
        <option value="">{common ? t("统一填写") : t("请选择")}</option>
        {cols.map((c) => (
          <option value={c.id} key={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
  const choices = setup?.senders.filter((s) => s[purpose]) ?? [];
  const common = purpose === "newsletter";
  const active = setup?.campaigns.find((c) => c.id === selected);
  const read = async (id: string) => {
    const data = await CampaignAPI.details(id);
    setDetails(data);
    setSelected(id);
  };
  const control = async (item: Activity, action: string) => {
    await CampaignAPI.post(action, { id: item.id });
    await load();
    await read(item.id);
  };
  const preview = async (proof = false) => {
    if (auth.localLibrary) {
      fail(t("请先同步来源表格再准备发件。"));
      return;
    }
    const letters = (proof ? rows.slice(0, 1) : rows).map((r) => ({
      row: proof ? "" : r.id,
      email: proof ? "" : cell(r, email),
      subject: common || !subjectCol ? subject : cell(r, subjectCol),
      body: common || !bodyCol ? body : cell(r, bodyCol),
    }));
    const result = await CampaignAPI.post<Preview>("preview", {
      proof,
      purpose,
      sender,
      title,
      topic,
      table: table?.id,
      letters,
      start: start ? new Date(start).getTime() : 0,
    });
    confirm(false);
    setReview(result);
  };
  const approve = async () => {
    if (!review || !confirmed) return;
    await CampaignAPI.post("approve", { id: review.id, confirm: true });
    setReview(undefined);
    show(review.proof ? "draft" : "history");
    confirm(false);
    if (review.proof) toast(t("试发已排队，请在投递记录查看。"));
    await load();
    await read(review.id);
  };
  const dismiss = async () => {
    if (!busy && (!review || (await askConfirm(t("放弃未保存的修改？"), { danger: true })))) close();
  };
  return (
    <Modal title={t("邮件活动")} onClose={() => void dismiss()}>
      <div className="campaign">
        <fieldset disabled={busy}>
          {table && !review && (
            <div className="mail-actions">
              {(["draft", "permission", "history"] as const).map((k, i) => (
                <button
                  key={k}
                  className={"btn sm " + (tab === k ? "primary" : "ghost")}
                  aria-pressed={tab === k}
                  onClick={() => {
                    show(k);
                    fail("");
                  }}
                >
                  {[t("准备邮件"), t("订阅与停发"), t("投递记录")][i]}
                </button>
              ))}
            </div>
          )}
          {tab !== "history" && !review && (
            <>
              <p className="hint">
                {t("已选择 {n} 行", { n: rows.length })} · {t("请核对名单。预览会将收件人和邮件内容提交给服务器。")}
              </p>
              {field(t("邮箱列"), email, setEmail)}
            </>
          )}
          {tab === "permission" && (
            <>
              <label className="field">
                <span>{t("许可操作")}</span>
                <select className="input" value={permission} onChange={(e) => setPermission(e.target.value)}>
                  <option value="subscribe">{t("登记已有订阅许可")}</option>
                  <option value="remove">{t("退订此主题")}</option>
                  <option value="block">{t("禁止全部发送")}</option>
                  <option disabled={rows.length !== 1} value="restore">
                    {t("重新订阅此主题（单人）")}
                  </option>
                  <option disabled={rows.length !== 1} value="unblock">
                    {t("解除全局停发（单人）")}
                  </option>
                </select>
              </label>
              {!global && (
                <label className="field">
                  <span>{t("订阅主题")}</span>
                  <input className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />
                </label>
              )}
              <p className="hint">{t("仅登记已有明确授权的订阅。发现工作邮箱、客户回复或购买均不代表订阅。")}</p>
              <div className="mail-list">
                {rows.map((r) => (
                  <div key={r.id}>{cell(r, email) || "—"}</div>
                ))}
              </div>
              <label className="field">
                <span>{t("许可来源与时间，或停发原因")}</span>
                <input className="input" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
              </label>
              <button
                className="btn"
                disabled={!rows.length || !email || !evidence.trim() || (!global && !topic.trim())}
                onClick={() =>
                  void run(async () => {
                    const scope = global ? "*" : topic;
                    if (recovery) {
                      const recipient = cell(rows[0], email);
                      if (
                        !(await askConfirm(
                          t("已取得 {email} 的新授权，确认恢复？退信或投诉地址不可恢复。", { email: recipient }),
                        ))
                      )
                        return;
                      await CampaignAPI.post("restore", { email: recipient, topic: scope, confirm: true, evidence });
                      toast(t("已保存"));
                    } else {
                      const { skipped } = await CampaignAPI.post<{ skipped: number }>("permission", {
                        emails: rows.map((r) => cell(r, email)),
                        topic: scope,
                        allow: permission === "subscribe",
                        evidence,
                      });
                      toast(
                        skipped ? t("已跳过 {n} 个退订或停发的地址，恢复需单独确认。", { n: skipped }) : t("已保存"),
                      );
                    }
                    setEvidence("");
                  })
                }
              >
                {t("确认更新所选地址")}
              </button>
            </>
          )}
          {tab === "draft" && !review && (
            <>
              <label className="field">
                <span>{t("发件场景")}</span>
                <select
                  className="input"
                  value={purpose}
                  onChange={(e) => {
                    choose(e.target.value as Purpose);
                    setSender("");
                  }}
                >
                  <option value="outreach">{t("客户开发")}</option>
                  <option value="newsletter">Newsletter</option>
                </select>
              </label>
              {common && (
                <label className="field">
                  <span>{t("订阅主题")}</span>
                  <input className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />
                </label>
              )}
              <label className="field">
                <span>{t("活动名称")}</span>
                <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="field">
                <span>{t("发件渠道")}</span>
                <select className="input" value={sender} onChange={(e) => setSender(e.target.value)}>
                  <option value="">{t("请选择")}</option>
                  {choices.map((s) => (
                    <option key={s.id} value={s.id}>
                      {label(s)}
                    </option>
                  ))}
                </select>
              </label>
              {setup && !choices.length && <p className="hint">{t("请先在设置 → 邮件中启用适用的发件渠道。")}</p>}
              {!common && field(t("主题列"), subjectCol, setSubjectCol, true)}
              {(common || !subjectCol) && (
                <label className="field">
                  <span>{t("邮件主题")}</span>
                  <input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} />
                </label>
              )}
              {!common && field(t("正文列"), bodyCol, setBodyCol, true)}
              {(common || !bodyCol) && (
                <label className="field">
                  <span>{t("邮件正文")}</span>
                  <textarea className="textarea" rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
                </label>
              )}
              <label className="field">
                <span>{t("开始提交时间（本地时间，留空立即开始）")}</span>
                <input
                  type="datetime-local"
                  className="input"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </label>
              <button
                className="btn primary"
                disabled={!sender || !rows.length || !email || !title.trim()}
                onClick={() => void run(() => preview())}
              >
                {t("预览收件人与邮件")}
              </button>
              {sender && sender !== "smartlead" && (
                <>
                  <button
                    className="btn ghost"
                    disabled={!rows.length || !title.trim()}
                    onClick={() => void run(() => preview(true))}
                  >
                    {t("预览试发给自己")}
                  </button>
                  <p className="hint">
                    {t("试发仅取第一封，收件人为发件地址。Newsletter 试发也需登记该地址的主题许可。")}
                  </p>
                </>
              )}
            </>
          )}
          {review && (
            <>
              <strong>
                {review.proof && "[TEST] "}
                {title} · {label(review.sender)}
              </strong>
              <p>
                {common ? "Newsletter · " + topic : t("客户开发")} · {(!review.proof && start) || t("立即开始")} ·{" "}
                {t("每 24 小时提交上限")} {review.sender.limit}
              </p>
              <p>{t("可提交 {n} 封，排除 {k} 条", { n: review.letters.length, k: review.excluded.length })}</p>
              <div className="mail-list">
                {review.excluded.map((r, i) => (
                  <p key={i}>
                    {r.email || "—"} · {r.reason}
                  </p>
                ))}
                {review.letters.map((l, i) => (
                  <details key={l.email} open={i === 0}>
                    <summary>{l.email}</summary>
                    <b>{l.subject}</b>
                    <p>{l.body}</p>
                  </details>
                ))}
              </div>
              <p className="hint">
                {sender === "smartlead"
                  ? t("将导入指定活动。Smartlead 控制模板、跟进和退订，运行中的活动可能立即发送。")
                  : t("系统会附上退订链接。投递结果不明时请先核对，避免重发。")}
              </p>
              {review.sender.tracking && <p className="hint">{t("将添加打开追踪图片。检测到打开不代表真人阅读。")}</p>}
              <label>
                <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />{" "}
                {t("已核对内容和收件人，确认符合发送许可与服务商政策。")}
              </label>
              <div className="mail-actions">
                <button
                  className="btn"
                  onClick={() => {
                    setReview(undefined);
                    fail("");
                  }}
                >
                  {t("返回修改")}
                </button>
                <button
                  className="btn primary"
                  disabled={!confirmed || !review.letters.length}
                  onClick={() => void run(approve)}
                >
                  {sender === "smartlead" ? t("确认导入活动") : review.proof ? t("确认试发给自己") : t("确认发送")}
                </button>
              </div>
            </>
          )}
          {tab === "history" && (
            <>
              <div className="mail-actions">
                <button
                  className="btn sm"
                  onClick={() =>
                    void run(async () => {
                      await load();
                      if (selected) await read(selected);
                    })
                  }
                >
                  {t("刷新")}
                </button>
              </div>
              {setup && !setup.campaigns.length && (
                <p className="hint">{table ? t("本表还没有邮件活动。勾选收件人后可准备邮件。") : t("暂无邮件活动")}</p>
              )}
              {setup?.campaigns.map((c) => (
                <article key={c.id}>
                  <strong>{c.title}</strong> · {c.channel} · {states[c.state]}
                  <br />
                  <span className="hint">
                    {formatTime(c.start)} ·{" "}
                    {t("共 {n} 封，排队 {q}，异常或跳过 {x}", { n: c.total, q: c.pending, x: c.problems })}
                  </span>
                  <div className="mail-actions">
                    <button className="btn sm" onClick={() => void run(() => read(c.id))}>
                      {t("明细")}
                    </button>
                    {["active", "paused"].includes(c.state) && (
                      <>
                        <button
                          className="btn sm"
                          onClick={() => void run(() => control(c, c.state === "active" ? "pause" : "resume"))}
                        >
                          {c.state === "active" ? t("暂停") : t("继续")}
                        </button>
                        <button
                          className="btn sm"
                          onClick={async () => {
                            if (await askConfirm(t("取消尚未提交的邮件？"), { danger: true })) void run(() => control(c, "cancel"));
                          }}
                        >
                          {t("取消剩余")}
                        </button>
                      </>
                    )}
                  </div>
                  {c.channel === "smartlead" && <p className="hint">{t("已导入的序列请在 Smartlead 中暂停。")}</p>}
                  {active?.id === c.id && details && (
                    <>
                      <p>
                        {t("检测到打开 {o}，点击 {c}，回复 {r}", {
                          o: details.filter((d) => d.opened).length,
                          c: details.filter((d) => d.clicked).length,
                          r: details.filter((d) => d.replied).length,
                        })}
                      </p>
                      <div className="mail-list">
                        {details.map((d) => (
                          <article key={d.email}>
                            <strong>{d.email}</strong> · {states[d.state]} {d.reason} {d.blocked}
                            {(
                              [
                                ["sent", t("已发送")],
                                ["delivered", t("已送达")],
                                ["opened", t("检测到打开")],
                                ["clicked", t("点击")],
                                ["replied", t("已回复")],
                              ] as const
                            ).map(
                              ([k, l]) =>
                                d[k] && (
                                  <div key={k}>
                                    {l} · {formatTime(d[k])}
                                  </div>
                                ),
                            )}
                          </article>
                        ))}
                      </div>
                    </>
                  )}
                </article>
              ))}
            </>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn ghost" disabled={busy} onClick={dismiss}>
            {t("关闭")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

import { useEffect, useMemo, useState } from "react";
import { auth } from "../lib/api";
import { CampaignAPI } from "../lib/campaigns";
import { useNotes } from "../lib/notes";
import type { RowOut, TableMeta } from "../lib/tables";
import type { Activity, CampaignSetup, Delivery, Preview, Purpose, Sender, TrackingPage } from "../../src/mail/campaignTypes";
import { askConfirm, errorText, formatTime, Modal, toast } from "./common";
import { t } from "../lib/i18n";
import "./campaigns.css";

const label = (s: Sender) =>
  s.name
    ? s.name + " · " + (s.channel === "smartlead" ? "#" + s.campaign : s.from)
    : s.channel === "smartlead"
      ? "Smartlead #" + s.campaign
      : s.channel.toUpperCase() + " · " + s.from;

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

const blockedText = (b: string | null) => {
  if (!b) return "";
  if (b === "bounce") return t("硬退信");
  if (b === "unsubscribe") return t("已退订");
  if (b === "complaint") return t("垃圾投诉");
  return b;
};

type TrackFilter = "all" | "opened_no_reply" | "no_open" | "replied" | "auto_replied" | "blocked";
const EMPTY_TRACKING: TrackingPage = {
  rows: [],
  total: 0,
  hasMore: false,
  counts: { all: 0, openedNoReply: 0, replied: 0, autoReplied: 0, blocked: 0 },
};

export function MailCampaigns({
  table,
  rows,
  sourceSeq,
  initialStep = 1,
  initialParentCampaign = "",
  initialTab,
  onStartFollowup,
  close,
}: {
  table?: TableMeta;
  rows: RowOut[];
  sourceSeq?: number;
  initialStep?: number;
  initialParentCampaign?: string;
  initialTab?: "draft" | "permission" | "history";
  onStartFollowup?: (rowIds: string[], step: number, parentCampaign?: string) => void;
  close: () => void;
}) {
  const cols = (table?.columns ?? []).filter((c) => c.type === "text");
  const detect = (pattern: RegExp) => cols.find((c) => pattern.test(c.name))?.id ?? "";
  const [step, setStep] = useState(initialStep);
  const [parentCampaign, setParentCampaign] = useState(initialParentCampaign);
  const [email, setEmail] = useState(() => detect(/邮箱|e-?mail/i));
  const [subjectCol, setSubjectCol] = useState(() =>
    initialStep > 1
      ? detect(/二封主题|step\s*2.*subject|follow.?up.*subject/i) || detect(/^邮件主题$|^主题$|^subject$/i)
      : detect(/^邮件主题$|^主题$|^subject$/i),
  );
  const [bodyCol, setBodyCol] = useState(() =>
    initialStep > 1
      ? detect(/二封正文|step\s*2.*body|follow.?up.*body/i) || detect(/^邮件正文$|^正文$|^body$/i)
      : detect(/^邮件正文$|^正文$|^body$/i),
  );
  const statusCol = useMemo(() => detect(/验证状态|email.?status|verification/i), [cols]);
  const nameCol = useMemo(() => detect(/^姓名$|^名字$|^name$|联系人/i), [cols]);
  const companyCol = useMemo(() => detect(/^公司$|^company$|组织/i), [cols]);
  const linkedinCol = useMemo(() => detect(/linkedin|档案链接/i), [cols]);

  const [setup, setSetup] = useState<CampaignSetup>();
  const [trackingPage, setTrackingPage] = useState<TrackingPage>(EMPTY_TRACKING);
  const [purpose, choose] = useState<Purpose>("outreach");
  const [sender, setSender] = useState("");
  const [proofEmail, setProofEmail] = useState("");
  const [topic, setTopic] = useState("Newsletter");
  const [title, setTitle] = useState(table?.name ?? "");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [noteId, setNoteId] = useState("");
  const [plainTextOnly, setPlainTextOnly] = useState(false);
  const [start, setStart] = useState("");
  const [permission, setPermission] = useState("subscribe");
  const recovery = permission === "restore" || permission === "unblock";
  const global = permission === "block" || permission === "unblock";
  const [evidence, setEvidence] = useState("");
  const [review, setReview] = useState<Preview>();
  const [confirmed, confirm] = useState(false);
  const [details, setDetails] = useState<Delivery[]>();
  const [selected, setSelected] = useState("");
  const [historyView, setHistoryView] = useState<"activities" | "table">("activities");
  const [trackFilter, setTrackFilter] = useState<TrackFilter>("all");
  const [trackPicked, setTrackPicked] = useState<Set<string>>(() => new Set());
  const [tab, show] = useState<"draft" | "permission" | "history">(
    initialTab ?? (rows.length ? "draft" : "history"),
  );
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");

  const notesMap = useNotes((s) => s.notes);
  const notesLoaded = useNotes((s) => s.loaded);
  const mdNotes = useMemo(
    () =>
      Object.values(notesMap)
        .filter((n) => n.kind === "md")
        .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
        .slice(0, 100),
    [notesMap],
  );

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
  const loadTracking = async (filter: TrackFilter = trackFilter, offset = 0, append = false) => {
    const tr = await CampaignAPI.tracking(table?.id, { filter, limit: 200, offset }).catch(() => EMPTY_TRACKING);
    setTrackingPage((prev) =>
      append ? { ...tr, rows: [...prev.rows, ...tr.rows] } : tr,
    );
  };
  const load = async (filter: TrackFilter = trackFilter) => {
    const [s, tr] = await Promise.all([
      CampaignAPI.setup(table?.id),
      CampaignAPI.tracking(table?.id, { filter, limit: 200, offset: 0 }).catch(() => EMPTY_TRACKING),
    ]);
    setSetup(s);
    setTrackingPage(tr);
  };
  useEffect(() => {
    void run(() => load(trackFilter));
    if (!notesLoaded && !auth.localLibrary) void useNotes.getState().refresh().catch(() => undefined);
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
  const selectedSender = choices.find((s) => s.id === sender);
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
    const pickedNote = common && noteId ? notesMap[noteId] : undefined;
    // P1-03: when a Markdown note is bound, never send stale hidden local body text; let server read authoritative note.
    const letters = (proof ? rows.slice(0, 1) : rows).map((r) => {
      const fullName = nameCol ? cell(r, nameCol) : "";
      const parts = fullName.split(/\s+/).filter(Boolean);
      return {
        row: proof ? "" : r.id,
        email: proof ? "" : cell(r, email),
        subject: pickedNote ? "" : common || !subjectCol ? subject : cell(r, subjectCol),
        body: pickedNote ? "" : common || !bodyCol ? body : cell(r, bodyCol),
        emailStatus: statusCol ? cell(r, statusCol) : undefined,
        firstName: parts[0] || undefined,
        lastName: parts.length > 1 ? parts.slice(1).join(" ") : undefined,
        company: companyCol ? cell(r, companyCol) : undefined,
        linkedin: linkedinCol ? cell(r, linkedinCol) : undefined,
      };
    });
    const result = await CampaignAPI.post<Preview>("preview", {
      proof,
      proofEmail: proof && selectedSender?.channel === "smartlead" ? proofEmail.trim() : undefined,
      purpose,
      sender,
      title,
      topic,
      step: common ? 1 : step,
      parentCampaign: !common && step > 1 ? parentCampaign || undefined : undefined,
      plainTextOnly: common ? false : plainTextOnly,
      table: table?.id,
      tableSeq: sourceSeq,
      rowIds: !proof && table?.id ? rows.map((r) => r.id) : undefined,
      emailCol: email,
      subjectCol: common || pickedNote ? "" : subjectCol,
      bodyCol: common || pickedNote ? "" : bodyCol,
      statusCol,
      nameCol,
      companyCol,
      linkedinCol,
      noteId: pickedNote?.id,
      noteRev: pickedNote?.rev,
      subject: pickedNote ? "" : subject,
      body: pickedNote ? "" : body,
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

  const filteredTracking = trackingPage.rows;
  const canFollowup = (d: Delivery) =>
    d.purpose === "outreach" &&
    !!d.row_id &&
    !!d.sent &&
    !d.replied &&
    !d.blocked &&
    d.state !== "failed" &&
    d.state !== "skipped";

  const gatesBlocked = !review?.proof && (review?.gates?.blockedReasons.length ?? 0) > 0;

  return (
    <Modal title={t("邮件活动")} onClose={() => void dismiss()}>
      <div className="campaign">
        <fieldset disabled={busy}>
          {setup?.mode && setup.mode !== "live" && (
            <div className="campaign-gates">
              <div className="campaign-gate-row campaign-gate-warn">
                <strong>
                  {setup.mode === "off"
                    ? t("这台服务器关闭了对外发信，邮件不会发出")
                    : t("这台服务器处于发信测试模式：只发给你自己和允许名单里的地址")}
                </strong>
              </div>
            </div>
          )}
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
                {t("已选择 {n} 行", { n: rows.length })} · {t("请核对名单。预览会从服务端读取权威表格内容并生成 15 分钟冻结快照。")}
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
                    setParentCampaign("");
                  }}
                >
                  <option value="outreach">{t("客户开发")}</option>
                  <option value="newsletter">Newsletter</option>
                </select>
              </label>
              {!common && (
                <>
                  <label className="field">
                    <span>{t("开发步骤")}</span>
                    <select className="input" value={step} onChange={(e) => setStep(Number(e.target.value))}>
                      <option value={1}>{t("Step 1 · 首封开发信")}</option>
                      <option value={2}>{t("Step 2 · 二次跟进（同线程且自动跳过已回复客户）")}</option>
                    </select>
                  </label>
                  {step > 1 && (
                    <label className="field">
                      <span>{t("关联父活动（须与首封使用同一发件渠道）")}</span>
                      <select
                        className="input"
                        disabled={!sender}
                        value={sender ? parentCampaign : ""}
                        onChange={(e) => setParentCampaign(e.target.value)}
                      >
                        <option value="">{sender ? t("请选择首封开发活动") : t("请先选择发件渠道")}</option>
                        {(sender ? setup?.campaigns ?? [] : [])
                          .filter(
                            (a) =>
                              a.purpose === "outreach" &&
                              !a.proof &&
                              (a.step ?? 1) === 1 &&
                              (a.sent ?? 0) > 0 &&
                              a.sender === sender,
                          )
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.title} ({a.id.slice(0, 8)})
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                </>
              )}
              {common && (
                <>
                  <label className="field">
                    <span>{t("订阅主题")}</span>
                    <input className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />
                  </label>
                  <label className="field">
                    <span>{t("关联知识库 Markdown 笔记（可选，直接作为本期正文）")}</span>
                    <select
                      className="input"
                      value={noteId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setNoteId(next);
                        if (next) {
                          setSubject("");
                          setBody("");
                        }
                      }}
                    >
                      <option value="">{t("手动填写主题与正文")}</option>
                      {mdNotes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.title || n.path}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <label className="field">
                <span>{t("活动名称")}</span>
                <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="field">
                <span>{t("发件渠道")}</span>
                <select
                  className="input"
                  value={sender}
                  onChange={(e) => {
                    const nextSender = e.target.value;
                    setSender(nextSender);
                    if (!nextSender) {
                      setParentCampaign("");
                    } else if (parentCampaign) {
                      const cur = (setup?.campaigns ?? []).find((a) => a.id === parentCampaign);
                      if (
                        !cur ||
                        cur.purpose !== "outreach" ||
                        cur.proof ||
                        (cur.step ?? 1) !== 1 ||
                        (cur.sent ?? 0) <= 0 ||
                        cur.sender !== nextSender
                      ) {
                        setParentCampaign("");
                      }
                    }
                  }}
                >
                  <option value="">{t("请选择")}</option>
                  {choices.map((s) => (
                    <option key={s.id} value={s.id}>
                      {label(s)}
                      {s.status === "live_ready" ? " ✓" : " (" + t("未验活") + ")"}
                    </option>
                  ))}
                </select>
              </label>
              {setup && !choices.length && <p className="hint">{t("请先在设置 → 邮件中启用适用的发件渠道。")}</p>}
              {!common && field(t("主题列"), subjectCol, setSubjectCol, true)}
              {((common && !noteId) || (!common && !subjectCol)) && (
                <label className="field">
                  <span>{t("邮件主题")}</span>
                  <input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} />
                </label>
              )}
              {!common && field(t("正文列"), bodyCol, setBodyCol, true)}
              {((common && !noteId) || (!common && !bodyCol)) && (
                <label className="field">
                  <span>{t("邮件正文")}</span>
                  <textarea className="textarea" rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
                </label>
              )}
              {!common && selectedSender && selectedSender.channel !== "smartlead" && (
                <label>
                  <input
                    type="checkbox"
                    checked={plainTextOnly}
                    onChange={(e) => setPlainTextOnly(e.target.checked)}
                  />{" "}
                  {t("纯文本优先发送（关闭 HTML 与打开追踪像素，保留纯文本退订入口）")}
                </label>
              )}
              {selectedSender?.channel === "smartlead" && selectedSender.status !== "live_ready" && (
                <label className="field">
                  <span>{t("Smartlead 回调验活测试邮箱（仅允许内部白名单或已连接邮箱）")}</span>
                  <input
                    className="input"
                    value={proofEmail}
                    onChange={(e) => setProofEmail(e.target.value)}
                    placeholder="you@company.com"
                  />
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
              <div className="mail-actions">
                <button
                  className="btn primary"
                  disabled={!sender || !rows.length || !email || !title.trim()}
                  onClick={() => void run(() => preview())}
                >
                  {t("预览收件人与邮件")}
                </button>
                {selectedSender && (selectedSender.channel !== "smartlead" || proofEmail.trim()) && (
                  <button
                    className="btn ghost"
                    disabled={!title.trim() || (!rows.length && !noteId)}
                    onClick={() => void run(() => preview(true))}
                  >
                    {selectedSender.channel === "smartlead" ? t("预览导入测试邮箱") : t("预览试发给自己")}
                  </button>
                )}
              </div>
              {selectedSender && selectedSender.channel !== "smartlead" && (
                <p className="hint">
                  {t("试发仅取第一封，收件人为发件地址。首次试发成功后发信渠道才算就绪；Newsletter 试发也需登记该地址的主题许可。")}
                </p>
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
                {common ? "Newsletter · " + topic : t("客户开发") + " · Step " + (review.step ?? 1)} ·{" "}
                {(!review.proof && start ? formatTime(new Date(start).getTime()) : t("立即开始"))} ·{" "}
                {t("每 24 小时提交上限")} {review.sender.limit}
              </p>
              {review.gates && (
                <div className="campaign-gates">
                  <div className={"campaign-gate-row " + (review.gates.mode === "off" ? "campaign-gate-err" : review.gates.mode === "sandbox" ? "campaign-gate-warn" : "campaign-gate-ok")}>
                    <span>{review.gates.mode === "off" ? "✕" : "✓"}</span>
                    <span>{review.gates.mode === "off" ? t("这台服务器关闭了对外发信，邮件不会发出") : review.gates.mode === "sandbox" ? t("这台服务器处于发信测试模式：只发给你自己和允许名单里的地址") : t("这台服务器可以对外发信")}</span>
                  </div>
                  <div className={"campaign-gate-row " + (review.proof || review.gates.channelReady ? "campaign-gate-ok" : "campaign-gate-err")}>
                    <span>{review.proof || review.gates.channelReady ? "✓" : "✕"}</span>
                    <span>
                      {t("发信渠道")}：{review.gates.channelStatus === "live_ready" ? t("已就绪") : review.gates.channelStatus === "proof_only" ? t("待验活") : t("未验活")}
                    </span>
                  </div>
                  {review.gates.blockedReasons.map((r, i) => (
                    <div key={i} className="campaign-gate-row campaign-gate-err">
                      <span>✕</span>
                      <span>{r}</span>
                    </div>
                  ))}
                  {(review.warnings ?? []).map((w, i) => (
                    <div key={i} className="campaign-gate-row campaign-gate-warn">
                      <span>!</span>
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}
              <p>{t("可提交 {n} 封，排除 {k} 条", { n: review.letters.length, k: review.excluded.length })}</p>
              <div className="mail-list">
                {review.excluded.map((r, i) => (
                  <p key={i}>
                    {r.email || "—"} · {r.reason}
                  </p>
                ))}
                {review.letters.map((l, i) => (
                  <details key={l.email} open={i === 0}>
                    <summary>
                      {l.email}
                      {l.inReplyTo ? " · " + t("同线程回复") : ""}
                    </summary>
                    <b>{l.subject}</b>
                    <p>{l.body}</p>
                  </details>
                ))}
              </div>
              <p className="hint">
                {review.sender.channel === "smartlead"
                  ? t("将导入指定活动。Smartlead 控制模板、跟进和退订，运行中的活动可能立即发送。")
                  : !common && (plainTextOnly || review.sender.plainTextOnly)
                    ? t("当前为纯文本模式：不含 HTML 与打开追踪像素，正文末尾保留纯文本退订链接。投递结果不明时请先核对，避免重发。")
                    : t("系统会附上退订链接。投递结果不明时请先核对，避免重发。")}
              </p>
              {review.sender.tracking && !(!common && (plainTextOnly || review.sender.plainTextOnly)) && (
                <p className="hint">{t("将添加打开追踪图片。检测到打开不代表真人阅读。")}</p>
              )}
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
                  disabled={!confirmed || !review.letters.length || gatesBlocked}
                  onClick={() => void run(approve)}
                >
                  {review.sender.channel === "smartlead"
                    ? t("确认导入活动")
                    : review.proof
                      ? t("确认试发给自己")
                      : t("确认发送")}
                </button>
              </div>
            </>
          )}
          {tab === "history" && (
            <>
              <div className="mail-actions">
                <button
                  className={"btn sm " + (historyView === "activities" ? "primary" : "ghost")}
                  onClick={() => setHistoryView("activities")}
                >
                  {t("按活动查看")}
                </button>
                <button
                  className={"btn sm " + (historyView === "table" ? "primary" : "ghost")}
                  onClick={() => setHistoryView("table")}
                >
                  {t("追踪表格（{n}）", { n: trackingPage.counts.all })}
                </button>
                <button
                  className="btn sm"
                  onClick={() =>
                    void run(async () => {
                      await load(trackFilter);
                      if (selected) await read(selected);
                    })
                  }
                >
                  {t("刷新")}
                </button>
              </div>

              {historyView === "table" ? (
                <>
                  <div className="campaign-kpis">
                    <div className="campaign-kpi">
                      <small>{t("总投递")}</small>
                      <strong>{trackingPage.counts.all}</strong>
                    </div>
                    <div className="campaign-kpi">
                      <small>{t("已打开未回复")}</small>
                      <strong>{trackingPage.counts.openedNoReply}</strong>
                    </div>
                    <div className="campaign-kpi">
                      <small>{t("已回复")}</small>
                      <strong>{trackingPage.counts.replied}</strong>
                    </div>
                    <div className="campaign-kpi">
                      <small>{t("自动回复")}</small>
                      <strong>{trackingPage.counts.autoReplied}</strong>
                    </div>
                    <div className="campaign-kpi">
                      <small>{t("退信 / 停发")}</small>
                      <strong>{trackingPage.counts.blocked}</strong>
                    </div>
                  </div>

                  <div className="mail-actions">
                    {(
                      [
                        ["all", t("全部")],
                        ["opened_no_reply", t("已打开未回复")],
                        ["no_open", t("未打开")],
                        ["replied", t("已回复")],
                        ["auto_replied", t("自动回复")],
                        ["blocked", t("退信 / 停发")],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        className={"btn sm " + (trackFilter === k ? "primary" : "ghost")}
                        onClick={() => {
                          setTrackFilter(k);
                          setTrackPicked(new Set());
                          void run(() => loadTracking(k, 0, false));
                        }}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  {onStartFollowup && (
                    <div className="mail-actions">
                      <button
                        className="btn sm"
                        onClick={() => {
                          const next = new Set(
                            filteredTracking
                              .filter(canFollowup)
                              .map((d) => d.row_id!),
                          );
                          setTrackPicked(next);
                        }}
                      >
                        {t("全选当前待跟进")}
                      </button>
                      <button
                        className="btn sm primary"
                        disabled={!trackPicked.size}
                        onClick={() => {
                          const pickedDeliveries = filteredTracking.filter((d) => d.row_id && trackPicked.has(d.row_id));
                          const campIds = new Set(pickedDeliveries.map((d) => d.campaign_id).filter((x): x is string => !!x));
                          const commonParent = campIds.size === 1 ? [...campIds][0] : undefined;
                          if (commonParent) setParentCampaign(commonParent);
                          onStartFollowup([...trackPicked], 2, commonParent);
                          close();
                        }}
                      >
                        {t("为选中的 {n} 人起草 Step 2 跟进", { n: trackPicked.size })}
                      </button>
                    </div>
                  )}

                  {!filteredTracking.length ? (
                    <p className="hint">{t("当前筛选条件下暂无投递记录。")}</p>
                  ) : (
                    <>
                      <div className="campaign-table-wrap">
                        <table className="campaign-table">
                          <thead>
                            <tr>
                              {onStartFollowup && <th />}
                              <th>{t("收件人")}</th>
                              <th>{t("活动 / 步骤")}</th>
                              <th>{t("状态")}</th>
                              <th>{t("互动")}</th>
                              <th>{t("回复 / 拦截")}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredTracking.map((d, idx) => {
                              const canPick = canFollowup(d);
                              return (
                                <tr key={`${d.campaign_id ?? ""}:${d.email}:${idx}`}>
                                  {onStartFollowup && (
                                    <td>
                                      <input
                                        type="checkbox"
                                        disabled={!canPick}
                                        checked={!!d.row_id && trackPicked.has(d.row_id)}
                                        onChange={(e) => {
                                          if (!d.row_id) return;
                                          const next = new Set(trackPicked);
                                          if (e.target.checked) next.add(d.row_id);
                                          else next.delete(d.row_id);
                                          setTrackPicked(next);
                                        }}
                                      />
                                    </td>
                                  )}
                                  <td>
                                    <strong>{d.email}</strong>
                                  </td>
                                  <td>
                                    <div>{d.campaign_title || d.channel}</div>
                                    <small>Step {d.step ?? 1}</small>
                                  </td>
                                  <td>
                                    {states[d.state]}
                                    {d.sent && <div>{formatTime(d.sent)}</div>}
                                    {d.reason && <div className="hint">{d.reason}</div>}
                                  </td>
                                  <td>
                                    {d.opened ? (
                                      <div>
                                        {t("打开")} ×{d.open_count || 1}
                                    </div>
                                  ) : (
                                    <span>—</span>
                                  )}
                                  {d.clicked && (
                                    <div>
                                      {t("点击")} ×{d.click_count || 1}
                                    </div>
                                  )}
                                </td>
                                <td>
                                  {d.replied && (
                                    <div className="campaign-gate-ok">
                                      <strong>{d.reply_intent || t("已回复")}</strong>
                                      {d.reply_snippet && <div className="hint">{d.reply_snippet}</div>}
                                    </div>
                                  )}
                                  {!d.replied && d.auto_replied && (
                                    <div className="campaign-gate-warn">{t("自动回复 (OOO)")}</div>
                                  )}
                                  {d.blocked && <div className="campaign-gate-err">{blockedText(d.blocked)}</div>}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    {trackingPage.hasMore && (
                      <div className="mail-actions">
                        <button
                          className="btn sm ghost"
                          onClick={() => void run(() => loadTracking(trackFilter, trackingPage.rows.length, true))}
                        >
                          {t("加载更多（已显示 {n} / {total}）", {
                            n: trackingPage.rows.length,
                            total: trackingPage.total,
                          })}
                        </button>
                      </div>
                    )}
                    </>
                  )}
                </>
              ) : (
                <>
                  {setup && !setup.campaigns.length && (
                    <p className="hint">{table ? t("本表还没有邮件活动。勾选收件人后可准备邮件。") : t("暂无邮件活动")}</p>
                  )}
                  {setup?.campaigns.map((c) => (
                    <article key={c.id}>
                      <strong>{c.title}</strong> · {c.channel} · Step {c.step ?? 1} · {states[c.state]}
                      {c.pause_reason && <div className="campaign-gate-err">{c.pause_reason}</div>}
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
                                if (await askConfirm(t("取消尚未提交的邮件？"), { danger: true }))
                                  void run(() => control(c, "cancel"));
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
                            {" · "}
                            {t("退信 {b}，退订 {u}", {
                              b: details.filter((d) => d.blocked === "bounce").length,
                              u: details.filter((d) => d.blocked === "unsubscribe").length,
                            })}
                          </p>
                          <div className="mail-list">
                            {details.map((d) => (
                              <article key={d.email}>
                                <strong>{d.email}</strong> · {states[d.state]} {d.reason} {blockedText(d.blocked)}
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
                                {d.auto_replied && (
                                  <div>
                                    {t("自动回复 (OOO)")} · {formatTime(d.auto_replied)}
                                  </div>
                                )}
                                {d.reply_intent && (
                                  <div>
                                    {d.reply_intent}
                                    {d.reply_snippet ? "：" + d.reply_snippet : ""}
                                  </div>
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

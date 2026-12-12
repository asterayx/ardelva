// 会议笔记（网页）：侧栏「日程」页签（今天、明天、之后 7 天，每个日程可以「记笔记」）、
// 会议笔记上方的录音条（录音、转写进度、转写稿、导入转写、整理笔记）、整理笔记的预览。
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "wouter/use-browser-location";
import { Check, FileAudio, FileText, FileUp, Loader2, Mic, MonitorSpeaker, NotebookPen, Plus, RotateCcw, Sparkles, Square, X } from "lucide-react";
import { CalAPI, addDays, fmtDay, fmtTime, startOfDay, ymd, type CalCalendar, type CalEvent } from "../../lib/calendar";
import { lang, t, tx } from "../../lib/i18n";
import { MeetingsAPI, elapsed, meetingOfNote, useMeetings, useRecorder, type Meeting, type MeetingInput } from "../../lib/meetings";
import { blockDiff, compactDiff, lineDiff } from "../../lib/linediff";
import { useStore } from "../../lib/store";
import { NotesAPI, type NoteMeta } from "../../lib/notes";
import { setPendingCursor } from "./Templates";
import { Markdown } from "../../markdown/Markdown";
import { Modal, errorText, useConfirm } from "../common";
import type { EditorHandle } from "./NoteEditor";

/// 日程对应的会议输入（网页上的日程来自服务器同步的日历）
export function eventMeetingInput(e: CalEvent, calendar?: CalCalendar): MeetingInput {
  return {
    eventKey: `cal:${e.id}`, title: e.title || (lang === "en" ? "Meeting" : "会议"), start: e.allDay ? null : e.start, end: e.allDay ? null : e.end, allDay: e.allDay,
    calendar: calendar?.name ?? null, location: e.location || null,
    attendees: e.attendees.map((a) => a.name || a.email.split("@")[0]).filter(Boolean),
    people: e.attendees.map((a) => ({ name: a.name, email: a.email || null })),
  };
}

export const meetingForEvent = (list: Meeting[], e: CalEvent) => list.find((m) => m.eventKey === `cal:${e.id}`) ?? null;

/// 打开会议笔记；新建的把光标放到最后，直接就能记
async function goToMeeting(r: { meeting: Meeting; created: boolean }) {
  if (r.created) {
    try { const n = await NotesAPI.read(r.meeting.noteId); setPendingCursor(r.meeting.noteId, (n.content ?? "").length); } catch { /* 打开时再读 */ }
  }
  navigate(`/notes/${r.meeting.noteId}`);
}

/// 打开（没有就新建）日程的会议笔记
export async function openEventNote(e: CalEvent, calendar?: CalCalendar) {
  await goToMeeting(await MeetingsAPI.open(eventMeetingInput(e, calendar)));
}

const dayName = (day: number, today: number) => {
  if (day === today) return t("今天");
  if (day === addDays(today, 1)) return t("明天");
  return fmtDay(day);
};

// MARK: 侧栏「日程」

/// skipToday：「计划 → 今天」左边上面已经是今天的时间网格，这里只列之后几天
export function AgendaPanel({ activeId, skipToday }: { activeId?: string; skipToday?: boolean }) {
  const version = useStore((s) => s.calendarVersion);
  const meetings = useMeetings((s) => s.list);
  const [data, setData] = useState<{ events: CalEvent[]; calendars: CalCalendar[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const today = startOfDay(Date.now());
  useEffect(() => { void useMeetings.getState().refresh(); }, []);
  useEffect(() => {
    let live = true;
    CalAPI.events(today, addDays(today, 8)).then((r) => { if (live) setData(r); }).catch((e) => { if (live) setErr(errorText(e)); });
    return () => { live = false; };
  }, [today, version]);

  const cal = useMemo(() => new Map((data?.calendars ?? []).map((c) => [c.id, c])), [data]);
  const days = useMemo(() => {
    const out: { day: number; items: CalEvent[] }[] = [];
    if (!data) return out;
    const list = data.events.filter((e) => e.status !== "CANCELLED" && cal.get(e.calendar)?.enabled !== false);
    for (let d = skipToday ? addDays(today, 1) : today; d < addDays(today, 8); d = addDays(d, 1)) {
      const end = addDays(d, 1);
      const items = list.filter((e) => (e.allDay ? (e.startDate ?? "") <= ymd(d) && ymd(d) < (e.endDate ?? "") : e.start >= d && e.start < end))
        .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start);
      if (items.length || d === today) out.push({ day: d, items });
    }
    return out;
  }, [data, cal, today, skipToday]);

  const go = async (key: string, f: () => Promise<void>) => {
    setBusy(key);
    setErr(null);
    try { await f(); } catch (e) { setErr(errorText(e)); } finally { setBusy(null); }
  };
  const adHoc = () => go("adhoc", async () => {
    await goToMeeting(await MeetingsAPI.open({ title: "", start: Date.now() }));
  });

  return (
    <div className="agenda-panel">
      <button className="btn ghost sm agenda-adhoc" disabled={busy === "adhoc"} onClick={() => void adHoc()}><Plus size={14} />{t("临时会议（不在日历里）")}</button>
      {err && <div className="todo-err">{err}</div>}
      {!data ? <div className="empty">{err ? "" : t("正在载入日程…")}</div>
        : data.calendars.length === 0 ? <div className="empty">{tx("还没有连接日历。{link}后，这里会列出最近的日程，点「记笔记」就能开始会议记录。", { link: <a href="/settings#calendar" onClick={(e) => { e.preventDefault(); navigate("/settings#calendar"); }}>{t("到设置里连接")}</a> })}</div>
        : days.map((g) => (
          <div key={g.day} className="todo-group">
            <div className="todo-group-head"><span>{dayName(g.day, today)}</span><small>{g.items.length || ""}</small></div>
            {g.items.length === 0 && <div className="agenda-none">{t("没有日程")}</div>}
            {g.items.map((e) => {
              const m = meetingForEvent(meetings, e);
              const c = cal.get(e.calendar);
              const now = Date.now();
              const live = !e.allDay && e.start <= now + 5 * 60_000 && e.end > now;
              return (
                <div key={e.id} className={`agenda-row ${e.selfStatus === "DECLINED" ? "declined" : ""} ${m && m.noteId === activeId ? "active" : ""}`}>
                  <i style={{ background: c?.color || "var(--accent)" }} />
                  <div className="agenda-main">
                    <span className="agenda-title">{e.title || t("（无标题）")}</span>
                    <small>{e.allDay ? t("全天") : `${fmtTime(e.start)}–${fmtTime(e.end)}`}{e.location ? ` · ${e.location}` : ""}{live ? ` · ${t("进行中")}` : ""}</small>
                  </div>
                  {m ? (
                    <button className="btn ghost sm" onClick={() => navigate(`/notes/${m.noteId}`)} title={m.notePath ?? ""}><FileText size={13} />{t("笔记")}</button>
                  ) : (
                    <button className={`btn sm ${live ? "primary" : "ghost"}`} disabled={busy === e.id} onClick={() => void go(e.id, () => openEventNote(e, c))}>
                      {busy === e.id ? <Loader2 size={13} className="spin" /> : <NotebookPen size={13} />}{t("记笔记")}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
    </div>
  );
}

// MARK: 录音条

/// meetingPage：这篇是「会议」类型（比如从会议模板新建的），还没开始会议记录时也显示录音条，点「开始录音」/「导入转写」时再登记成会议
export function MeetingBar({ note, editor, onError, meetingPage }: { note: NoteMeta; editor: () => EditorHandle | null; onError: (msg: string) => void; meetingPage?: boolean }) {
  const meetings = useMeetings((s) => s.list);
  const version = useStore((s) => s.meetingsVersion);
  const rec = useRecorder();
  const confirm = useConfirm();
  const listed = meetingOfNote(meetings, note.id);
  const [m, setM] = useState<Meeting | null>(listed);
  const [menu, setMenu] = useState(false);
  const [importing, setImporting] = useState(false);
  const [audioUp, setAudioUp] = useState<{ name: string; pct: number } | null>(null);
  const audioInput = useRef<HTMLInputElement>(null);
  const [enhancing, setEnhancing] = useState(false);
  const [, tick] = useState(0);
  // 从转写稿点「整理笔记」跳过来的（?enhance=1）：会议笔记打开后直接弹出整理
  useEffect(() => {
    if (!m || m.noteId !== note.id || !new URLSearchParams(location.search).has("enhance")) return;
    history.replaceState(history.state, "", location.pathname);
    setEnhancing(true);
  }, [m?.id, note.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setM(listed); }, [listed?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 录音时的提示（共享里没声音、只录麦克风；麦克风断开了）：显示在笔记上方
  useEffect(() => {
    if (!rec.error || !m || rec.meetingId && rec.meetingId !== m.id) return;
    onError(rec.error);
    useRecorder.setState({ error: null });
  }, [rec.error]); // eslint-disable-line react-hooks/exhaustive-deps
  // 转写进度
  useEffect(() => {
    if (!listed) return;
    let live = true;
    MeetingsAPI.get(listed.id).then((x) => { if (live) setM(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [listed?.id, version, rec.queued]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!rec.meetingId) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [rec.meetingId]);

  if (!m && !meetingPage) return null;
  /// 导入音频：先登记成会议，再上传（服务器切段后和录音一样转写）
  const importAudio = async (f: File) => {
    setAudioUp({ name: f.name, pct: 0 });
    try {
      const mt = await ensure();
      await MeetingsAPI.importAudio(mt.id, f, (done, total) => setAudioUp({ name: f.name, pct: total ? done / total : 0 }));
      setM(await MeetingsAPI.get(mt.id));
    } catch (e) { onError(errorText(e)); } finally { setAudioUp(null); }
  };
  const audioButton = <>
    <button className="btn ghost sm" disabled={!!audioUp} onClick={() => audioInput.current?.click()} title={t("会议录音、电话录音、手机录音等音频文件，转写进转写稿")}><FileAudio size={13} />{t("导入音频")}</button>
    <input ref={audioInput} type="file" hidden accept="audio/*,video/mp4,video/quicktime,.m4a,.mp3,.wav,.aac,.ogg,.opus,.flac,.amr,.webm,.3gp,.wma"
      onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void importAudio(f); }} />
  </>;
  const audioStat = audioUp && <><Loader2 size={12} className="spin" />{audioUp.pct < 1 ? t("正在上传音频 {pct}%", { pct: Math.round(audioUp.pct * 100) }) : t("正在上传音频…")} · </>;
  const mine = !!m && rec.meetingId === m.id;
  const other = rec.meetingId && !mine;
  const canShare = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia && !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  /// 还不是会议：先登记（建转写稿、写进属性），再录音或导入
  const ensure = async (): Promise<Meeting> => {
    if (m) return m;
    const r = await MeetingsAPI.open({ noteId: note.id });
    setM(r.meeting);
    return r.meeting;
  };
  const start = async (sys: boolean) => {
    setMenu(false);
    // 别的设备（Mac 录音助手、手机、另一个浏览器）正在录：先问一下，免得同一场会录两份、转写稿重复
    const busy = (await MeetingsAPI.recordingElsewhere())[0];
    if (busy && !await confirm.ask(t("「{title}」正在录音（{device}）", { title: busy.meeting.title, device: busy.device ?? t("另一台设备") }), {
      body: t("再在这里录一份，转写稿里会出现重复的内容。仍要开始录音吗？"), confirm: t("仍要开始"),
    })) return;
    try { await rec.start(await ensure(), sys); } catch (e) { onError(errorText(e)); }
  };
  const startButton = (
    <div className="rec-start">
      <button className="btn sm primary" disabled={!!other} onClick={() => (canShare ? setMenu((v) => !v) : void start(false))} title={other ? t("正在录「{title}」", { title: rec.title }) : ""}>
        <Mic size={13} />{m && m.chunks.done + m.chunks.pending + m.chunks.failed ? t("继续录音") : t("开始录音")}
      </button>
      {menu && (
        <div className="rec-menu" onMouseLeave={() => setMenu(false)}>
          <button onClick={() => void start(false)}><Mic size={15} /><span><b>{t("只录麦克风")}</b><small>{t("现场开会，或者会议声音从扬声器外放")}</small></span></button>
          <button onClick={() => void start(true)}><MonitorSpeaker size={15} /><span><b>{t("麦克风 + 会议声音")}</b><small>{t("网页版会议（Google Meet、Teams、飞书网页版等）：共享会议所在的标签页，勾选「分享标签页音频」")}</small></span></button>
        </div>
      )}
    </div>
  );
  if (!m) {
    return (
      <div className="meeting-bar">
        {startButton}
        {other && <span className="muted">{t("正在录「{title}」", { title: rec.title })}</span>}
        <span className="meeting-stat">{audioStat}{t("录音、导入转写后可以「整理笔记」")}</span>
        <span className="grow" />
        {audioButton}
        <button className="btn ghost sm" onClick={() => void ensure().then(() => setImporting(true)).catch((e) => onError(errorText(e)))}><FileUp size={13} />{t("导入转写")}</button>
        {confirm.node}
      </div>
    );
  }
  const isTranscript = m.transcriptId === note.id;
  const c = m.chunks;
  return (
    <div className={`meeting-bar ${mine ? "recording" : ""}`}>
      {mine ? (
        <>
          <button className="btn sm danger-soft" onClick={() => void rec.stop()}><Square size={12} fill="currentColor" />{t("停止")}</button>
          <span className="rec-dot" />
          <span className="rec-time">{elapsed(Date.now() - rec.startedAt)}</span>
          <span className="rec-level"><i style={{ width: `${Math.round(rec.level * 100)}%` }} /></span>
          <span className="muted">{rec.mixed ? t("麦克风 + 会议声音") : t("麦克风")}</span>
        </>
      ) : startButton}
      {other && <span className="muted">{t("正在录「{title}」", { title: rec.title })}</span>}
      <span className="meeting-stat">
        {audioStat}
        {!!m.imports?.pending && <><Loader2 size={12} className="spin" />{t("正在切分音频")} · </>}
        {c.pending > 0 && <><Loader2 size={12} className="spin" />{t("转写中 {n} 段", { n: c.pending })} · </>}
        {mine && rec.queued > 0 && <>{t("待上传 {n} 段", { n: rec.queued })} · </>}
        {c.done > 0 && <>{t("已转写 {time}", { time: elapsed(c.recordedMs) })}</>}
        {c.failed > 0 && <span className="warn"> · {t("{n} 段失败", { n: c.failed })}</span>}
        {m.imports?.failed.map((f) => (
          <span key={f.name} className="warn" title={f.error}> · {t("「{name}」没能导入：{error}", { name: f.name, error: f.error })}
            <button className="icon-btn xs" aria-label={t("知道了")} title={t("知道了")} onClick={() => void MeetingsAPI.clearAudioErrors(m.id).then(() => MeetingsAPI.get(m.id)).then(setM).catch(() => undefined)}><X size={11} /></button>
          </span>
        ))}
      </span>
      {mine && rec.uploadError && <span className="warn">{rec.uploadError}</span>}
      <span className="grow" />
      {isTranscript
        ? m.notePath && <button className="btn ghost sm" onClick={() => navigate(`/notes/${m.noteId}`)}><NotebookPen size={13} />{t("会议笔记")}</button>
        : m.transcriptPath && <button className="btn ghost sm" onClick={() => navigate(`/notes/${m.transcriptId}`)}><FileText size={13} />{t("转写稿")}</button>}
      {audioButton}
      <button className="btn ghost sm" onClick={() => setImporting(true)}><FileUp size={13} />{t("导入转写")}</button>
      {/* 在转写稿上点：回到会议笔记再整理（纪要写进会议笔记，不写进转写稿） */}
      <button className="btn ghost sm ai-btn" onClick={() => (isTranscript ? navigate(`/notes/${m.noteId}?enhance=1`) : setEnhancing(true))}
        title={t("把你记的要点和转写稿合成纪要")}><Sparkles size={13} />{t("整理笔记")}</button>
      {importing && <ImportModal meeting={m} onClose={() => setImporting(false)} />}
      {enhancing && <EnhanceModal meeting={m} editor={editor} onClose={() => setEnhancing(false)} />}
      {confirm.node}
    </div>
  );
}

/// 录音中、但看的不是那场会议的笔记：侧栏上方的提示
export function RecordingPill() {
  const rec = useRecorder();
  const meetings = useMeetings((s) => s.list);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!rec.meetingId) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [rec.meetingId]);
  if (!rec.meetingId) return null;
  const m = meetings.find((x) => x.id === rec.meetingId);
  return (
    <button className="rec-pill" onClick={() => m && navigate(`/notes/${m.noteId}`)}>
      <span className="rec-dot" />{t("录音中 {time}", { time: elapsed(Date.now() - rec.startedAt) })} · {rec.title}
    </button>
  );
}

// MARK: 导入转写

function ImportModal({ meeting, onClose }: { meeting: Meeting; onClose: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const run = async (f: () => Promise<{ lines: number }>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      onClose();
      navigate(`/notes/${meeting.transcriptId}`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={t("导入转写")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn ghost" disabled={busy} onClick={() => file.current?.click()}><FileUp size={14} />{t("选文件…")}</button>
      <button className="btn primary" disabled={busy || !text.trim()} onClick={() => void run(() => MeetingsAPI.importText(meeting.id, text))}>{t("导入")}</button>
    </>}>
      <p className="page-sub" style={{ marginTop: 0 }}>{t("把飞书妙记、腾讯会议、Zoom、Teams 导出的转写（txt、docx、vtt、srt）导入到这场会议的转写稿，说话人和时间会尽量保留。也可以直接粘贴文字：")}</p>
      <textarea className="input" rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder={t("张三 00:00:05\n大家好，今天说一下排期。\n\n李四 00:00:12\n好的……")} />
      <input ref={file} type="file" hidden accept=".txt,.docx,.vtt,.srt,.md,text/plain,text/vtt"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(() => MeetingsAPI.importFile(meeting.id, f)); }} />
      {busy && <p className="muted"><Loader2 size={13} className="spin" /> {t("正在导入…")}</p>}
      {err && <div className="todo-err">{err}</div>}
    </Modal>
  );
}

// MARK: 整理笔记

function EnhanceModal({ meeting, editor, onClose }: { meeting: Meeting; editor: () => EditorHandle | null; onClose: () => void }) {
  const [phase, setPhase] = useState<{ k: "running"; chars: number } | { k: "result"; content: string } | { k: "error"; msg: string }>({ k: "running", chars: 0 });
  const [mode, setMode] = useState<"render" | "source">(() => (localStorage.getItem("ardelva.aiEditView") === "source" ? "source" : "render"));
  const snap = useRef<string>("");
  const abort = useRef<AbortController | null>(null);

  const run = async () => {
    const v = editor()?.view;
    if (!v) { setPhase({ k: "error", msg: t("请先打开会议笔记") }); return; }
    snap.current = v.state.doc.toString();
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    let chars = 0;
    setPhase({ k: "running", chars: 0 });
    try {
      const r = await MeetingsAPI.enhance(meeting.id, snap.current, { signal: ac.signal, onDelta: (d) => { chars += d.length; setPhase({ k: "running", chars }); } });
      if (!ac.signal.aborted) setPhase({ k: "result", content: r.content });
    } catch (e) {
      if (ac.signal.aborted) return;
      // 连接断了（手机锁屏、切走、网络切换）：服务器还在整理，等它做完取结果
      for (let i = 0; i < 200 && !ac.signal.aborted; i++) {
        const s = await MeetingsAPI.enhanceState(meeting.id).catch(() => null);
        if (ac.signal.aborted) return;
        if (s?.status === "done" && s.result) { setPhase({ k: "result", content: s.result.content }); return; }
        if (s?.status === "failed") { setPhase({ k: "error", msg: s.error ?? errorText(e) }); return; }
        if (s && s.status !== "running") break;
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (!ac.signal.aborted) setPhase({ k: "error", msg: errorText(e) });
    }
  };
  useEffect(() => { void run(); return () => abort.current?.abort(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const accept = () => {
    if (phase.k !== "result") return;
    const h = editor();
    const v = h?.view;
    if (!h || !v) return;
    if (v.state.doc.toString() !== snap.current) { setPhase({ k: "error", msg: t("整理期间笔记又改过了，请重新生成") }); return; }
    h.replaceAll(phase.content, 0);
    void MeetingsAPI.clearEnhance(meeting.id);
    onClose();
  };
  const diff = useMemo(() => phase.k !== "result" ? []
    : mode === "source" ? compactDiff(lineDiff(snap.current, phase.content)) : blockDiff(snap.current, phase.content), [phase, mode]);
  // 放弃或取消：服务器上的结果（或者正在做的）不要了
  const close = () => { abort.current?.abort(); void MeetingsAPI.clearEnhance(meeting.id); onClose(); };

  return (
    <Modal title={t("整理笔记")} onClose={close} actions={<>
      <button className="btn ghost" onClick={close}>{phase.k === "result" ? t("放弃") : t("取消")}</button>
      {phase.k !== "running" && <button className="btn ghost" onClick={() => void run()}><RotateCcw size={13} />{t("重新生成")}</button>}
      {phase.k === "result" && <button className="btn primary" onClick={accept}><Check size={14} />{t("接受")}</button>}
    </>}>
      <div className="enhance-modal">
        {phase.k === "running" && (
          <p className="muted"><Loader2 size={14} className="spin" /> {phase.chars ? t("正在结合转写稿整理你的笔记（{n} 字）", { n: phase.chars }) : t("正在结合转写稿整理你的笔记…")}</p>
        )}
        {phase.k === "error" && <div className="todo-err">{phase.msg}</div>}
        {phase.k === "result" && (
          <>
            <div className="ai-edit-bar">
              <span className="ai-edit-summary">{t("你写的每一条都保留了；原始记录放在最后的折叠块里。时间点可以点开转写稿对应的段落。")}</span>
              <div className="seg">
                <button className={mode === "render" ? "on" : ""} onClick={() => { setMode("render"); localStorage.setItem("ardelva.aiEditView", "render"); }}>{t("效果")}</button>
                <button className={mode === "source" ? "on" : ""} onClick={() => { setMode("source"); localStorage.setItem("ardelva.aiEditView", "source"); }}>{t("源码")}</button>
              </div>
            </div>
            {mode === "render" ? (
              <div className="ai-diff ai-render enhance-diff">
                {diff.map((d, i) => d.kind === "skip"
                  ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 段没变", { n: d.count })}</div>
                  : <div key={i} className={`ai-block ${d.kind}`}>
                      {d.kind !== "same" && <span className="ai-block-tag">{d.kind === "add" ? t("新") : t("删")}</span>}
                      <Markdown text={renderable(d.text)} />
                    </div>)}
              </div>
            ) : (
              <div className="ai-diff enhance-diff">
                {diff.map((d, i) => d.kind === "skip"
                  ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 行没变", { n: d.count })}</div>
                  : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function renderable(block: string): string {
  if (/^---\n[\s\S]*\n---$/.test(block)) return "```yaml\n" + block.slice(4, -4) + "\n```";
  return block.replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "`$2`").replace(/!?\[\[([^\]]+)\]\]/g, "$1");
}

/// 日历事件详情里：这个日程的会议笔记 / 转写稿，或者「记笔记」
export function EventMeetingLinks({ event, calendar }: { event: CalEvent; calendar?: CalCalendar }) {
  const meetings = useMeetings((s) => s.list);
  const loaded = useMeetings((s) => s.loaded);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (!loaded) void useMeetings.getState().refresh(); }, [loaded]);
  const m = meetingForEvent(meetings, event);
  return (
    <div className="cal-meeting">
      <NotebookPen size={14} />
      {m ? (
        <>
          {m.notePath && <a href={`/notes/${m.noteId}`} onClick={(e) => { e.preventDefault(); navigate(`/notes/${m.noteId}`); }}>{t("会议笔记")}</a>}
          {m.transcriptPath && <a href={`/notes/${m.transcriptId}`} onClick={(e) => { e.preventDefault(); navigate(`/notes/${m.transcriptId}`); }}>{t("转写稿")}</a>}
        </>
      ) : (
        <button className="btn ghost sm" disabled={busy} onClick={() => { setBusy(true); openEventNote(event, calendar).catch((e) => { setErr(errorText(e)); setBusy(false); }); }}>
          <NotebookPen size={13} />{t("记笔记")}
        </button>
      )}
      {err && <span className="warn">{err}</span>}
    </div>
  );
}

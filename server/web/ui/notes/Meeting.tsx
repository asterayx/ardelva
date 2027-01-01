// 会议笔记（网页）：侧栏「日程」页签（今天、明天、之后 7 天，每个日程可以「记笔记」）、
// 会议笔记上方的录音条（录音、转写进度、转写稿、导入转写、整理笔记）、整理进度。
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "wouter/use-browser-location";
import { Captions, CaptionsOff, FileAudio, FileText, FileUp, Loader2, Mic, MonitorSpeaker, NotebookPen, Plus, RotateCcw, Square, WandSparkles, X } from "lucide-react";
import { auth } from "../../lib/api";
import { CalAPI, addDays, fmtDay, fmtTime, startOfDay, ymd, type CalCalendar, type CalEvent } from "../../lib/calendar";
import { lang, t, tx } from "../../lib/i18n";
import { MeetingsAPI, elapsed, meetingOfNote, syncLocalTranscript, useMeetings, useRecorder, type EnhancedNote, type Meeting, type MeetingInput } from "../../lib/meetings";
import { sha256Hex } from "../../../src/notes/paths";
import { useStore } from "../../lib/store";
import { NotesAPI, type NoteMeta } from "../../lib/notes";
import { canShellSystemAudio } from "../../lib/shell";
import { setPendingCursor, useNoteSettings } from "./Templates";
import { Modal, errorText } from "../common";
import type { EditorHandle } from "./NoteEditor";

/// 日程对应的会议输入（网页上的日程来自服务器同步的日历）
export function eventMeetingInput(e: CalEvent, calendar?: CalCalendar): MeetingInput {
  return {
    eventKey: `cal:${e.meetingKey??e.id}`, title: e.title || (lang === "en" ? "Meeting" : "会议"), start: e.allDay ? null : e.start, end: e.allDay ? null : e.end, allDay: e.allDay,
    calendar: calendar?.name ?? null, location: e.location || null,
    attendees: e.attendees.map((a) => a.name || a.email.split("@")[0]).filter(Boolean),
    people: e.attendees.map((a) => ({ name: a.name, email: a.email || null })),
  };
}

export const meetingForEvent = (list: Meeting[], e: CalEvent) => list.find((m) => m.eventKey === `cal:${e.meetingKey??e.id}`) ?? null;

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
                    <button className="btn ghost sm" disabled={busy === e.id} onClick={() => void go(e.id, () => openEventNote(e, c))} title={m.notePath ?? ""}><FileText size={13} />{t("笔记")}</button>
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
  const [settings] = useNoteSettings();
  const listed = meetingOfNote(meetings, note.id);
  const [m, setM] = useState<Meeting | null>(listed);
  const [menu, setMenu] = useState(false);
  const [importing, setImporting] = useState(false);
  const [audioUp, setAudioUp] = useState<{ name: string; pct: number } | null>(null);
  const audioInput = useRef<HTMLInputElement>(null);
  const [enhancing, setEnhancing] = useState(false);
  const [, tick] = useState(0);
  const [poll, setPoll] = useState(0);
  const lastLocalDone = useRef(0);
  // 从转写稿点「整理笔记」跳过来的（?enhance=1）：会议笔记打开后开始整理
  useEffect(() => {
    if (!m || m.noteId !== note.id || !new URLSearchParams(location.search).has("enhance")) return;
    history.replaceState(history.state, "", location.pathname);
    setEnhancing(true);
  }, [m?.id, note.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setM(listed); lastLocalDone.current = listed?.chunks.done ?? 0; }, [listed?.id]); // eslint-disable-line react-hooks/exhaustive-deps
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
    MeetingsAPI.get(listed.id).then((x) => {
      if (!live) return;
      setM(x);
      if ((x.local || auth.localLibrary) && x.chunks.done > lastLocalDone.current) {
        lastLocalDone.current = x.chunks.done;
        void syncLocalTranscript(x).catch(e => { if (live) onError(errorText(e)); });
      }
    }).catch(() => undefined);
    return () => { live = false; };
  }, [listed?.id, version, rec.queued, poll]); // eslint-disable-line react-hooks/exhaustive-deps
  // 还有段在转写：隔 10 秒再取一次进度（服务器的变更通知是尽力而为的，连接断过一次就收不到了）
  const transcribing = !!m && (m.chunks.pending > 0 || !!m.imports?.pending);
  useEffect(() => {
    if (!transcribing) return;
    const t = setInterval(() => setPoll((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, [transcribing]);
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
  const nativeSysAudio = canShellSystemAudio();
  const canShare = nativeSysAudio || (typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia && !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent));
  /// 还不是会议：先登记（建转写稿、写进属性），再录音或导入
  const ensure = async (): Promise<Meeting> => {
    if (m) return m;
    const handle = editor();
    if (handle && !await handle.saveNow()) throw Error(t("未保存"));
    const r = await MeetingsAPI.open({ noteId: note.id });
    setM(r.meeting);
    return r.meeting;
  };
  const start = async (sys: boolean) => {
    setMenu(false);
    try {
      const mt = await ensure();
      await rec.start(mt, sys, { captions: mt.captions ?? settings.liveCaptions });
    } catch (e) { onError(errorText(e)); }
  };
  const startButton = (
    <div className="rec-start">
      <button className="btn sm primary" disabled={!!other} onClick={() => (canShare ? setMenu((v) => !v) : void start(false))} title={other ? t("正在录「{title}」", { title: rec.title }) : ""}>
        <Mic size={13} />{m && m.chunks.done + m.chunks.pending + m.chunks.failed ? t("继续录音") : t("开始录音")}
      </button>
      {menu && (
        <div className="rec-menu" onMouseLeave={() => setMenu(false)}>
          <button onClick={() => void start(false)}><Mic size={15} /><span><b>{t("只录麦克风")}</b><small>{t("现场开会，或者会议声音从扬声器外放")}</small></span></button>
          <button onClick={() => void start(true)}><MonitorSpeaker size={15} /><span><b>{t("麦克风 + 会议声音")}</b><small>{nativeSysAudio
            ? t("直接采集电脑播放的会议声音（腾讯会议、飞书、Zoom 等），无需共享屏幕")
            : typeof window !== "undefined" && window.ardelvaShell?.platform === "windows"
              ? t("共享会议所在的整个屏幕，并在弹窗底部勾选「分享系统音频」即可同时录下对方声音")
              : t("网页版会议（Google Meet、Teams、飞书网页版等）：共享会议所在的标签页，勾选「分享标签页音频」")}</small></span></button>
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
      </div>
    );
  }
  const isTranscript = m.transcriptId === note.id;
  const openTranscript = async (mt: Meeting) => {
    if (mt.local || auth.localLibrary) {
      try {
        const localTr = await syncLocalTranscript(mt, true);
        if (localTr) navigate(`/notes/${localTr.id}`);
      } catch (e) { onError(errorText(e)); }
      return;
    }
    navigate(`/notes/${mt.transcriptId}`);
  };
  const c = m.chunks;
  // 实时字幕：这个会议单独设过就按它，没设过跟着设置（默认开）；录音中切换马上生效
  const captionsOn = mine ? rec.captionsOn : (m.captions ?? settings.liveCaptions);
  const toggleCaptions = () => {
    const on = !captionsOn;
    if (mine) rec.setCaptions(on);
    void MeetingsAPI.setCaptions(m.id, on === settings.liveCaptions ? null : on).then(setM).catch((e) => onError(errorText(e)));
  };
  const retry = () => void MeetingsAPI.retry(m.id).then(() => MeetingsAPI.get(m.id)).then(setM).catch((e) => onError(errorText(e)));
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
        {rec.queued > 0 && <>{t("待上传 {n} 段", { n: rec.queued })} · </>}
        {c.done > 0 && <>{t("已转写 {time}", { time: elapsed(c.recordedMs) })}</>}
        {c.failed > 0 && <span className="warn"> · {t("{n} 段失败", { n: c.failed })}
          {!!c.retryable && <button className="link-btn" onClick={retry}>{t("重新转写")}</button>}</span>}
        {m.imports?.failed.map((f) => (
          <span key={f.name} className="warn" title={f.error}> · {t("「{name}」没能导入：{error}", { name: f.name, error: f.error })}
            <button className="icon-btn xs" aria-label={t("知道了")} title={t("知道了")} onClick={() => void MeetingsAPI.clearAudioErrors(m.id).then(() => MeetingsAPI.get(m.id)).then(setM).catch(() => undefined)}><X size={11} /></button>
          </span>
        ))}
      </span>
      {rec.storageWarning && <span role="alert" className="warn">{t("无法暂存录音，请等上传完成再关闭页面")}</span>}
      {rec.uploadError && <span className="warn">{rec.uploadError}</span>}
      <span className="grow" />
      {isTranscript
        ? m.notePath && <button className="btn ghost sm" onClick={() => navigate(`/notes/${m.noteId}`)}><NotebookPen size={13} />{t("会议笔记")}</button>
        : m.transcriptPath && <button className="btn ghost sm" onClick={() => void openTranscript(m)}><FileText size={13} />{t("转写稿")}</button>}
      <button className={`icon-btn sm${captionsOn ? " on" : ""}`} aria-pressed={captionsOn} onClick={toggleCaptions}
        aria-label={captionsOn ? t("关闭实时字幕") : t("打开实时字幕")} title={captionsOn ? t("关闭实时字幕") : t("打开实时字幕")}>
        {captionsOn ? <Captions size={14} /> : <CaptionsOff size={14} />}
      </button>
      {audioButton}
      <button className="btn ghost sm" onClick={() => setImporting(true)}><FileUp size={13} />{t("导入转写")}</button>
      {/* 在转写稿上点：回到会议笔记再整理（纪要写进会议笔记，不写进转写稿） */}
      <button className="btn ghost sm ai-btn" disabled={enhancing} onClick={() => (isTranscript ? navigate(`/notes/${m.noteId}?enhance=1`) : setEnhancing(true))}
        title={t("把你记的要点和转写稿合成纪要")}><WandSparkles size={13} />{t("整理笔记")}</button>
      {mine && rec.captionsOn && (rec.caption || rec.captionLive || rec.captionError) && (
        <div className="rec-caption" aria-live="polite">
          {rec.captionError ? <span className="warn">{t("实时字幕：{error}", { error: rec.captionError })}</span>
            : <>{rec.caption}<span className="rec-caption-live">{rec.captionLive}</span></>}
        </div>
      )}
      {importing && <ImportModal meeting={m} onClose={() => setImporting(false)} />}
      {enhancing && <EnhanceProgress meeting={m} editor={editor} onClose={() => setEnhancing(false)} />}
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
      if (meeting.local || auth.localLibrary) {
        const localTr = await syncLocalTranscript(meeting);
        onClose();
        if (localTr) navigate(`/notes/${localTr.id}`);
        return;
      }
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

function EnhanceProgress({ meeting, editor, onClose }: { meeting: Meeting; editor: () => EditorHandle | null; onClose: () => void }) {
  const [phase, setPhase] = useState<EnhancePhase | { error: string; pending?: string }>(() => freshPhase());
  const [copied, setCopied] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const [, tick] = useState(0);
  const running = !("error" in phase);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const run = async () => {
    const view = editor()?.view;
    if (!view) { setPhase({ error: t("请先打开会议笔记") }); return; }
    const source = view.state.doc.toString();
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setCopied(false);
    let p = freshPhase();
    setPhase(p);
    const update = (patch: Partial<EnhancePhase>) => { if (!ac.signal.aborted) setPhase(p = { ...p, ...patch }); };
    let result: EnhancedNote | undefined;
    // 还在录这个会议：先停掉，等最后几段上传、转写完再整理，纪要不会漏掉结尾
    await settle(meeting, ac.signal, (waiting) => update({ waiting }));
    if (ac.signal.aborted) return;
    update({ waiting: undefined });
    try {
      result = await MeetingsAPI.enhance(meeting.id, source, {
        signal: ac.signal,
        onMeta: (m) => {
          const e = m as { step?: string; transcriptChars?: number; lines?: number; chars?: number };
          if (e.step === "reading") update({ reading: { chars: e.transcriptChars ?? 0, lines: e.lines ?? 0 } });
          else if (e.step === "thinking") update({ thinking: e.chars ?? 0 });
        },
        onDelta: d => update({ text: p.text + d }),
      });
    } catch (e) {
      // 断网或锁屏后，取回同一份结果，仍需核对原文。
      for (let i = 0; i < 200 && !ac.signal.aborted; i++) {
        const state = await MeetingsAPI.enhanceState(meeting.id).catch(() => null);
        if (ac.signal.aborted) return;
        if (state?.status === "done") { result = state.result; break; }
        if (state?.status === "failed") { setPhase({ error: state.error ?? errorText(e) }); return; }
        if (state && state.status !== "running") break;
        await new Promise(r => setTimeout(r, 3000));
      }
      if (!result && !ac.signal.aborted) setPhase({ error: errorText(e) });
    }
    if (ac.signal.aborted || !result) return;
    try {
      const hash = await sha256Hex(source);
      if (ac.signal.aborted) return;
      const h = editor();
      if (!h || h.view !== view || !view.dom.isConnected || view.state.doc.toString() !== source ||
          result.noteId !== meeting.noteId || result.sourceHash !== hash || !result.content?.trim()) {
        setPhase({
          error: t("整理期间笔记又改过了，请重新生成"),
          pending: result.noteId === meeting.noteId && result.content?.trim() ? result.content : undefined,
        });
        return;
      }
      if (result.content !== source) h.replaceAll(result.content, 0);
      if (meeting.local || auth.localLibrary) void syncLocalTranscript(meeting).catch(() => undefined);
      void MeetingsAPI.clearEnhance(meeting.id);
      onClose();
    } catch (e) {
      if (!ac.signal.aborted) setPhase({ error: errorText(e) });
    }
  };
  useEffect(() => { void run(); return () => abort.current?.abort(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => { abort.current?.abort(); void MeetingsAPI.clearEnhance(meeting.id); onClose(); };
  const applyPending = (content: string) => {
    const h = editor();
    if (!h) return;
    h.replaceAll(content, 0);
    if (meeting.local || auth.localLibrary) void syncLocalTranscript(meeting).catch(() => undefined);
    void MeetingsAPI.clearEnhance(meeting.id);
    onClose();
  };
  const copyPending = (content: string) => {
    void navigator.clipboard?.writeText(content).then(() => setCopied(true)).catch(() => undefined);
  };

  return <>
    {"error" in phase ? <>
      <span className="warn" role="alert">{phase.error}</span>
      {phase.pending && <>
        <button className="btn ghost sm" onClick={() => applyPending(phase.pending!)}>{t("仍采用整理结果")}</button>
        <button className="btn ghost sm" onClick={() => copyPending(phase.pending!)}>{copied ? t("已复制整理结果") : t("复制整理结果")}</button>
      </>}
      <button className="btn ghost sm" onClick={() => void run()}><RotateCcw size={13} />{t("重新生成")}</button>
    </> : <span className="muted" role="status"><Loader2 size={14} className="spin" /> {enhanceStatus(phase)} · {elapsed(Date.now() - phase.started).replace(/^0:/, "")}</span>}
    <button className="btn ghost sm" onClick={close}>{t("取消")}</button>
    {running && phase.text && <div className="enhance-tail" aria-hidden>{tailLines(phase.text)}</div>}
  </>;
}

/// 整理进度：读了多少转写稿、模型想了多少字、写了多少字（写出来的字）
interface EnhancePhase { started: number; waiting?: Waiting; reading?: { chars: number; lines: number }; thinking: number; text: string }
/// 整理前在等什么：停止录音、录音上传（还有几段）、转写（还有几段）
type Waiting = { stopping: true } | { upload: number; pending: number };
const freshPhase = (): EnhancePhase => ({ started: Date.now(), thinking: 0, text: "" });

function enhanceStatus(p: EnhancePhase): string {
  const w = p.waiting;
  if (w) {
    if ("stopping" in w) return t("正在停止录音…");
    if (w.upload) return t("先等录音上传完（还有 {n} 段）…", { n: w.upload });
    return t("先等最后 {n} 段转写完…", { n: w.pending });
  }
  if (p.text) return t("正在写纪要（{n} 字）", { n: p.text.length });
  if (p.thinking) return t("模型在思考（已想 {n} 字）", { n: p.thinking });
  if (p.reading) return p.reading.chars ? t("已读取转写稿（{n} 字），等模型回应…", { n: p.reading.chars }) : t("没有转写稿，按笔记整理，等模型回应…");
  return t("正在结合转写稿整理你的笔记…");
}

/// 整理前：在录这个会议就先停掉；有没上传或还在转写的段就等它们（最多 3 分钟，之后用已有的转写稿整理）
async function settle(meeting: Meeting, signal: AbortSignal, onWait: (w: Waiting) => void) {
  const rec = useRecorder.getState();
  const recording = rec.meetingId === meeting.id;
  if (!recording && !rec.queued && !meeting.chunks.pending && !meeting.imports?.pending) return;
  if (recording) { onWait({ stopping: true }); await rec.stop(); }
  const end = Date.now() + 180_000;
  while (!signal.aborted && Date.now() < end) {
    const upload = useRecorder.getState().queued;
    const m = await MeetingsAPI.get(meeting.id).catch(() => null);
    const pending = m ? m.chunks.pending + (m.imports?.pending ?? 0) : 0;
    if (!upload && !pending) return;
    onWait({ upload, pending });
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/// 正在写的最后几行（让人看到在写什么）
function tailLines(text: string): string {
  return text.trimEnd().split("\n").filter((l) => l.trim()).slice(-3).join("\n");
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
      {m && <NotebookPen size={14} />}
      {m ? (
        <>
          {m.notePath && <a href={`/notes/${m.noteId}`} onClick={(e) => { e.preventDefault();
            if (busy) return;
            setBusy(true);
            void openEventNote(event, calendar).catch(ex => setErr(errorText(ex))).finally(() => setBusy(false)); }}>{t("会议笔记")}</a>}
          {m.transcriptPath && <a href={`/notes/${m.transcriptId}`} onClick={(e) => {
            e.preventDefault();
            if (m.local || auth.localLibrary) {
              void syncLocalTranscript(m, true).then((n) => { if (n) navigate(`/notes/${n.id}`); }).catch((ex) => setErr(errorText(ex)));
              return;
            }
            navigate(`/notes/${m.transcriptId}`);
          }}>{t("转写稿")}</a>}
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

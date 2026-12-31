// WebSocket 实时同步：hello / lastSeq 续传、resync、心跳、断线重连
import { acknowledge, loadConfirmed } from "./outbox";
import { confirmDelivery } from "./delivery";
import { API, APIError, auth, unauthorized, type RunRecord } from "./api";
import { shell, shellNotifyIfAway } from "./shell";
import { autoRunnable, runShellTool, setDisabledBuiltins, shellToolSpecs } from "./shellTools";
import { t } from "./i18n";
import { NotesAPI, useNotes } from "./notes";
import { usePdfExports } from "./pdfExports";
import { useSuggestions } from "./suggestions";
import { useRecent } from "./recent";
import { usePins } from "./pins";
import type { Delta } from "./joinDelta";
import { callKey, useStore } from "./store";
import { textShown } from "./timing";
import { useTablesVersion } from "./tables";

const SEQ_KEY = "ardelva.lastSeq";
type DeviceChange = { kind: "tables" | "notes"; id: string | null };
const LOCAL_READ_TOOLS = new Set(["note_list", "note_search", "note_read", "table_list", "table_query"]);

let latestTablesSeq = 0;
export function getTablesSeq(): number {
  return Math.max(latestTablesSeq, useTablesVersion.getState().seq);
}
export function useTablesSeq(): number {
  return useTablesVersion((s) => s.seq);
}

function refreshDevice(change: DeviceChange) {
  if (change?.kind === "tables") useTablesVersion.getState().bump(change.id);
  if (change?.kind === "notes") void useNotes.getState().refresh();
}

// 内嵌表格也通过这个事件刷新，独立页面不一定启动 WebSocket。
if (typeof window !== "undefined") window.addEventListener("device-library", event => {
  refreshDevice((event as CustomEvent<DeviceChange>).detail);
});

class Sync {
  // 同账号的标签页共用 IndexedDB。只广播提交后的失效通知，不复制内容，也不回送收到的消息。
  private libraryChannel?: BroadcastChannel;
  private deviceChanged = (event: Event) => {
    if ((!auth.localLibrary && !auth.syncedLibrary) || auth.changed()) return;
    const { kind, id } = (event as CustomEvent<DeviceChange>).detail;
    this.libraryChannel?.postMessage({ kind, id });
  };
  private ws?: WebSocket;
  private lastSeq = Number(sessionStorage.getItem(SEQ_KEY)) || 0;
  private ping?: number;
  private lastHeard = 0;
  private snapshotSeq = 0;
  private retry = 0;
  private timer?: number;
  private stopped = true;
  /// 当前打开的对话（resync 时重新拉它的消息）
  openConversation?: string;
  /// 这台设备的会话 id（hello_ack 给出），用来判断服务器把设备工具交给了谁
  sessionId: string | null = null;
  /// 已经开始自动执行的设备工具调用
  private running = new Set<string>();

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal(0));
    if (auth.localLibrary || auth.syncedLibrary) {
      window.addEventListener("device-library", this.deviceChanged);
      if (typeof BroadcastChannel !== "undefined") {
        const user = auth.userId;
        try {
          this.libraryChannel = new BroadcastChannel("ardelva.library." + user);
          this.libraryChannel.onmessage = ({ data }) => {
            if (!this.stopped && (auth.localLibrary || auth.syncedLibrary) && auth.userId === user && !auth.changed()) refreshDevice(data);
          };
        } catch { /* 禁用跨页通信时，回到前台再刷新 */ }
      }
    }
    // 首次连接做全量同步：列表在 hello_ack 之后拉
    this.lastSeq = 0;
    this.connect();
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("online", this.onVisible);
    window.addEventListener("offline", this.onOffline);
  }

  stop() {
    this.stopped = true;
    if (auth.syncedLibrary) void import("./personalSync").then(m=>m.stopPersonal());
    window.removeEventListener("device-library", this.deviceChanged);
    this.libraryChannel?.close();
    this.libraryChannel = undefined;
    this.deltas = [];
    this.cancelFrame();
    clearTimeout(this.timer);
    clearInterval(this.ping);
    if (this.ws) { this.ws.onopen = this.ws.onmessage = this.ws.onclose = null; this.ws.close(); }
    this.ws = undefined;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("online", this.onVisible);
    window.removeEventListener("offline", this.onOffline);
  }

  private onOffline = () => {
    if (this.stopped) return;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
      try { this.ws.close(); } catch { /* 已经关了 */ }
      this.ws = undefined;
    }
    useStore.setState({ connection: "offline" });
  };

  /// 认定连接已死：不等浏览器的 close 事件，直接按断线处理并重连
  private drop(ws: WebSocket) {
    if (this.ws !== ws) return;
    ws.onclose = null;
    ws.onmessage = null;
    try { ws.close(); } catch { /* 已经关了 */ }
    clearInterval(this.ping);
    useStore.setState({ connection: "offline" });
    if (this.stopped) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.connect(), 500);
  }

  private onVisible = () => {
    if (document.visibilityState !== "visible" || this.stopped) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) { this.onOffline(); return; }
    if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal(0));
    if (auth.localLibrary && !auth.changed() && useNotes.getState().loaded) void useNotes.getState().refresh();
    // 回到前台：连接看着还开着但很久没消息了，多半已经断了
    if (this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastHeard > 45_000) { this.drop(this.ws); return; }
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      clearTimeout(this.timer);
      this.retry = 0;
      this.connect();
    }
  };

  private connect() {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      useStore.setState({ connection: "offline" });
      return;
    }
    useStore.setState({ connection: "connecting" });
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const token = auth.socketQuery();
    const ws = new WebSocket(`${proto}://${location.host}/api/ws?client=web&${token}`);
    this.ws = ws;
    ws.onopen = () => {
      // 浏览器里不声明设备工具（剪贴板等在卡片上让用户选择「在此设备执行」）；App 壳里上报壳能执行的工具。时区用浏览器的
      ws.send(JSON.stringify({ type: "hello", lastSeq: this.lastSeq, device: { tools: shellToolSpecs(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } }));
      clearInterval(this.ping);
      this.lastHeard = Date.now();
      // 心跳：30 秒 ping 一次；75 秒什么都没收到（连 pong 都没有）就当连接已经断了（手机休眠、换网络时 close 事件可能一直不来）
      this.ping = window.setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastHeard > 75_000) { this.drop(ws); return; }
        ws.send(JSON.stringify({ type: "ping" }));
      }, 30_000);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastHeard = Date.now();
      try { this.handle(JSON.parse(e.data as string)); } catch (err) { console.error(err); }
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      // 4001：这个设备已在别处被退出登录
      if (e.code === 4001) { this.stop(); unauthorized.dispatchEvent(new Event("401")); return; }
      clearInterval(this.ping);
      useStore.setState({ connection: "offline" });
      if (this.stopped) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++) * (0.7 + Math.random() * 0.6);
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private setSeq(seq: number) {
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
      sessionStorage.setItem(SEQ_KEY, String(seq));
    }
  }

  // 流式输出一秒几十段：攒到下一帧一起更新，免得每段都重绘整个对话
  private deltas: Delta[] = [];
  private frame = 0;
  private timerFrame = false;
  private cancelFrame() {
    if (this.timerFrame) clearTimeout(this.frame);
    else cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
  private flushDeltas = () => {
    this.cancelFrame();
    const list = this.deltas;
    this.deltas = [];
    const s = useStore.getState();
    s.appendDeltas(list);
    for (const id of new Set(list.map((d) => d.convId as string))) textShown(id);
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private handle(ev: any) {
    if (ev.type === "delta") {
      this.deltas.push(ev);
      // 后台标签页不跑 requestAnimationFrame
      if (!this.frame) {
        this.timerFrame = document.visibilityState !== "visible";
        this.frame = this.timerFrame ? window.setTimeout(this.flushDeltas, 200) : requestAnimationFrame(this.flushDeltas);
      }
      return;
    }
    if (this.deltas.length) this.flushDeltas(); // 其他事件按顺序：先把攒着的输出接上
    const s = useStore.getState();
    if (typeof ev.seq === "number" && ev.type !== "hello_ack") {
      if (ev.seq <= this.lastSeq) return; // 已处理过
      this.setSeq(ev.seq);
    }
    switch (ev.type) {
      case "hello_ack":
        if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal(0));
        this.retry = 0;
        this.sessionId = ev.sessionId ?? null;
        this.snapshotSeq = ev.seq;
        for (const run of ev.runs ?? []) void this.saveLocalNotes(run);
        if (shell) void this.refreshDeviceTools();
        useStore.setState({ connection: "online" });
        if (useNotes.getState().loaded) void useNotes.getState().refresh(); // 断线期间的笔记变化
        if (useSuggestions.getState().loaded) void useSuggestions.getState().refresh(); // 页面修改建议
        void useRecent.getState().refresh(); // 最近打开（别的设备打开过的）
        void usePins.getState().refresh(); // 置顶
        // 立即恢复运行状态，不让上一轮的停止按钮一直留到所有分页加载完成。
        s.setRuns(ev.runs ?? []);
        if (ev.resync) {
          this.lastSeq = ev.seq;
          sessionStorage.setItem(SEQ_KEY, String(ev.seq));
          void s.loadList();
          // 已经打开过的对话都重新拉取，当前打开的优先
          const open = Object.keys(useStore.getState().messages);
          if (this.openConversation && !open.includes(this.openConversation)) open.unshift(this.openConversation);
          // 只有对话确实不在了（404）才从列表去掉；网络错误等下次重连再拉
          for (const id of open) void loadConfirmed(id).catch((e) => { if (e instanceof APIError && e.status === 404) s.removeConversation(id); });
        }
        break;
      case "conversation":
        if (ev.conversation) s.upsertConversation(ev.conversation);
        break;
      case "conversation_deleted":
        s.removeConversation(ev.convId);
        break;
      case "message":
        if (ev.message.role === "user") confirmDelivery(ev.convId, ev.message.id);
        s.upsertMessage(ev.convId, ev.message);
        if (ev.message.role === "user") acknowledge(ev.convId, [ev.message]);
        break;
      case "message_deleted":
        s.removeMessage(ev.convId, ev.messageId);
        break;
      case "run":
        for (const m of ev.run?.queued ?? []) confirmDelivery(ev.convId, m.id, true);
        s.setRun(ev.convId, ev.run);
        if (ev.run?.queued?.length) acknowledge(ev.convId, ev.run.queued);
        // 重连时以 hello_ack 中的任务为准，不执行随后回放的旧调用。
        if (ev.run && ev.seq > this.snapshotSeq) void this.saveLocalNotes(ev.run);
        break;
      case "client_call": {
        const run = s.runs[ev.convId];
        if (run && !run.pending.some((p) => p.callId === ev.call.callId)) {
          s.setRun(ev.convId, { ...run, pending: [...run.pending, ev.call] });
        }
        // 需要用户确认的（不会自动执行）：窗口不在前台时发系统通知。服务器指定了别的设备时不通知（那台设备会弹）
        if ((NotesAPI.isLocalNoteWrite(ev.call.name) || NotesAPI.isLocalFolderTool(ev.call.name) || (auth.localLibrary && LOCAL_READ_TOOLS.has(ev.call.name))) && !ev.call.confirm) break;
        const elsewhere = !!ev.call.deviceId && ev.call.deviceId !== this.sessionId;
        if (!autoRunnable(ev.call, this.sessionId) && !elsewhere) {
          const conv = s.conversations.find((c) => c.id === ev.convId);
          shellNotifyIfAway(conv?.title || "Ardelva", t("需要你确认：{tool}", { tool: ev.call.detail || ev.call.name }), `/c/${ev.convId}`);
        }
        break;
      }
      case "memory_changed":
        useStore.setState((x) => ({ memoryVersion: x.memoryVersion + 1 }));
        break;
      case "config_changed":
        if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal());
        useStore.setState((x) => ({ configVersion: x.configVersion + 1 }));
        if (shell) void this.refreshDeviceTools();
        break;
      case "pdf_export":
        usePdfExports.getState().set(ev.job);
        break;
      case "notes_changed":
        // 本机库和服务端的游标各自独立，不能跨库比较。
        if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal());
        else if (!auth.localLibrary && ev.notesSeq > useNotes.getState().seq) void useNotes.getState().refresh();
        break;
      case "note_suggestions_changed":
        useSuggestions.getState().changed(ev.noteIds ?? [], ev.counts, ev.newPages);
        break;
      case "recent_changed": if(auth.localLibrary)break;
        useRecent.getState().apply(ev.items);
        break;
      case "pins_changed": if(auth.localLibrary)break;
        usePins.getState().apply(ev.items);
        break;
      case "meeting_changed":
        useStore.setState((x) => ({ meetingsVersion: x.meetingsVersion + 1 }));
        break;
      case "mail_changed":
        useStore.setState((x) => ({ mailVersion: x.mailVersion + 1 }));
        break;
      case "calendar_changed":
        useStore.setState((x) => ({ calendarVersion: x.calendarVersion + 1 }));
        break;
      case "tables_changed": {
        const seq = typeof ev.tablesSeq === "number" ? ev.tablesSeq : undefined;
        if (seq !== undefined && seq > latestTablesSeq) latestTablesSeq = seq;
        if (auth.syncedLibrary) void import("./personalSync").then(m=>m.schedulePersonal());
        else if (!auth.localLibrary) useTablesVersion.getState().bump(ev.tableId ?? null, seq);
        break;
      }
      case "tasks_changed":
        useStore.setState((x) => ({ tasksVersion: x.tasksVersion + 1 }));
        break;
      case "error":
        console.warn("服务端：", ev.message);
        break;
    }
    if (shell && (ev.type === "hello_ack" || ev.type === "run" || ev.type === "client_call")) this.runDeviceTools();
  }

  // 即使用户已切到知识库页，也要完成本轮本机知识库工具调用（新建/追加笔记、文件夹工具，以及只读笔记/表格查询）。
  // 写入仅在浏览器事务提交后回传状态，绝不把个人库正文发回服务器（只读工具按模型请求返回查询结果）。
  private async saveLocalNotes(run: RunRecord) {
    if (!auth.localLibrary || auth.changed() || run.state === "running") return;
    const sameLibrary = !!run.localLibraryId && run.localLibraryId === auth.localLibraryId;
    const canRunLocalTable = !run.localLibraryId || sameLibrary;
    if (!sameLibrary && !canRunLocalTable) return;
    const key = `notes:${run.logId}:${run.step}`;
    if (this.running.has(key)) return;
    this.running.add(key);
    try {
      for (const p of run.pending) {
        if (p.kind !== "client_tool" || p.confirm) continue;
        const isWrite = sameLibrary && (NotesAPI.isLocalNoteWrite(p.name) || NotesAPI.isLocalFolderTool(p.name));
        const isReadNote = sameLibrary && (p.name === "note_list" || p.name === "note_search" || p.name === "note_read");
        const isReadTable = canRunLocalTable && (p.name === "table_list" || p.name === "table_query");
        if (!isWrite && !isReadNote && !isReadTable) continue;
        if (this.stopped || auth.changed()) return;
        let failed = false;
        let result = "已保存到用户当前浏览器的个人知识库。";
        if (isReadNote || isReadTable) {
          try {
            const { runLocalReadTool } = await import("./device");
            result = await runLocalReadTool(p.name, p.arguments);
          } catch (e) {
            if (e instanceof DOMException && e.name === "AbortError") return;
            failed = true;
            result = e instanceof Error ? e.message : String(e);
          }
          if (this.stopped || auth.changed()) return;
          try {
            await API.toolResult(run.convId, p.callId, result, failed, p.requestId);
            useStore.getState().markHandled(callKey(run, p));
          } catch (e) {
            if (!(e instanceof APIError && e.status === 409) && this.ws) this.drop(this.ws);
            return;
          }
          continue;
        }
        try {
          if (NotesAPI.isLocalFolderTool(p.name)) result=await NotesAPI.runFolderTool(run.convId,p.requestId ?? p.callId,p.name,p.arguments);
          else await NotesAPI.saveAssistantNote(run.convId, p.requestId ?? p.callId, p.name, p.arguments);
        } catch (e) {
          if (e instanceof TypeError || (e instanceof DOMException && e.name === "AbortError")) return;
          failed = true;
        }
        if (this.stopped || auth.changed()) return;
        try {
          await API.toolResult(run.convId, p.callId, failed
            ? "本机笔记保存失败。请勿重试或声称已保存，请直接在回答中给出完整正文。"
            : result, failed, p.requestId);
        } catch (e) {
          // 网络回执丢失时通过下一次任务快照重试，本机回执保证写入幂等。
          if (!(e instanceof APIError && e.status === 409) && this.ws) this.drop(this.ws);
          return;
        }
      }
    } finally { this.running.delete(key); }
  }

  /// App 壳：账号里关掉的内置工具不上报；有变化时发 device 消息
  private async refreshDeviceTools() {
    try {
      const { config } = await API.config();
      if (setDisabledBuiltins(config.settings.disabledBuiltins ?? []) && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "device", tools: shellToolSpecs(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
      }
    } catch { /* 下次连接再试 */ }
  }

  /// App 壳：服务器交给这台设备、不需要确认的工具调用直接执行，结果交回服务器
  private runDeviceTools() {
    const s = useStore.getState();
    for (const [convId, run] of Object.entries(s.runs)) {
      for (const p of run?.pending ?? []) {
        const key = callKey(run!, p);
        if (this.running.has(key) || s.handled[key] || !autoRunnable(p, this.sessionId)) continue;
        this.running.add(key);
        void (async () => {
          let text: string, isError = false;
          try { text = await runShellTool(p.name, p.arguments); } catch (e) { text = e instanceof Error ? e.message : String(e); isError = true; }
          try {
            await API.toolResult(convId, p.callId, text, isError, p.requestId);
            useStore.getState().markHandled(key);
          } catch { this.running.delete(key); /* 重连后 hello_ack 里还会有，再试 */ }
        })();
      }
    }
  }
}

export const sync = new Sync();

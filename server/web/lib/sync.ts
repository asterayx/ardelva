// WebSocket 实时同步：hello / lastSeq 续传、resync、心跳、断线重连
import { auth, unauthorized } from "./api";
import { useNotes } from "./notes";
import { usePdfExports } from "./pdfExports";
import { useSuggestions } from "./suggestions";
import { useRecent } from "./recent";
import { useStore } from "./store";
import { useTablesVersion } from "./tables";

const SEQ_KEY = "ardelva.lastSeq";

class Sync {
  private ws?: WebSocket;
  private lastSeq = Number(sessionStorage.getItem(SEQ_KEY)) || 0;
  private ping?: number;
  private retry = 0;
  private timer?: number;
  private stopped = true;
  /// 当前打开的对话（resync 时重新拉它的消息）
  openConversation?: string;

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    // 首次连接做全量同步：列表在 hello_ack 之后拉
    this.lastSeq = 0;
    this.connect();
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("online", this.onVisible);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    this.ws?.close();
    this.ws = undefined;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("online", this.onVisible);
  }

  private onVisible = () => {
    if (document.visibilityState !== "visible" || this.stopped) return;
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      clearTimeout(this.timer);
      this.retry = 0;
      this.connect();
    }
  };

  private connect() {
    useStore.setState({ connection: "connecting" });
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const token = auth.token ? `&token=${encodeURIComponent(auth.token)}` : "";
    const ws = new WebSocket(`${proto}://${location.host}/api/ws?client=web${token}`);
    this.ws = ws;
    ws.onopen = () => {
      // 网页不声明设备工具（剪贴板等在卡片上让用户选择「在此设备执行」）；时区用浏览器的
      ws.send(JSON.stringify({ type: "hello", lastSeq: this.lastSeq, device: { tools: [], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } }));
      clearInterval(this.ping);
      this.ping = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "ping" })), 30_000);
    };
    ws.onmessage = (e) => {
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private handle(ev: any) {
    const s = useStore.getState();
    if (typeof ev.seq === "number" && ev.type !== "hello_ack") {
      if (ev.seq <= this.lastSeq) return; // 已处理过
      this.setSeq(ev.seq);
    }
    switch (ev.type) {
      case "hello_ack":
        this.retry = 0;
        useStore.setState({ connection: "online" });
        if (useNotes.getState().loaded) void useNotes.getState().refresh(); // 断线期间的笔记变化
        if (useSuggestions.getState().loaded) void useSuggestions.getState().refresh(); // 页面修改建议
        void useRecent.getState().refresh(); // 最近打开（别的设备打开过的）
        if (ev.resync) {
          this.lastSeq = ev.seq;
          sessionStorage.setItem(SEQ_KEY, String(ev.seq));
          void s.loadList().then(() => useStore.getState().setRuns(ev.runs ?? []));
          // 已经打开过的对话都重新拉取，当前打开的优先
          const open = Object.keys(useStore.getState().messages);
          if (this.openConversation && !open.includes(this.openConversation)) open.unshift(this.openConversation);
          for (const id of open) void s.loadConversation(id).catch(() => s.removeConversation(id));
        } else {
          s.setRuns(ev.runs ?? []);
        }
        break;
      case "conversation":
        if (ev.conversation) s.upsertConversation(ev.conversation);
        break;
      case "conversation_deleted":
        s.removeConversation(ev.convId);
        break;
      case "message":
        s.upsertMessage(ev.convId, ev.message);
        break;
      case "message_deleted":
        s.removeMessage(ev.convId, ev.messageId);
        break;
      case "delta":
        s.appendDelta(ev.convId, ev.messageId, ev.text, ev.reasoning);
        break;
      case "run":
        s.setRun(ev.convId, ev.run);
        break;
      case "client_call": {
        const run = s.runs[ev.convId];
        if (run && !run.pending.some((p) => p.callId === ev.call.callId)) {
          s.setRun(ev.convId, { ...run, pending: [...run.pending, ev.call] });
        }
        break;
      }
      case "memory_changed":
        useStore.setState((x) => ({ memoryVersion: x.memoryVersion + 1 }));
        break;
      case "config_changed":
        useStore.setState((x) => ({ configVersion: x.configVersion + 1 }));
        break;
      case "pdf_export":
        usePdfExports.getState().set(ev.job);
        break;
      case "notes_changed":
        if (ev.notesSeq > useNotes.getState().seq) void useNotes.getState().refresh();
        break;
      case "note_suggestions_changed":
        useSuggestions.getState().changed(ev.noteIds ?? [], ev.counts, ev.newPages);
        break;
      case "recent_changed":
        useRecent.getState().apply(ev.items);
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
      case "tables_changed":
        useTablesVersion.getState().bump(ev.tableId ?? null);
        break;
      case "tasks_changed":
        useStore.setState((x) => ({ tasksVersion: x.tasksVersion + 1 }));
        break;
      case "error":
        console.warn("服务端：", ev.message);
        break;
    }
  }
}

export const sync = new Sync();

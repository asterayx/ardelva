// 组织级 OrgHub WebSocket 实时同步：自动重连、焦点击活上报（用于桌面活跃抑制手机推送）、断线增量追平、壳推送注册与离屏提醒
import { api, auth } from "./api";
import { t } from "./i18n";
import { imDrafts, useImStore, type ImWsEvent } from "./im";
import { useHuddleStore } from "./huddle";
import { isTeamPageActive } from "./teamEmbed";
import { getKeepAlivePref, shellKeepAlive, shellNotifyIfAway, shellPushInfo } from "./shell";

class OrgSync {
  private ws?: WebSocket;
  private orgId: string | null = null;
  private stopped = true;
  private retry = 0;
  private retryTimer?: number;
  private pingTimer?: number;
  private lastHeard = 0;
  private registeredPushToken: string | null = null;
  private pendingBotStreams = new Map<string, { orgId: string; ev: ImWsEvent }>();
  private streamRaf = 0;
  private streamTimer?: number;

  private clearStreamFlush() {
    if (this.streamRaf) { cancelAnimationFrame(this.streamRaf); this.streamRaf = 0; }
    if (this.streamTimer !== undefined) { clearTimeout(this.streamTimer); this.streamTimer = undefined; }
    this.pendingBotStreams.clear();
  }

  private flushBotStreams = () => {
    this.streamRaf = 0;
    this.streamTimer = undefined;
    if (!this.pendingBotStreams.size) return;
    const batch = Array.from(this.pendingBotStreams.values());
    this.pendingBotStreams.clear();
    const im = useImStore.getState();
    for (const { orgId, ev } of batch) {
      if (this.stopped || this.orgId !== orgId) continue;
      im.applyEvent(orgId, ev);
    }
  };

  private scheduleBotStream(orgId: string, ev: ImWsEvent & { channelId: string }) {
    this.pendingBotStreams.set(`${orgId}:${ev.channelId}`, { orgId, ev });
    if (this.streamRaf || this.streamTimer !== undefined) return;
    if (typeof document !== "undefined" && document.hidden) {
      this.streamTimer = window.setTimeout(this.flushBotStreams, 200);
    } else if (typeof requestAnimationFrame === "function") {
      this.streamRaf = requestAnimationFrame(this.flushBotStreams);
    } else {
      this.streamTimer = window.setTimeout(this.flushBotStreams, 16);
    }
  }

  private async syncShellPush() {
    const info = await shellPushInfo();
    if (!info) return;
    if (info.channel === "selfhost") {
      shellKeepAlive(getKeepAlivePref());
    }
    const origin = typeof location !== "undefined" ? location.origin : "";
    const uid = auth.userId || "";
    const key = `${origin}|${uid}|${info.channel}:${info.token}`;
    if (this.registeredPushToken === key) return;
    try {
      await api("POST", "/devices", {
        token: info.token,
        channel: info.channel,
        platform: "android",
        environment: info.environment ?? "production",
      });
      this.registeredPushToken = key;
    } catch {
      // 下次重连时重试登记
    }
  }

  private onVisibility = () => {
    this.sendFocus();
    if (!document.hidden && this.orgId && !this.stopped) {
      this.flushBotStreams();
      void this.syncShellPush();
      if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.open();
      else {
        useImStore.getState().markAllCachedDirty(this.orgId);
        void useImStore.getState().loadChannels(this.orgId).catch(() => undefined);
        const active = useImStore.getState().activeChannelId;
        if (active) void useImStore.getState().syncMissed(this.orgId, active).catch(() => undefined);
      }
    }
  };

  private onAppActive = () => {
    if (!this.orgId || this.stopped) return;
    // P1-14：Android 回到前台或 FCM 令牌刷新时重新检查推送通道并恢复非 GMS 保活/长连同步
    void this.syncShellPush();
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.open();
    else {
      useImStore.getState().markAllCachedDirty(this.orgId);
      void useImStore.getState().loadChannels(this.orgId).catch(() => undefined);
      const active = useImStore.getState().activeChannelId;
      if (active) void useImStore.getState().syncMissed(this.orgId, active).catch(() => undefined);
    }
  };

  private onFocus = () => this.sendFocus();
  private onBlur = () => this.sendFocus();

  connect(orgId: string | null) {
    if (!orgId) { this.stop(); return; }
    if (this.orgId === orgId && !this.stopped) return;
    this.stop();
    this.orgId = orgId;
    this.stopped = false;
    useImStore.getState().setOrg(orgId);
    void useImStore.getState().loadChannels(orgId).catch(() => undefined);
    void this.syncShellPush();
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("ardelva-team-visible", this.onFocus);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("ardelva-app-active", this.onAppActive);
    this.open();
  }

  stop() {
    this.stopped = true;
    this.orgId = null;
    this.retry = 0;
    this.registeredPushToken = null;
    this.clearStreamFlush();
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("focus", this.onFocus);
    window.removeEventListener("ardelva-team-visible", this.onFocus);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("ardelva-app-active", this.onAppActive);
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch {}
    }
    shellKeepAlive(false);
    useImStore.getState().setConnection("offline");
  }

  private sendFocus() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const active = isTeamPageActive();
    try { this.ws.send(JSON.stringify({ type: "focus", active })); } catch {}
  }

  private open() {
    if (this.stopped || !this.orgId) return;
    const orgId = this.orgId;
    useImStore.getState().setConnection("connecting");
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const qs = new URLSearchParams();
    if (auth.userId) qs.set("expectedUser", auth.userId);
    const winShell = (window as unknown as { ardelvaShell?: { platform?: string } }).ardelvaShell;
    qs.set("platform", winShell?.platform || "web");
    const ws = new WebSocket(`${proto}://${location.host}/api/o/${encodeURIComponent(orgId)}/ws?${qs}`);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.stopped) { ws.close(); return; }
      this.retry = 0;
      this.lastHeard = Date.now();
      useImStore.getState().setConnection("online");
      try {
        ws.send(JSON.stringify({ type: "hello" }));
        this.sendFocus();
      } catch {}
      clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastHeard > 65_000) {
          try { ws.close(); } catch {}
          return;
        }
        const active = isTeamPageActive();
        try { ws.send(JSON.stringify({ type: "ping", active })); } catch {}
      }, 25_000);
      // R6-P1-01：重连后将本组织内全部已缓存非活跃频道标为待追平，同时刷新频道列表并立即补齐已完成首次水化的当前打开会话
      const st = useImStore.getState();
      st.markAllCachedDirty(orgId);
      void st.loadChannels(orgId).catch(() => undefined);
      const active = st.activeChannelId;
      if (active && !st.accessDenied[active] && st.lastMutationSeq[active] !== undefined) {
        void st.syncMissed(orgId, active).catch(() => undefined);
      }
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastHeard = Date.now();
      if (typeof e.data !== "string") return;
      try {
        const ev = JSON.parse(e.data) as ImWsEvent;
        if (ev.type === "pong") return;
        if (ev.type === "bot_stream" && (ev.status === "running" || ev.status === "queued")) {
          this.scheduleBotStream(orgId, ev);
          return;
        }
        if (this.pendingBotStreams.size) this.flushBotStreams();
        useImStore.getState().applyEvent(orgId, ev);
        useHuddleStore.getState().applyWsEvent(orgId, ev);
        if (ev.type === "message_new") {
          const msg = ev.message;
          const myActor = auth.userId ? `u:${auth.userId}` : "";
          const ch = useImStore.getState().channels.find((c) => c.id === ev.channelId);
          if (msg.senderId !== myActor && !ch?.muted) {
            const title = ch && ch.kind !== "dm" ? `${ch.name} · ${msg.senderName}` : msg.senderName;
            const body = msg.content
              ? msg.content.slice(0, 100)
              : (msg.attachments.length ? t("[文件] {name}", { name: msg.attachments[0].name }) : t("新消息"));
            shellNotifyIfAway(title, body, `/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(ev.channelId)}`);
          }
        }
      } catch {}
    };

    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.clearStreamFlush();
      clearInterval(this.pingTimer);
      clearTimeout(this.retryTimer);
      useImStore.getState().setConnection("offline");
      // P1-06 / R5-P1-06 / R6-P1-03：4001 会话退出 / 4003 被移出组织：清空客户端缓存、草稿、设备绑定缓存与通话状态，停止重连与保活
      if (e.code === 4001 || e.code === 4003) {
        this.stopped = true;
        this.orgId = null;
        this.retry = 0;
        this.registeredPushToken = null;
        shellKeepAlive(false);
        if (e.code === 4001) imDrafts.clearAll();
        else imDrafts.clearOrg(orgId);
        useImStore.getState().reset();
        useHuddleStore.getState().reset();
        return;
      }
      if (this.stopped) return;
      const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.retry++, 5)));
      this.retryTimer = window.setTimeout(() => this.open(), delay);
    };

    ws.onerror = () => {
      // onclose 会统一处理重连
    };
  }
}

export const orgSync = new OrgSync();

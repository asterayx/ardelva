import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  canPublishSourcesFor,
  normalizeLiveKitUrls,
  resolveDeploymentRtcConfig,
} from "../src/rtc/adapter";
import {
  LiveKitAdapter,
  signHs256Jwt,
  verifyHs256Jwt,
} from "../src/rtc/livekit";

describe("RTC LiveKit adapter & grants", () => {
  it("normalizes LiveKit ws/wss/http/https URLs and rejects invalid ones", () => {
    assert.deepEqual(normalizeLiveKitUrls("wss://lk.example.com/"), {
      wsUrl: "wss://lk.example.com",
      httpUrl: "https://lk.example.com",
    });
    assert.deepEqual(normalizeLiveKitUrls("http://127.0.0.1:7880"), {
      wsUrl: "ws://127.0.0.1:7880",
      httpUrl: "http://127.0.0.1:7880",
    });
    assert.equal(normalizeLiveKitUrls("ftp://lk.example.com"), null);
    assert.equal(normalizeLiveKitUrls("wss://user:pass@lk.example.com"), null);
    assert.equal(normalizeLiveKitUrls(""), null);
  });

  it("enforces D4/D13/P0-06 publish grants: initial camera/mic only, desktop screen_share only with lock, never screen_share_audio", () => {
    const deskInitial = canPublishSourcesFor("desktop");
    assert.deepEqual(deskInitial, ["camera", "microphone"]);
    assert.ok(!deskInitial.includes("screen_share"), "初始令牌不应预先授予 screen_share");

    const deskGranted = canPublishSourcesFor("desktop", true);
    assert.deepEqual(deskGranted, ["camera", "microphone", "screen_share"]);
    assert.ok(!deskGranted.includes("screen_share_audio"), "桌面端不能推系统音频");

    const mobile = canPublishSourcesFor("mobile", true);
    assert.deepEqual(mobile, ["camera", "microphone"]);
    assert.ok(!mobile.includes("screen_share"), "移动端不能推屏幕共享");
    assert.ok(!mobile.includes("screen_share_audio"), "移动端不能推屏幕音频");
  });

  it("resolves deployment default RTC config only when complete", () => {
    assert.equal(resolveDeploymentRtcConfig({ DEFAULT_RTC_URL: "wss://lk.example.com" }), null);
    assert.equal(
      resolveDeploymentRtcConfig({
        DEFAULT_RTC_PROVIDER: "agora",
        DEFAULT_RTC_URL: "wss://lk.example.com",
        DEFAULT_RTC_API_KEY: "k",
        DEFAULT_RTC_API_SECRET: "s",
      }),
      null,
    );
    const ok = resolveDeploymentRtcConfig({
      DEFAULT_RTC_PROVIDER: "livekit",
      DEFAULT_RTC_URL: "https://lk.example.com/",
      DEFAULT_RTC_API_KEY: "APIkey1",
      DEFAULT_RTC_API_SECRET: "secret123456",
    });
    assert.equal(ok?.provider, "livekit");
    assert.equal(ok?.url, "wss://lk.example.com");
    assert.equal(ok?.httpUrl, "https://lk.example.com");
    assert.equal(ok?.source, "default");
  });

  it("issues verifiable HS256 LiveKit join tokens scoped by room and platform", async () => {
    const adapter = new LiveKitAdapter({
      provider: "livekit",
      url: "wss://lk.example.com",
      httpUrl: "https://lk.example.com",
      apiKey: "API-test-key",
      apiSecret: "super-secret-livekit-key-123456",
      source: "org",
    });

    const desk = await adapter.issueToken({
      roomName: "o-abc:mt-1",
      identity: "u:alice",
      name: "Alice",
      platform: "desktop",
      metadata: JSON.stringify({ channelId: "ch-1" }),
      ttlSec: 300,
    });
    assert.equal(desk.canScreenShare, true);
    const deskClaims = await verifyHs256Jwt(desk.token, "super-secret-livekit-key-123456");
    assert.ok(deskClaims);
    assert.equal(deskClaims.iss, "API-test-key");
    assert.equal(deskClaims.sub, "u:alice");
    assert.equal(deskClaims.name, "Alice");
    const deskVideo = deskClaims.video as Record<string, unknown>;
    assert.equal(deskVideo.roomJoin, true);
    assert.equal(deskVideo.room, "o-abc:mt-1");
    assert.deepEqual(deskVideo.canPublishSources, ["camera", "microphone"]);

    const deskWithLock = await adapter.issueToken({
      roomName: "o-abc:mt-1",
      identity: "u:alice",
      name: "Alice",
      platform: "desktop",
      grantScreenShare: true,
    });
    const deskLockClaims = await verifyHs256Jwt(deskWithLock.token, "super-secret-livekit-key-123456");
    assert.deepEqual((deskLockClaims?.video as Record<string, unknown>).canPublishSources, ["camera", "microphone", "screen_share"]);

    const mob = await adapter.issueToken({
      roomName: "o-abc:mt-1",
      identity: "u:bob",
      name: "Bob",
      platform: "mobile",
      grantScreenShare: true,
    });
    assert.equal(mob.canScreenShare, false);
    const mobClaims = await verifyHs256Jwt(mob.token, "super-secret-livekit-key-123456");
    const mobVideo = mobClaims?.video as Record<string, unknown>;
    assert.deepEqual(mobVideo.canPublishSources, ["camera", "microphone"]);

    assert.equal(await verifyHs256Jwt(desk.token, "wrong-secret"), null);
  });

  it("verifies LiveKit webhook JWT signature, timestamps, eventId and SHA-256 body digest", async () => {
    const apiKey = "API-wh-key";
    const apiSecret = "webhook-secret-987654321";
    const adapter = new LiveKitAdapter({
      provider: "livekit",
      url: "wss://lk.example.com",
      httpUrl: "https://lk.example.com",
      apiKey,
      apiSecret,
      source: "org",
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      id: "EV_12345",
      event: "participant_left",
      room: { sid: "RM_999", name: "o-123:mt-9", metadata: JSON.stringify({ channelId: "ch-9" }) },
      participant: { sid: "PA_777", identity: "u:bob" },
      createdAt: String(nowSec),
    });
    const sha = createHash("sha256").update(body).digest("base64");
    const jwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 5, exp: nowSec + 60, sha256: sha }, apiSecret);

    const parsed = await adapter.verifyWebhook(body, `Bearer ${jwt}`);
    assert.deepEqual(parsed, {
      eventId: "EV_12345",
      event: "participant_left",
      roomName: "o-123:mt-9",
      roomSid: "RM_999",
      roomMetadata: JSON.stringify({ channelId: "ch-9" }),
      participantIdentity: "u:bob",
      participantSid: "PA_777",
      createdAt: nowSec * 1000,
    });

    // 篡改请求体应拒绝
    assert.equal(await adapter.verifyWebhook(body + " ", `Bearer ${jwt}`), null);
    // 错误密钥签名应拒绝
    const badJwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 5, exp: nowSec + 60, sha256: sha }, "other-secret");
    assert.equal(await adapter.verifyWebhook(body, `Bearer ${badJwt}`), null);
    // 缺少 exp 应拒绝（P1-11）
    const noExpJwt = await signHs256Jwt({ iss: apiKey, sha256: sha }, apiSecret);
    assert.equal(await adapter.verifyWebhook(body, `Bearer ${noExpJwt}`), null);
    // 过期应拒绝
    const expJwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 200, exp: nowSec - 100, sha256: sha }, apiSecret);
    assert.equal(await adapter.verifyWebhook(body, `Bearer ${expJwt}`), null);
    // 陈旧 createdAt 应拒绝（防重放）
    const oldBody = JSON.stringify({
      id: "EV_OLD",
      event: "participant_left",
      room: { name: "o-123:mt-9" },
      participant: { identity: "u:bob" },
      createdAt: nowSec - 3600,
    });
    const oldSha = createHash("sha256").update(oldBody).digest("base64");
    const oldJwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 5, exp: nowSec + 60, sha256: oldSha }, apiSecret);
    assert.equal(await adapter.verifyWebhook(oldBody, `Bearer ${oldJwt}`), null);
  });

  it("NEW-P0-01 / P1-10: UpdateParticipant uses UPPERCASE protojson TrackSource enums, refuses empty sources, enforces 404 on grant, and defaults TTL to 600s", async () => {
    const adapter = new LiveKitAdapter({
      provider: "livekit",
      url: "wss://lk.example.com",
      httpUrl: "https://lk.example.com",
      apiKey: "API-test-key",
      apiSecret: "super-secret-livekit-key-123456",
      source: "org",
    });

    // 默认 TTL 为 600 秒（P1-10）
    const before = Math.floor(Date.now() / 1000);
    const tok = await adapter.issueToken({
      roomName: "o-1:mt-1",
      identity: "u:alice",
      name: "Alice",
      platform: "desktop",
    });
    const claims = await verifyHs256Jwt(tok.token, "super-secret-livekit-key-123456");
    assert.ok(claims);
    const ttl = Number(claims.exp) - Number(claims.nbf ?? before);
    assert.ok(ttl >= 595 && ttl <= 605, `default TTL should be ~600s, got ${ttl}`);

    // UpdateParticipant 校验：拦截 globalThis.fetch 验证真实发送载荷
    const origFetch = globalThis.fetch;
    const sent: Array<{ url: string; body: any }> = [];
    let nextStatus = 200;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(nextStatus === 200 ? "{}" : JSON.stringify({ code: "not_found" }), { status: nextStatus });
    }) as typeof fetch;
    try {
      await adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", ["camera", "microphone", "screen_share"]);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].url, "https://lk.example.com/twirp/livekit.RoomService/UpdateParticipant");
      assert.deepEqual(sent[0].body.permission, {
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        canPublishSources: ["CAMERA", "MICROPHONE", "SCREEN_SHARE"],
      });
      assert.ok(!sent[0].body.permission.canPublishSources.includes("SCREEN_SHARE_AUDIO"));

      // 空列表必须直接拒绝（防止 LiveKit 把空列表当成放开全部源）
      await assert.rejects(
        () => adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", []),
        /canPublishSources cannot be empty/,
      );

      // 授予权限时遇到 404 必须失败（不可吞掉），撤销时 allowNotFound: true 才可忽略结构化 Twirp not_found
      nextStatus = 404;
      await assert.rejects(
        () => adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", ["camera", "microphone", "screen_share"]),
        /404/,
      );
      await adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", ["camera", "microphone"], { allowNotFound: true });

      // R4-P0-04：路由 404（bad_route）或网关 HTML 404 即使 allowNotFound: true 也必须抛出，严禁误判为参与者已离开
      globalThis.fetch = (async () => new Response(JSON.stringify({ code: "bad_route", msg: "no handler" }), { status: 404 })) as typeof fetch;
      await assert.rejects(
        () => adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", ["camera", "microphone"], { allowNotFound: true }),
        /bad_route/,
      );
      await assert.rejects(() => adapter.removeParticipant("o-1:mt-1", "u:alice"), /bad_route/);
      await assert.rejects(() => adapter.deleteRoom("o-1:mt-1"), /bad_route/);
      globalThis.fetch = (async () => new Response("<html>404 Not Found</html>", { status: 404 })) as typeof fetch;
      await assert.rejects(
        () => adapter.updateParticipantPermissions("o-1:mt-1", "u:alice", ["camera", "microphone"], { allowNotFound: true }),
        /HTTP 404/,
      );

      // R3-P1-04：getParticipant 正常返回在线实例 SID，结构化 not_found 返回 null，bad_route 抛出
      globalThis.fetch = (async () => new Response(JSON.stringify({ sid: "PA_LIVE", identity: "u:bob#g2", state: "ACTIVE" }), { status: 200 })) as typeof fetch;
      const livePart = await adapter.getParticipant("o-1:mt-1", "u:bob#g2");
      assert.deepEqual(livePart, { sid: "PA_LIVE", identity: "u:bob#g2", state: "ACTIVE" });

      globalThis.fetch = (async () => new Response(JSON.stringify({ code: "not_found", msg: "participant does not exist" }), { status: 404 })) as typeof fetch;
      assert.equal(await adapter.getParticipant("o-1:mt-1", "u:bob#g2"), null);

      globalThis.fetch = (async () => new Response(JSON.stringify({ code: "bad_route" }), { status: 404 })) as typeof fetch;
      await assert.rejects(() => adapter.getParticipant("o-1:mt-1", "u:bob#g2"), /bad_route/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("detects Apple native LiveKit Huddle bridge capabilities for Mac Catalyst vs iOS", async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    try {
      const posted: unknown[] = [];
      (globalThis as { window?: unknown }).window = {
        __ardelvaNativeHuddle: { supported: true, platform: "desktop", canScreenShare: true },
        webkit: { messageHandlers: { ardelvaNativeHuddle: { postMessage: (m: unknown) => posted.push(m) } } },
        addEventListener: () => undefined,
      };
      const huddleMod = await import("../web/lib/huddle");
      assert.deepEqual(huddleMod.getNativeHuddleBridge(), {
        supported: true,
        platform: "desktop",
        canScreenShare: true,
      });
      assert.equal(huddleMod.detectRtcPlatform(), "desktop");
      assert.equal(huddleMod.canStartScreenShare(), true);
      assert.equal(huddleMod.postNativeHuddle({ action: "maximize", meetingId: "mt-1" }), true);
      assert.deepEqual(posted, [{ action: "maximize", meetingId: "mt-1" }]);

      // iOS 原生桥：platform 为 mobile 且禁止发起屏幕共享（D4/D13）
      (globalThis as { window?: unknown }).window = {
        __ardelvaNativeHuddle: { supported: true, platform: "mobile", canScreenShare: false },
        webkit: { messageHandlers: { ardelvaNativeHuddle: { postMessage: (m: unknown) => posted.push(m) } } },
        addEventListener: () => undefined,
      };
      assert.equal(huddleMod.detectRtcPlatform(), "mobile");
      assert.equal(huddleMod.canStartScreenShare(), false);

      // Mac Catalyst 旧系统（< 18.2）：platform 为 desktop，但 canScreenShare 为 false
      (globalThis as { window?: unknown }).window = {
        __ardelvaNativeHuddle: { supported: true, platform: "desktop", canScreenShare: false },
        addEventListener: () => undefined,
      };
      assert.equal(huddleMod.detectRtcPlatform(), "desktop");
      assert.equal(huddleMod.canStartScreenShare(), false);
    } finally {
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
    }
  });
});

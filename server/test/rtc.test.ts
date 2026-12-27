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

  it("enforces D4/D13 publish grants: desktop video-only screen share, mobile view-only", () => {
    const desktop = canPublishSourcesFor("desktop");
    assert.deepEqual(desktop, ["camera", "microphone", "screen_share"]);
    assert.ok(!desktop.includes("screen_share_audio"), "桌面端不能推系统音频");

    const mobile = canPublishSourcesFor("mobile");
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
    assert.deepEqual(deskVideo.canPublishSources, ["camera", "microphone", "screen_share"]);

    const mob = await adapter.issueToken({
      roomName: "o-abc:mt-1",
      identity: "u:bob",
      name: "Bob",
      platform: "mobile",
    });
    assert.equal(mob.canScreenShare, false);
    const mobClaims = await verifyHs256Jwt(mob.token, "super-secret-livekit-key-123456");
    const mobVideo = mobClaims?.video as Record<string, unknown>;
    assert.deepEqual(mobVideo.canPublishSources, ["camera", "microphone"]);

    assert.equal(await verifyHs256Jwt(desk.token, "wrong-secret"), null);
  });

  it("verifies LiveKit webhook JWT signature and SHA-256 body digest", async () => {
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

    const body = JSON.stringify({
      event: "participant_left",
      room: { name: "o-123:mt-9", metadata: JSON.stringify({ channelId: "ch-9" }) },
      participant: { identity: "u:bob" },
      createdAt: 1700000000,
    });
    const sha = createHash("sha256").update(body).digest("base64");
    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 5, exp: nowSec + 60, sha256: sha }, apiSecret);

    const parsed = await adapter.verifyWebhook(body, `Bearer ${jwt}`);
    assert.deepEqual(parsed, {
      event: "participant_left",
      roomName: "o-123:mt-9",
      roomMetadata: JSON.stringify({ channelId: "ch-9" }),
      participantIdentity: "u:bob",
      createdAt: 1700000000,
    });

    // 篡改请求体应拒绝
    assert.equal(await adapter.verifyWebhook(body + " ", `Bearer ${jwt}`), null);
    // 错误密钥签名应拒绝
    const badJwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 5, exp: nowSec + 60, sha256: sha }, "other-secret");
    assert.equal(await adapter.verifyWebhook(body, `Bearer ${badJwt}`), null);
    // 过期应拒绝
    const expJwt = await signHs256Jwt({ iss: apiKey, nbf: nowSec - 200, exp: nowSec - 100, sha256: sha }, apiSecret);
    assert.equal(await adapter.verifyWebhook(body, `Bearer ${expJwt}`), null);
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dispatchPushBatch,
  normalizePushChannel,
  normalizePushPlatform,
  resetPushTokenCachesForTest,
  validateDeviceToken,
  type MultiPushConfig,
  type PushDevice,
} from "../src/push";

function toPem(pkcs8: ArrayBuffer, label = "PRIVATE KEY"): string {
  const b64 = Buffer.from(pkcs8).toString("base64");
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function generateTestKeys() {
  const ec = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rsa = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  return {
    apnsPem: toPem(await crypto.subtle.exportKey("pkcs8", ec.privateKey)),
    fcmPem: toPem(await crypto.subtle.exportKey("pkcs8", rsa.privateKey)),
  };
}

test("token and channel normalization validates apns, apns_voip, fcm, and selfhost", () => {
  assert.equal(normalizePushChannel(undefined), "apns");
  assert.equal(normalizePushChannel("apns_voip"), "apns_voip");
  assert.equal(normalizePushChannel("fcm"), "fcm");
  assert.equal(normalizePushChannel("selfhost"), "selfhost");
  assert.equal(normalizePushChannel("unknown"), null);

  assert.equal(normalizePushPlatform(undefined, "fcm"), "android");
  assert.equal(normalizePushPlatform(undefined, "selfhost"), "android");
  assert.equal(normalizePushPlatform(undefined, "apns_voip"), "ios");
  assert.equal(normalizePushPlatform("windows", "selfhost"), "windows");

  const hex = "A1B2C3D4".repeat(8);
  assert.equal(validateDeviceToken(hex, "apns"), hex.toLowerCase());
  assert.equal(validateDeviceToken("not-hex!", "apns"), null);
  assert.equal(validateDeviceToken("fcmToken_12345:APA91bExampleTokenString0123456789", "fcm"), "fcmToken_12345:APA91bExampleTokenString0123456789");
  assert.equal(validateDeviceToken("short", "fcm"), null);
  assert.equal(validateDeviceToken("android-device-install-id-12345", "selfhost"), "android-device-install-id-12345");
});

test("dispatchPushBatch routes IM, call_invite, and call_handled across APNs, PushKit VoIP, FCM, and selfhost", async () => {
  resetPushTokenCachesForTest();
  const { apnsPem, fcmPem } = await generateTestKeys();
  const cfg: MultiPushConfig = {
    apns: { key: apnsPem, keyId: "KEY123", teamId: "TEAM456", topic: "ai.ardelva.app" },
    fcm: { projectId: "ardelva-prod", clientEmail: "push@ardelva-prod.iam.gserviceaccount.com", privateKey: fcmPem },
  };

  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = v;
    }
    if (url === "https://oauth2.googleapis.com/token") {
      calls.push({ url, headers, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ access_token: "ya29.fake-fcm-token", expires_in: 3600 }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, headers, body });
    return new Response(JSON.stringify({ name: "ok" }), { status: 200 });
  };

  const devices: PushDevice[] = [
    { token: "a".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns", platform: "ios" },
    { token: "b".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns_voip", platform: "ios" },
    { token: "c".repeat(64), environment: "sandbox", sessionId: "ios-2", channel: "apns", platform: "ios" },
    { token: "fcmToken_12345:APA91bValidAndroidToken0123456789", environment: "production", sessionId: "and-1", channel: "fcm", platform: "android" },
    { token: "selfhost-android-install-001", environment: "production", sessionId: "and-2", channel: "selfhost", platform: "android" },
  ];

  // 1. Regular IM message: goes to APNs alert (ios-1, ios-2) + FCM (notification + data), NEVER to apns_voip or selfhost
  calls.length = 0;
  const inv1 = await dispatchPushBatch(cfg, devices, {
    kind: "im",
    title: "研发群 · Alice",
    body: "看一下接口文档",
    extra: { kind: "im", orgId: "org1", channelId: "ch1", convId: "im:ch1", path: "/team/org1/c/ch1" },
  }, fakeFetch);
  assert.deepEqual(inv1, []);
  const pushUrls1 = calls.map((c) => c.url);
  assert.ok(pushUrls1.includes(`https://api.push.apple.com/3/device/${"a".repeat(64)}`));
  assert.ok(pushUrls1.includes(`https://api.sandbox.push.apple.com/3/device/${"c".repeat(64)}`));
  assert.ok(!pushUrls1.includes(`https://api.push.apple.com/3/device/${"b".repeat(64)}`), "apns_voip must never receive non-call IM text");
  assert.ok(pushUrls1.includes("https://fcm.googleapis.com/v1/projects/ardelva-prod/messages:send"));
  const fcmIm = calls.find((c) => c.url.includes("fcm.googleapis.com"))!;
  assert.equal(fcmIm.body.message.notification.title, "研发群 · Alice");
  assert.equal(fcmIm.body.message.android.notification.channel_id, "im");

  // 2. call_invite: goes to ios-1 apns_voip (NOT ios-1 apns alert), ios-2 apns alert fallback (no voip token), and FCM data-only high-priority
  calls.length = 0;
  const inv2 = await dispatchPushBatch(cfg, devices, {
    kind: "call_invite",
    title: "Alice",
    body: "邀请你进行视频通话",
    extra: { kind: "call_invite", orgId: "org1", channelId: "ch1", meetingId: "m1", callKind: "direct_video", callerName: "Alice" },
    ttlSec: 45,
  }, fakeFetch);
  assert.deepEqual(inv2, []);
  assert.ok(!calls.some((c) => c.url.endsWith("a".repeat(64))), "ios-1 standard apns should be suppressed when apns_voip is registered");
  const voipCall = calls.find((c) => c.url.endsWith("b".repeat(64)))!;
  assert.ok(voipCall, "ios-1 apns_voip should receive call_invite");
  assert.equal(voipCall.headers["apns-push-type"], "voip");
  assert.equal(voipCall.headers["apns-topic"], "ai.ardelva.app.voip");
  assert.ok(Number(voipCall.headers["apns-expiration"]) > Math.floor(Date.now() / 1000));
  assert.equal(voipCall.body.meetingId, "m1");
  assert.ok(calls.some((c) => c.url.endsWith("c".repeat(64))), "ios-2 without voip should receive fallback apns alert");
  const fcmCall = calls.find((c) => c.url.includes("fcm.googleapis.com"))!;
  assert.equal(fcmCall.body.message.notification, undefined, "call_invite FCM should be data-only high priority");
  assert.equal(fcmCall.body.message.android.priority, "HIGH");
  assert.equal(fcmCall.body.message.android.ttl, "45s");
  assert.equal(fcmCall.body.message.data.meetingId, "m1");

  // 3. call_handled: goes ONLY to apns_voip and fcm (never standard apns alert or selfhost)
  calls.length = 0;
  await dispatchPushBatch(cfg, devices, {
    kind: "call_handled",
    title: "",
    body: "",
    extra: { kind: "call_handled", orgId: "org1", channelId: "ch1", meetingId: "m1", reason: "accepted" },
  }, fakeFetch);
  assert.equal(calls.length, 2);
  assert.ok(calls.some((c) => c.url.endsWith("b".repeat(64)) && c.body.reason === "accepted"));
  assert.ok(calls.some((c) => c.url.includes("fcm.googleapis.com") && c.body.message.data.kind === "call_handled"));
});

test("dispatchPushBatch returns expired APNs and UNREGISTERED FCM tokens for cleanup", async () => {
  resetPushTokenCachesForTest();
  const { apnsPem, fcmPem } = await generateTestKeys();
  const cfg: MultiPushConfig = {
    apns: { key: apnsPem, keyId: "KEY123", teamId: "TEAM456", topic: "ai.ardelva.app" },
    fcm: { projectId: "ardelva-prod", clientEmail: "push@ardelva-prod.iam.gserviceaccount.com", privateKey: fcmPem },
  };
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com")) {
      return new Response(JSON.stringify({ access_token: "ya29.fake", expires_in: 3600 }), { status: 200 });
    }
    if (url.includes("api.push.apple.com")) {
      return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
    }
    return new Response(
      JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
      { status: 404 },
    );
  };
  const invalid = await dispatchPushBatch(
    cfg,
    [
      { token: "d".repeat(64), environment: "production", channel: "apns", platform: "ios" },
      { token: "fcmDeadToken_123456789012345678901234567890", environment: "production", channel: "fcm", platform: "android" },
    ],
    { kind: "im", title: "Hi", body: "test", extra: { kind: "im" } },
    fakeFetch,
  );
  assert.deepEqual([...invalid].sort(), ["d".repeat(64), "fcmDeadToken_123456789012345678901234567890"].sort());
});

test("dispatchPushBatch ignores generic FCM 404, refreshes on 401, and falls back to APNs alert when VoIP fails", async () => {
  resetPushTokenCachesForTest();
  const { apnsPem, fcmPem } = await generateTestKeys();
  const cfg: MultiPushConfig = {
    apns: { key: apnsPem, keyId: "KEY123", teamId: "TEAM456", topic: "ai.ardelva.app" },
    fcm: { projectId: "ardelva-prod", clientEmail: "push@ardelva-prod.iam.gserviceaccount.com", privateKey: fcmPem },
  };
  let oauthCount = 0;
  let fcmAttempts = 0;
  const hitUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    hitUrls.push(url);
    if (url.includes("oauth2.googleapis.com")) {
      oauthCount++;
      return new Response(JSON.stringify({ access_token: `ya29.tok-${oauthCount}`, expires_in: 3600 }), { status: 200 });
    }
    if (url.includes("fcm.googleapis.com")) {
      fcmAttempts++;
      // 首次 401 应刷新令牌重试；第二次返回无 UNREGISTERED 的通用 404（项目配置错误）不应删令牌
      if (fcmAttempts === 1) return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }), { status: 401 });
      return new Response(JSON.stringify({ error: { status: "NOT_FOUND", message: "Project not found" } }), { status: 404 });
    }
    if (url.endsWith("b".repeat(64))) {
      // VoIP 令牌失效 -> 必须回退给同 session 的标准 APNs alert
      return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const invalid = await dispatchPushBatch(
    cfg,
    [
      { token: "a".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns", platform: "ios" },
      { token: "b".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns_voip", platform: "ios" },
      { token: "fcmKeepAliveToken_1234567890123456789012345", environment: "production", sessionId: "and-1", channel: "fcm", platform: "android" },
    ],
    {
      kind: "call_invite",
      title: "Alice",
      body: "邀请你进行语音通话",
      extra: { kind: "call_invite", meetingId: "m-fallback" },
    },
    fakeFetch,
  );
  assert.deepEqual(invalid, ["b".repeat(64)], "普通 FCM 404 不得误删令牌，仅删除已失效 VoIP 令牌");
  assert.equal(oauthCount, 2, "FCM 401 应刷新 OAuth2 令牌并重试一次");
  assert.equal(fcmAttempts, 2);
  assert.ok(hitUrls.some((u) => u.endsWith("a".repeat(64))), "同 Session VoIP 失效后应回退投递 APNs Alert");
});

test("NEW-P1-03: transient VoIP 429/503/network errors do NOT suppress APNs alert fallback and do NOT delete token", async () => {
  resetPushTokenCachesForTest();
  const { apnsPem } = await generateTestKeys();
  const cfg: MultiPushConfig = {
    apns: { key: apnsPem, keyId: "KEY123", teamId: "TEAM456", topic: "ai.ardelva.app" },
  };
  for (const mode of ["429", "503", "throw"] as const) {
    const hitUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      hitUrls.push(url);
      if (url.endsWith("b".repeat(64))) {
        if (mode === "throw") throw new Error("network timeout");
        return new Response(JSON.stringify({ reason: "ServiceUnavailable" }), { status: Number(mode) });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const invalid = await dispatchPushBatch(
      cfg,
      [
        { token: "a".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns", platform: "ios" },
        { token: "b".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns_voip", platform: "ios" },
      ],
      { kind: "call_invite", title: "Alice", body: "来电", extra: { kind: "call_invite", meetingId: `m-${mode}` } },
      fakeFetch,
    );
    assert.deepEqual(invalid, [], `mode=${mode}: 临时错误不得删除 VoIP 令牌`);
    assert.ok(hitUrls.some((u) => u.endsWith("a".repeat(64))), `mode=${mode}: VoIP 未确认送达时必须回退投递同 Session APNs Alert`);
  }
});

test("P2-04: FCM pipeline executes concurrently without waiting for slow APNs VoIP", async () => {
  resetPushTokenCachesForTest();
  const { apnsPem, fcmPem } = await generateTestKeys();
  const cfg: MultiPushConfig = {
    apns: { key: apnsPem, keyId: "KEY123", teamId: "TEAM456", topic: "ai.ardelva.app" },
    fcm: { projectId: "ardelva-prod", clientEmail: "push@ardelva-prod.iam.gserviceaccount.com", privateKey: fcmPem },
  };
  const order: string[] = [];
  let releaseVoip!: () => void;
  const voipGate = new Promise<void>((r) => { releaseVoip = r; });

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com")) {
      return new Response(JSON.stringify({ access_token: "ya29.par", expires_in: 3600 }), { status: 200 });
    }
    if (url.includes("fcm.googleapis.com")) {
      order.push("fcm_done");
      releaseVoip();
      return new Response(JSON.stringify({ name: "ok" }), { status: 200 });
    }
    if (url.endsWith("b".repeat(64))) {
      await voipGate;
      order.push("voip_done");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await dispatchPushBatch(
    cfg,
    [
      { token: "b".repeat(64), environment: "production", sessionId: "ios-1", channel: "apns_voip", platform: "ios" },
      { token: "fcmParallelToken_1234567890123456789012345", environment: "production", sessionId: "and-1", channel: "fcm", platform: "android" },
    ],
    { kind: "call_invite", title: "Alice", body: "来电", extra: { kind: "call_invite", meetingId: "m-par" } },
    fakeFetch,
  );
  assert.deepEqual(order, ["fcm_done", "voip_done"], "FCM 必须独立并发执行，不被慢 VoIP 阻塞");
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildForwardHeaders } from "../selfhost/proxy-headers.mjs";
import { RateLimiter } from "../src/limits";
import { limitedBody } from "../src/requestLimit";

describe("Phase 2 security hardening (SEC-08 / SEC-09 / SEC-10)", () => {
  it("strips x-real-ip unless TRUST_PROXY=1 and uses rightmost X-Forwarded-For from local proxy", () => {
    const req = {
      headers: {
        "x-forwarded-for": "1.2.3.4, 198.51.100.77",
        "x-real-ip": "9.9.9.9",
        "cf-connecting-ip": "8.8.8.8",
      },
      socket: { remoteAddress: "127.0.0.1" },
    };
    const h = buildForwardHeaders(req, "127.0.0.1:8788", {});
    assert.equal(h["x-forwarded-for"], "198.51.100.77");
    assert.equal(h["x-real-ip"], undefined);
    assert.equal(h["cf-connecting-ip"], undefined);

    const trusted = buildForwardHeaders(req, "127.0.0.1:8788", { TRUST_PROXY: "1" });
    assert.equal(trusted["x-forwarded-for"], "1.2.3.4, 198.51.100.77");
    assert.equal(trusted["x-real-ip"], "9.9.9.9");
  });

  it("evicts oldest buckets FIFO instead of clearing all rate-limit state under IP flood", () => {
    const rl = new RateLimiter(1, 0, 3);
    const t = 1_000_000;
    assert.equal(rl.take("a", t), true);
    assert.equal(rl.take("b", t), true);
    assert.equal(rl.take("attacker", t), true);
    assert.equal(rl.take("attacker", t), false);

    // Flood with new key: only oldest ("a") should be evicted, "attacker" remains throttled
    assert.equal(rl.take("flood-1", t), true);
    assert.equal(rl.take("attacker", t), false);
    // Second flood evicts "b", "attacker" still remains throttled
    assert.equal(rl.take("flood-2", t), true);
    assert.equal(rl.take("attacker", t), false);
  });

  it("enforces byte limit on streamed Response without Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    const res = new Response(stream);
    assert.equal(res.headers.get("content-length"), null);
    assert.equal(await limitedBody(res, 100), null);

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const okBuf = await limitedBody(new Response(okStream), 10);
    assert.ok(okBuf);
    assert.deepEqual(Array.from(new Uint8Array(okBuf)), [1, 2, 3, 4, 5]);
  });

  it("ships baseline security headers in server/public/_headers and PrintNote links use noopener noreferrer", () => {
    const headersFile = readFileSync(resolve(import.meta.dirname, "../public/_headers"), "utf8");
    assert.match(headersFile, /Content-Security-Policy:.*frame-ancestors 'none'/);
    assert.match(headersFile, /X-Content-Type-Options:\s*nosniff/);
    assert.match(headersFile, /Referrer-Policy:\s*no-referrer/);

    const printNote = readFileSync(resolve(import.meta.dirname, "../web/ui/PrintNote.tsx"), "utf8");
    assert.match(printNote, /rel="noopener noreferrer"/);
  });
});

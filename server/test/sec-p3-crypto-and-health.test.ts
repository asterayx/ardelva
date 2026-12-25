import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SecretBox, bytesToBase64 } from "../src/secure";
import { checkOrigin, probeProof, resetOriginCheck } from "../src/originCheck";

describe("Phase 3 crypto & health/origin hardening (SEC-12 / SEC-13)", () => {
  it("isolates SecretBox keys by HKDF domain and supports comma-separated key rotation", async () => {
    const boxA = new SecretBox("k1", { domain: "domain-a" });
    const boxB = new SecretBox("k1", { domain: "domain-b" });

    const sealedA = await boxA.seal("secret-alpha");
    assert.ok(sealedA.startsWith("g:v2:"));
    assert.equal(await boxA.open(sealedA), "secret-alpha");
    assert.equal(await boxB.open(sealedA), "", "different HKDF domain must not decrypt");

    // Key rotation: k2,k1 seals with k2 and decrypts ciphertexts from k1
    const rotated = new SecretBox("k2, k1", { domain: "domain-a" });
    assert.equal(await rotated.open(sealedA), "secret-alpha");
    const sealedNew = await rotated.seal("secret-beta");
    assert.equal(await rotated.open(sealedNew), "secret-beta");
    assert.equal(await new SecretBox("k2", { domain: "domain-a" }).open(sealedNew), "secret-beta");
    assert.equal(await boxA.open(sealedNew), "", "old key alone cannot decrypt new ciphertext");
  });

  it("decrypts legacy SHA-256 g:<iv>:<ct> ciphertexts through key rotation chain", async () => {
    const enc = new TextEncoder();
    const h = await crypto.subtle.digest("SHA-256", enc.encode("legacy-master"));
    const key = await crypto.subtle.importKey("raw", h, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode("legacy-value")));
    const legacyStored = `g:${bytesToBase64(iv)}:${bytesToBase64(ct)}`;

    const rotated = new SecretBox("new-master,legacy-master");
    assert.equal(await rotated.open(legacyStored), "legacy-value");
  });

  it("rejects plaintext fallback when SecretBox strict mode is enabled", async () => {
    const strictBox = new SecretBox("", { strict: true });
    assert.equal(strictBox.configured, false);
    await assert.rejects(() => strictBox.seal("top-secret"), /MASTER_KEY/);
  });

  it("excludes AUTH_TOKEN_DIGESTS from probeProof and strips redirect query strings in checkOrigin", async () => {
    const nonce = "0123456789abcdef0123456789abcdef";
    assert.equal(await probeProof({ AUTH_TOKEN_DIGESTS: '[{"user":"u","hash":"abc"}]' }, nonce), null);
    assert.ok(await probeProof({ MASTER_KEY: "k1" }, nonce));

    resetOriginCheck();
    const res = await checkOrigin(
      { PUBLIC_URL: "https://app.example.com", MASTER_KEY: "k1" },
      {
        force: true,
        fetcher: async () => new Response(null, {
          status: 302,
          headers: { location: "https://sso.internal.local/login?token=secret123#frag" },
        }),
      },
    );
    assert.equal(res.result, "redirect");
    assert.equal(res.detail, "https://sso.internal.local/login");
  });
});

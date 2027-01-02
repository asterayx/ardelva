// Only the authenticated, VPS-only manager can call this module. Never accept
// an upstream URL, an edition directory, or a download target from a client.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("./official.py", import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceIds = ["M05", "M11"];
const basisPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}$/;

function readReview(dir, id, file) {
  if (!existsSync(dir)) return null;
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid review");
  const manifest = join(dir, "manifest.yaml");
  if (!lstatSync(manifest).isFile()) throw Error("Invalid manifest");
  const bytes = readFileSync(manifest);
  const meta = JSON.parse(bytes);
  if (!Object.hasOwn(meta.files, "Guide.md") || meta.id !== id || meta.install_mode !== "external_install" ||
      meta.redistribution_status !== "quarantined" || !basisPattern.test(meta.internal_basis))
    throw Error("Invalid edition");
  if (!file) return {
    digest: hash(bytes), basis: meta.internal_basis, date: meta.retrieved_at,
    files: ["Guide.md", ...Object.keys(meta.files).filter(k => k !== "Guide.md").sort(), "manifest.yaml"],
  };
  // Serve only manifest entries and never render untrusted HTML or SVG inline.
  if (file === "manifest.yaml") return { text: bytes.toString() };
  if (!Object.hasOwn(meta.files, file) ||
      !/^(?:(?:Text|Assets)\/)?[a-zA-Z0-9_. -]+$/.test(file)) throw Error("Unknown file");
  if (file.includes("/") && !lstatSync(join(dir, file.split("/")[0])).isDirectory()) throw Error("Invalid path");
  const path = join(dir, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error("Invalid file");
  const data = readFileSync(path);
  if (hash(data) !== meta.files[file]) throw Error("Changed file");
  if (/\.(png|jpe?g|svg|pdf)$/i.test(file)) return { base64: data.toString("base64") };
  return { text: data.toString() };
}

export function officialSources(root, org, sources) {
  return sources.filter(s => s.mode === "external_install" && sourceIds.includes(s.id)).map(s => {
    let review = null, damaged = false;
    try { review = readReview(join(root, "official", org, s.id), s.id); }
    catch { damaged = true; }
    const current = s.enabled ? s.version : null;
    const revision = hash(JSON.stringify([s.id, s.version, s.enabled, review?.digest, damaged, s.terms]));
    return { id: s.id, current, assets: s.assets, revision, review, damaged };
  });
}

export function officialRequest({ root, data, org, sources, body, send, start, headers }) {
  const { action, source, revision, basis, confirm, file } = body;
  const item = officialSources(root, org, sources).find(s => s.id === source);
  if (!item || revision !== item.revision) return send(409, {});
  const { review } = item;
  const dir = join(root, "official", org, source);
  if (action === "discard" && (item.damaged || (review && confirm === review.digest))) {
    rmSync(dir, { recursive: true });
    return send(200, { discarded: true });
  }
  if (action === "prepare") {
    if (item.damaged || review || body.authorized !== true || typeof basis !== "string" || !basisPattern.test(basis))
      return send(400, {});
    return start(runner, { source, action, basis, org, data });
  }
  const s = sources.find(s => s.id === source);
  const expected = [s.version ?? null, !!s.enabled];
  if (action === "disable" && item.current && confirm === item.current)
    return start(runner, { source, action, expected, org, data, headers });
  if (!review || confirm !== review.digest) return send(409, {});
  if (action === "preview" && review.files.includes(file)) {
    try { return send(200, readReview(dir, source, file)); }
    catch { return send(409, { error: "Review file changed" }); }
  }
  if (action === "publish" && body.reviewed === true && basis === review.basis)
    return start(runner, { source, action, expected, org, data, headers, basis, confirm });
  return send(400, {});
}

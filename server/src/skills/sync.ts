import type { SandboxHandle } from "../tools/sandbox";

/**
 * Content-addressed sandbox skill staging (inspired by Mistral Vibe's digest-based skill caching).
 * - Uses SHA-256 digests instead of byte-length heuristics so same-sized edits are always refreshed.
 * - Skips redundant writes on warm containers when both sandbox listing and SHA-256 digest match.
 * - Prunes stale files removed from the skill folder when the warm container still has them.
 * - Writes zero extra metadata files into the sandbox directory.
 */

export interface SkillSyncEntry {
  rel: string;
  read: () => Promise<Uint8Array | null>;
}

export interface SkillSyncResult {
  written: number;
  skipped: number;
  removed: number;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  return !rel.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

export class SkillSandboxSync {
  /** Cache key (`${convId}:${dir}`) -> Map<relPath, sha256Hex> */
  private readonly digests = new Map<string, Map<string, string>>();

  clearConversation(convId: string) {
    const prefix = convId + ":";
    for (const k of this.digests.keys()) {
      if (k.startsWith(prefix)) this.digests.delete(k);
    }
  }

  async sync(
    box: SandboxHandle,
    convId: string,
    dir: string,
    entries: readonly SkillSyncEntry[],
    signal: AbortSignal,
  ): Promise<SkillSyncResult> {
    const cold = await box.prepare();
    const cacheKey = `${convId}:${dir}`;
    if (cold === true) this.digests.delete(cacheKey);

    const existing = await box.listFiles(dir);
    const haveSize = new Map(existing.map((e) => [e.path, e.size]));
    if (haveSize.size === 0) this.digests.delete(cacheKey);

    const prevDigests = this.digests.get(cacheKey) ?? new Map<string, string>();
    const nextDigests = new Map<string, string>();
    const desiredPaths = new Set<string>();

    let written = 0;
    let skipped = 0;

    for (const { rel, read } of entries) {
      signal.throwIfAborted();
      if (!isSafeRelativePath(rel)) continue;
      const bytes = await read();
      if (!bytes) continue;
      desiredPaths.add(rel);
      const digest = await sha256Hex(bytes);
      if (haveSize.get(rel) === bytes.byteLength && prevDigests.get(rel) === digest) {
        nextDigests.set(rel, digest);
        skipped += 1;
        continue;
      }
      await box.writeFile(`${dir}/${rel}`, bytes);
      nextDigests.set(rel, digest);
      written += 1;
    }

    const stale = [...haveSize.keys()].filter((rel) => !desiredPaths.has(rel) && isSafeRelativePath(rel));
    let removed = 0;
    if (stale.length) {
      signal.throwIfAborted();
      const script = [
        "import json, os",
        `base = os.path.realpath(${JSON.stringify(dir)})`,
        `rels = json.loads(${JSON.stringify(JSON.stringify(stale))})`,
        "for rel in rels:",
        "    p = os.path.realpath(os.path.join(base, rel))",
        "    if p.startswith(base + os.sep) and os.path.isfile(p):",
        "        os.remove(p)",
      ].join("\n");
      try {
        const res = await box.runPython(crypto.randomUUID(), script, 10);
        if (res.exitCode === 0) removed = stale.length;
      } catch {
        // Best-effort cleanup; do not fail skill loading if sandbox cleanup helper is unavailable.
      }
    }

    this.digests.set(cacheKey, nextDigests);
    if (this.digests.size > 200) {
      const oldest = this.digests.keys().next().value;
      if (oldest) this.digests.delete(oldest);
    }
    return { written, skipped, removed };
  }
}

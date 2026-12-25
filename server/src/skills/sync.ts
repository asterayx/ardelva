import type { SandboxHandle } from "../tools/sandbox";

/**
 * Content-addressed sandbox skill staging (inspired by Mistral Vibe's digest-based skill caching).
 * - Uses SHA-256 digests verified against actual sandbox file contents so same-sized mutations inside
 *   the sandbox container are always detected and repaired.
 * - Fails loudly if a declared source file cannot be read (never misclassifying read failure as deletion).
 * - Detects `listFiles` truncation and surfaces cleanup failures honestly.
 * - Writes zero extra metadata files into the sandbox directory.
 */

export const SANDBOX_LIST_LIMIT = 500;

export interface SkillSyncEntry {
  rel: string;
  read: () => Promise<Uint8Array | null>;
}

export interface SkillSyncResult {
  written: number;
  skipped: number;
  removed: number;
  cleanupFailed?: boolean;
  listingTruncated?: boolean;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  return !rel.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

/**
 * Compute actual SHA-256 digests of candidate files currently inside the sandbox.
 * Uses a single lightweight Python pass when available, falling back to `box.readFile()`.
 */
async function readSandboxDigests(
  box: SandboxHandle,
  dir: string,
  rels: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!rels.length) return out;
  const script = [
    "import hashlib, json, os",
    `base = os.path.realpath(${JSON.stringify(dir)})`,
    `targets = json.loads(${JSON.stringify(JSON.stringify(rels))})`,
    "res = {}",
    "for rel in targets:",
    "    p = os.path.realpath(os.path.join(base, rel))",
    "    if p.startswith(base + os.sep) and os.path.isfile(p):",
    "        h = hashlib.sha256()",
    "        with open(p, 'rb') as f:",
    "            for chunk in iter(lambda: f.read(65536), b''):",
    "                h.update(chunk)",
    "        res[rel] = h.hexdigest()",
    "print(json.dumps(res))",
  ].join("\n");
  try {
    const r = await box.runPython(crypto.randomUUID(), script, 10);
    if (r.exitCode === 0 && r.stdout.trim()) {
      const parsed = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out.set(k, v);
      }
      return out;
    }
  } catch {
    // Fall back to readFile() per candidate below.
  }
  for (const rel of rels) {
    try {
      const bytes = await box.readFile(`${dir}/${rel}`);
      out.set(rel, await sha256Hex(bytes));
    } catch {
      // Missing or unreadable in sandbox -> will be rewritten.
    }
  }
  return out;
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
    const listingTruncated = existing.length >= SANDBOX_LIST_LIMIT;
    const haveSize = new Map(existing.map((e) => [e.path, e.size]));
    if (haveSize.size === 0) this.digests.delete(cacheKey);

    const prevDigests = this.digests.get(cacheKey) ?? new Map<string, string>();
    const nextDigests = new Map<string, string>();

    // Phase 1: build the complete desired set from declared entries and read all source bytes before mutating sandbox.
    const validEntries = entries.filter((e) => isSafeRelativePath(e.rel));
    const desiredPaths = new Set(validEntries.map((e) => e.rel));
    const loaded: { rel: string; bytes: Uint8Array; digest: string }[] = [];
    for (const { rel, read } of validEntries) {
      signal.throwIfAborted();
      const bytes = await read();
      if (!bytes) {
        throw new Error(`技能源文件读取失败：${rel}`);
      }
      loaded.push({ rel, bytes, digest: await sha256Hex(bytes) });
    }

    // Phase 2: verify actual sandbox digests for cache-hit candidates so same-length sandbox mutations are never skipped.
    const skipCandidates = loaded
      .filter((item) => haveSize.get(item.rel) === item.bytes.byteLength && prevDigests.get(item.rel) === item.digest)
      .map((item) => item.rel);
    const actualDigests = skipCandidates.length ? await readSandboxDigests(box, dir, skipCandidates) : new Map<string, string>();

    let written = 0;
    let skipped = 0;

    for (const { rel, bytes, digest } of loaded) {
      signal.throwIfAborted();
      if (actualDigests.get(rel) === digest) {
        nextDigests.set(rel, digest);
        skipped += 1;
        continue;
      }
      await box.writeFile(`${dir}/${rel}`, bytes);
      nextDigests.set(rel, digest);
      written += 1;
    }

    // Only prune files previously staged by SkillSandboxSync (prevDigests), never deleting caches/outputs created by skill scripts.
    const stale = listingTruncated
      ? []
      : [...haveSize.keys()].filter((rel) => prevDigests.has(rel) && !desiredPaths.has(rel) && isSafeRelativePath(rel));
    let removed = 0;
    let cleanupFailed = false;
    if (stale.length) {
      signal.throwIfAborted();
      const script = [
        "import json, os",
        `base = os.path.realpath(${JSON.stringify(dir)})`,
        `rels = json.loads(${JSON.stringify(JSON.stringify(stale))})`,
        "removed = 0",
        "for rel in rels:",
        "    p = os.path.realpath(os.path.join(base, rel))",
        "    if p.startswith(base + os.sep) and os.path.isfile(p):",
        "        os.remove(p)",
        "        removed += 1",
        "print(removed)",
      ].join("\n");
      try {
        const res = await box.runPython(crypto.randomUUID(), script, 10);
        if (res.exitCode === 0) {
          const parsed = Number.parseInt(res.stdout.trim(), 10);
          removed = Number.isFinite(parsed) && parsed >= 0 ? parsed : stale.length;
        } else {
          cleanupFailed = true;
        }
      } catch {
        cleanupFailed = true;
      }
    }

    // Refresh insertion order for true LRU eviction.
    this.digests.delete(cacheKey);
    this.digests.set(cacheKey, nextDigests);
    if (this.digests.size > 200) {
      const oldest = this.digests.keys().next().value;
      if (oldest) this.digests.delete(oldest);
    }
    return {
      written,
      skipped,
      removed,
      ...(cleanupFailed ? { cleanupFailed: true } : {}),
      ...(listingTruncated ? { listingTruncated: true } : {}),
    };
  }
}

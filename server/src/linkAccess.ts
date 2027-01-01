import { timingSafeEqual } from "node:crypto";
import { b64url, randomToken, sha256 } from "./oidc";
import { detectImageMime, MAX_OG_COVER_BYTES } from "./ogCard";
import type { ShareFile } from "./shareContent";
import type { Env } from "./types";

export type Proof = { password?: string; ticket?: string; file?: string; version?: number; visitor?: string };
export type Candidate = { key: string; name: string; id: string };
export type OgCoverRecord = {
  kind: "auto" | "file" | "url";
  mime: string;
  sourceId: string | null;
  externalUrl: string | null;
  cardTitle: string | null;
  cardExcerpt: string | null;
  updated: number;
};

async function derive(password: string, salt: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" },
    key,
    256,
  );
  return salt + "." + b64url(bits);
}

export const passwordHash = (password: string) => derive(password, randomToken(16));
export const validPassword = (p: unknown): p is string =>
  typeof p === "string" && p.length >= 8 && p.length <= 128;
export const validExpiry = (n: unknown) =>
  n === 0 || (typeof n === "number" && Number.isSafeInteger(n) && n > Date.now() && n < 8640000000000000);

export class LinkAccess {
  constructor(
    private sql: SqlStorage,
    private bucket: Env["FILES"],
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS link_files (
      link TEXT, id TEXT, name TEXT, size INTEGER, PRIMARY KEY(link,id));
      CREATE TABLE IF NOT EXISTS link_parts (
      link TEXT, id TEXT, part INTEGER, bytes BLOB NOT NULL, PRIMARY KEY(link,id,part));
      CREATE TABLE IF NOT EXISTS link_tickets (
      link TEXT, digest TEXT, until INTEGER, PRIMARY KEY(link,digest));
      CREATE TABLE IF NOT EXISTS link_visitors (
      link TEXT NOT NULL, visitor TEXT NOT NULL, firstVisit INTEGER NOT NULL, PRIMARY KEY(link,visitor));
      CREATE TABLE IF NOT EXISTS link_og (
      link TEXT PRIMARY KEY, kind TEXT NOT NULL, mime TEXT NOT NULL, sourceId TEXT, externalUrl TEXT,
      cardTitle TEXT, cardExcerpt TEXT, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS link_og_parts (
      link TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(link,part));
      CREATE TRIGGER IF NOT EXISTS link_cleanup AFTER DELETE ON share_links BEGIN
        DELETE FROM link_tickets WHERE link=OLD.id;
        DELETE FROM link_files WHERE link=OLD.id;
        DELETE FROM link_parts WHERE link=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS link_social_cleanup AFTER DELETE ON share_links BEGIN
        DELETE FROM link_visitors WHERE link=OLD.id;
        DELETE FROM link_og WHERE link=OLD.id;
        DELETE FROM link_og_parts WHERE link=OLD.id;
      END;`);
  }

  async verify(id: string, hash: string, proof: Proof): Promise<string | number> {
    const now = Date.now();
    if (typeof proof.ticket === "string" && proof.ticket.length === 43) {
      const digest = await sha256(proof.ticket);
      if (
        this.sql
          .exec("SELECT 1 FROM link_tickets WHERE link=? AND digest=? AND until>?", id, digest, now)
          .toArray().length
      )
        return proof.ticket;
    }
    if (!proof.password) return 423;
    if (!validPassword(proof.password)) return 403;
    // 在异步校验之前预占一次尝试，防止并发绕过。每个链接一分钟最多五次。
    if (
      !this.sql.exec(
        `UPDATE share_links SET failures=CASE WHEN retryAfter<=? THEN 1 ELSE failures+1 END,
      retryAfter=CASE WHEN retryAfter<=? THEN ? ELSE retryAfter END WHERE id=? AND secret=? AND (retryAfter<=? OR failures<5)`,
        now,
        now,
        now + 60_000,
        id,
        hash,
        now,
      ).rowsWritten
    )
      return 429;
    const actual = await derive(proof.password, hash.split(".")[0]);
    const enc = new TextEncoder();
    if (!timingSafeEqual(enc.encode(actual), enc.encode(hash))) return 403;
    const ticket = randomToken();
    const digest = await sha256(ticket);
    if (!this.sql.exec("UPDATE share_links SET failures=0 WHERE id=? AND secret=?", id, hash).rowsWritten)
      return 423;
    this.sql.exec("DELETE FROM link_tickets WHERE link=? AND until<=?", id, now);
    this.sql.exec("INSERT INTO link_tickets VALUES (?,?,?)", id, digest, now + 900000);
    return ticket;
  }

  // 快照保留独立的字节副本，按 512 KiB 分块以适应 SQLite 行大小限制。
  async load(candidates: Candidate[], ids: unknown) {
    if (ids === undefined) ids = [];
    if (!Array.isArray(ids) || ids.length > 12) return null;
    const files = [];
    let total = 0;
    for (const id of new Set(ids)) {
      const f = candidates.find((x) => x.id === id);
      if (!f) return null;
      const obj = await this.bucket.get(f.key);
      if (!obj || (total += obj.size) > 12 * 1024 * 1024) return null;
      files.push({ ...f, bytes: await obj.arrayBuffer() });
    }
    return files;
  }

  async loadCoverBlob(key: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
    const obj = await this.bucket.get(key);
    if (!obj || obj.size <= 0 || obj.size > MAX_OG_COVER_BYTES) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const mime = detectImageMime(bytes);
    return mime ? { bytes, mime } : null;
  }

  replace(link: string, files: (Candidate & { bytes: ArrayBuffer })[]) {
    this.sql.exec("DELETE FROM link_files WHERE link=?", link);
    this.sql.exec("DELETE FROM link_parts WHERE link=?", link);
    for (const f of files) {
      this.sql.exec("INSERT INTO link_files VALUES (?,?,?,?)", link, f.id, f.name, f.bytes.byteLength);
      const chunk = 512 * 1024;
      for (let i = 0; i < f.bytes.byteLength; i += chunk) {
        this.sql.exec("INSERT INTO link_parts VALUES (?,?,?,?)", link, f.id, i, f.bytes.slice(i, i + chunk));
      }
    }
  }

  replaceOg(link: string, record: OgCoverRecord | null, bytes?: Uint8Array | null) {
    this.sql.exec("DELETE FROM link_og WHERE link=?", link);
    this.sql.exec("DELETE FROM link_og_parts WHERE link=?", link);
    if (!record) return;
    this.sql.exec(
      "INSERT INTO link_og (link, kind, mime, sourceId, externalUrl, cardTitle, cardExcerpt, updated) VALUES (?,?,?,?,?,?,?,?)",
      link,
      record.kind,
      record.mime,
      record.sourceId,
      record.externalUrl,
      record.cardTitle,
      record.cardExcerpt,
      record.updated,
    );
    if (bytes && bytes.byteLength > 0) {
      const chunk = 512 * 1024;
      for (let i = 0; i < bytes.byteLength; i += chunk) {
        this.sql.exec("INSERT INTO link_og_parts (link, part, bytes) VALUES (?,?,?)", link, i, bytes.slice(i, i + chunk));
      }
    }
  }

  getOg(link: string): OgCoverRecord | null {
    return this.sql
      .exec<OgCoverRecord>(
        "SELECT kind, mime, sourceId, externalUrl, cardTitle, cardExcerpt, updated FROM link_og WHERE link=?",
        link,
      )
      .toArray()[0] ?? null;
  }

  readOgBytes(link: string): Uint8Array | null {
    const parts = this.sql
      .exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM link_og_parts WHERE link=? ORDER BY part", link)
      .toArray();
    if (!parts.length) return null;
    const total = parts.reduce((sum, p) => sum + p.bytes.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      const chunk = new Uint8Array(p.bytes);
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  recordVisitor(link: string, visitorHash: string, now: number): boolean {
    return this.sql.exec(
      "INSERT OR IGNORE INTO link_visitors (link, visitor, firstVisit) VALUES (?,?,?)",
      link,
      visitorHash,
      now,
    ).rowsWritten > 0;
  }

  list(link: string): ShareFile[] {
    return this.sql
      .exec<{ id: string; name: string; size: number }>("SELECT id,name,size FROM link_files WHERE link=?", link)
      .toArray();
  }

  download(link: string, file: ShareFile) {
    const parts = this.sql
      .exec<{
        bytes: ArrayBuffer;
      }>("SELECT bytes FROM link_parts WHERE link=? AND id=? ORDER BY part", link, file.id)
      .toArray();
    return new Response(new Blob(parts.map((x) => x.bytes)), {
      headers: {
        "content-type": "application/octet-stream",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
      },
    });
  }
}

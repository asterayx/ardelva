import { base64ToBytes, bytesToBase64 } from "../secure";
import { check, SpaceError } from "./spaceError";

// Never accept a bucket key supplied by a client. Both old and new clients read
// the same base64 response through the authenticated Org endpoint.
export class FileUpload {
  constructor(readonly data: string) {}
}
export class ObjectFile {
  constructor(
    readonly id: string,
    readonly size: number,
  ) {}
}

export function fileSource(db: SqlStorage, id: string) {
  const rows = db
    .exec<{ part: number; data: string }>("SELECT part,data FROM space_files WHERE item=? ORDER BY part", id)
    .toArray();
  check(rows.length, "文件不存在", 404);
  if (rows[0].part === -1) return new ObjectFile(id, Number(rows[0].data));
  // Older deployments stored base64 in chunks, indexed by character offset.
  return { bytes: rows.map((row) => row.data).join("") };
}

const lifetime = 86400_000;
export class SpaceFiles {
  constructor(
    private db: SqlStorage,
    private bucket: R2Bucket,
    private org: () => string,
  ) {
    db.exec("CREATE TABLE IF NOT EXISTS pending_space_files(id TEXT PRIMARY KEY, created INTEGER)");
  }
  private key(id: string) {
    return "teams/" + this.org() + "/" + id;
  }

  async upload(file: FileUpload, commit: (object: ObjectFile) => unknown) {
    const bytes = base64ToBytes(file.data);
    const id = crypto.randomUUID();
    const created = Date.now();
    this.db.exec("INSERT INTO pending_space_files(id,created) VALUES (?,?)", id, created);
    try {
      // An alarm can find the object even if this instance is evicted during I/O.
      const stored = await this.bucket.put(this.key(id), bytes);
      check(stored && stored.size === bytes.length, "文件保存失败", 503);
      check(Date.now() < created + lifetime, "上传已过期", 409);
      // The caller rechecks membership and edit access and removes the pending
      // marker in the same synchronous transaction that publishes the item.
      return commit(new ObjectFile(id, bytes.length));
    } catch (e) {
      try {
        await this.discard(id);
      } catch {
        /* daily maintenance retries */
      }
      if (e instanceof SpaceError) throw e;
      throw new SpaceError("文件保存失败", 503);
    }
  }

  // Only call inside the publishing transaction with a server-issued staging record.
  pending(id: string, size: number) {
    check(
      this.db.exec("SELECT 1 FROM pending_space_files WHERE id=? AND created>?", id, Date.now() - lifetime)
        .toArray().length,
      "附件已过期，请重新上传",
      409,
    );
    return new ObjectFile(id, size);
  }

  async read(file: ObjectFile, recheck: () => unknown) {
    let bytes: ArrayBuffer;
    try {
      const obj = await this.bucket.get(this.key(file.id));
      check(obj && obj.size === file.size, "文件不存在", 404);
      bytes = await obj.arrayBuffer();
    } catch (e) {
      if (e instanceof SpaceError) throw e;
      throw new SpaceError("文件读取失败", 503);
    }
    // A member may have been removed or a file trashed while awaiting storage.
    const source = recheck();
    check(source instanceof ObjectFile && source.id === file.id, "文件不存在", 404);
    return { bytes: bytesToBase64(new Uint8Array(bytes)) };
  }

  private async discard(id: string) {
    if (!this.db.exec("SELECT 1 FROM pending_space_files WHERE id=?", id).toArray().length) return;
    await this.bucket.delete(this.key(id));
    this.db.exec("DELETE FROM pending_space_files WHERE id=?", id);
  }

  async cleanup() {
    const stale = this.db
      .exec<{
        id: string;
      }>("SELECT id FROM pending_space_files WHERE created<=? ORDER BY created LIMIT 64", Date.now() - lifetime)
      .toArray();
    for (const { id } of stale) {
      try {
        await this.discard(id);
      } catch {
        /* leave the marker until storage is available */
      }
    }
  }
}

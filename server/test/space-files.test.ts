import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { SpaceError } from "../src/org/spaceError";
import { SpaceFiles, fileSource, ObjectFile, FileUpload } from "../src/org/spaceFiles";

function setup() {
  const db = fakeSql();
  db.exec("CREATE TABLE space_files(item TEXT, part INTEGER, data TEXT, PRIMARY KEY(item,part))");
  const objects = new Map<string, Uint8Array>();
  let offline = false;
  const bucket = {
    async put(key: string, data: Uint8Array) {
      objects.set(key, data);
      if (offline) throw new Error("internal storage detail");
      return { size: data.length };
    },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes && { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
    },
    async delete(key: string) {
      if (offline) throw new Error("temporarily unavailable");
      objects.delete(key);
    },
  } as unknown as R2Bucket;
  const store = new SpaceFiles(db, bucket, () => "org-a");
  const count = () => db.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pending_space_files").one().n;
  const save = (o: ObjectFile) => {
    db.exec("INSERT INTO space_files VALUES(?,-1,?)", o.id, String(o.size));
    db.exec("DELETE FROM pending_space_files WHERE id=?", o.id);
    return o;
  };
  return {
    db,
    objects,
    bucket,
    store,
    save,
    count,
    disconnect: (on: boolean) => {
      offline = on;
    },
  };
}
const upload = new FileUpload(btoa("file\x00\xff"));

test("space files: previous SQLite chunks and new object bytes are both readable", async () => {
  const { db, save, store, objects, count, bucket } = setup();
  db.exec("INSERT INTO space_files VALUES ('old',500000,'eA=='),('old',0,'YWJj')");
  assert.deepEqual(fileSource(db, "old"), { bytes: "YWJjeA==" });
  const file = (await store.upload(upload, save)) as ObjectFile;
  assert.equal(count(), 0);
  assert.deepEqual([...objects.keys()], ["teams/org-a/" + file.id]);
  const read = () => fileSource(db, file.id);
  assert.deepEqual(await store.read(file, read), { bytes: upload.data });
  const other = new SpaceFiles(db, bucket, () => "org-b");
  await assert.rejects(other.read(file, read), { status: 404 });
  await store.cleanup();
  assert.equal(objects.size, 1);
});

test("space files: permission changes during file I/O revoke uploads and reads", async () => {
  const { save, store, count, objects } = setup();
  const denied = () => {
    throw new SpaceError("已移出", 404);
  };
  await assert.rejects(store.upload(upload, denied), { status: 404 });
  assert.equal(objects.size, 0);
  assert.equal(count(), 0);
  const file = (await store.upload(upload, save)) as ObjectFile;
  await assert.rejects(store.read(file, denied), { status: 404 });
});

test("space files: failed cleanup is retried, in-flight and published objects survive", async () => {
  const { db, save, store, count, objects, disconnect } = setup();
  const keep = (await store.upload(upload, save)) as ObjectFile;
  disconnect(true);
  await assert.rejects(store.upload(upload, save), { status: 503, message: "文件保存失败" });
  assert.equal(count(), 1);
  db.exec("UPDATE pending_space_files SET created=0");
  await store.cleanup();
  assert.equal(count(), 1);
  disconnect(false);
  db.exec("INSERT INTO pending_space_files VALUES('live',?)", Date.now());
  await store.cleanup();
  assert.equal(count(), 1);
  assert.deepEqual([...objects.keys()], ["teams/org-a/" + keep.id]);
});

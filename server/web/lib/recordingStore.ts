// 待补传的音频只保存在当前站点。主键按账号分区，恢复时只读键，轮到上传才取出音频。
export type RecordingKey = [owner: string, start: number, session: string, seq: number, track: "me" | "others" | "room"];
export type Segment = { meetingId: string; at: number; duration: number; blob: Blob };

const STORE = "segments";
let opening: Promise<IDBDatabase> | undefined;
function database() {
  return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("ardelva.meetingUploads", 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      db.onclose = () => { opening = undefined; };
      resolve(db);
    };
  }).catch(error => { opening = undefined; throw error; });
}

// 等事务提交，不能把单个 put 请求成功视为落盘成功（例如最终提交时配额不足）。
async function run<T>(mode: IDBTransactionMode, request: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = request(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}

export const recordings = {
  keys: (owner: string) => run("readonly", s => s.getAllKeys(IDBKeyRange.bound([owner], [owner, []]))) as Promise<RecordingKey[]>,
  save: (key: RecordingKey, segment: Segment) => run("readwrite", s => s.put(segment, key)),
  read: (key: RecordingKey): Promise<Segment | undefined> => run("readonly", s => s.get(key)),
  remove: (key: RecordingKey) => run("readwrite", s => s.delete(key)),
};

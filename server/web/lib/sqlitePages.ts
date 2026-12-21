// Keep the SQL.js adapter, but commit only changed pages. A single IndexedDB
// transaction covers manifest, changed pages, deleted tail and attachments.
export const pageSize = 16384;
export function changedPages(previous: Uint8Array | undefined, next: Uint8Array) {
  const pages = new Map<number, Uint8Array | null>();
  for (let offset = 0; offset < Math.max(previous?.length ?? 0, next.length); offset += pageSize) {
    const part = next.subarray(offset, offset + pageSize);
    const old = previous?.subarray(offset, offset + pageSize);
    if (!old || part.length !== old.length || part.some((x, i) => x !== old[i]))
      pages.set(offset / pageSize, part.length ? part.slice() : null);
  }
  return pages;
}
export function joinPages(parts: unknown[], length: number) {
  const data = new Uint8Array(length);
  parts.forEach((part, i) => {
    const offset = i * pageSize;
    if (!(part instanceof Uint8Array) || part.length !== Math.min(pageSize, length - offset))
      throw Error("本地数据库不完整");
    data.set(part, offset);
  });
  return data;
}

// Enforce the same bound on streamed requests and responses that omit Content-Length.
export async function limitedBody(
  msg: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  max: number,
): Promise<ArrayBuffer | null> {
  if (Number(msg.headers.get("content-length")) > max) return null;
  const reader = msg.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body.buffer;
}

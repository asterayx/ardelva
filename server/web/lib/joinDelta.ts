/// 流式输出接到已有的文字后面：at 是这段之前服务器已经输出的长度。重复收到的部分跳过；
/// 中间漏了一段（中途才连上）就先不接，等这一步结束时的完整消息
export function joinDelta(cur: string, piece: string | undefined, at: number | undefined): string {
  if (!piece) return cur;
  if (at === undefined || at === cur.length) return cur + piece;
  if (at > cur.length) return cur;
  return at + piece.length > cur.length ? cur + piece.slice(cur.length - at) : cur;
}

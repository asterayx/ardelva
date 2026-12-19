// 每个识别段（中继）或每句（客户端）各自维护。text 是快照，stable_chars 按 Unicode 码点计。
export class SpeechPartial {
  revision = -1;
  stable = "";
  count?: number;

  accept({ text, revision, stable_chars, final }: {
    text: string; revision?: number; stable_chars?: number; final?: boolean;
  }): boolean {
    if (typeof text !== "string") return false;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision <= this.revision) return false;
      this.revision = revision;
    }
    if (final) {
      this.stable = text;
      this.count = Array.from(text).length;
      return true;
    }
    // 不把冲突快照的尾巴拼到旧前缀上。边界倒退时仍可用新版全文修正未稳定的部分。
    if (!text.startsWith(this.stable)) return false;
    if (stable_chars !== undefined && Number.isSafeInteger(stable_chars) && stable_chars > (this.count ?? -1)) {
      const chars = Array.from(text);
      if (stable_chars <= chars.length) {
        this.stable = chars.slice(0, stable_chars).join("");
        this.count = stable_chars;
      }
    }
    return true;
  }
}

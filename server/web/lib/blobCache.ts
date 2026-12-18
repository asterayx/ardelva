// 需要令牌下载的图片的缓存：最多留 limit 张，长时间浏览不会一直占着内存。
// 还显示在页面上的（有组件在用）不放掉：放掉以后那张图的地址就失效了，点开大图会是空的。
export class BlobCache {
  private entries = new Map<string, Promise<string>>();   // 按最近用过的顺序，最早的在前
  private users = new Map<string, number>();

  constructor(private limit: number, private revoke: (url: string) => void = (u) => URL.revokeObjectURL(u)) {}

  /// 一个组件开始用这张图。load 只在缓存里没有时调用
  acquire(key: string, load: () => Promise<string>): Promise<string> {
    this.users.set(key, (this.users.get(key) ?? 0) + 1);
    let hit = this.entries.get(key);
    if (hit) this.entries.delete(key);   // 刚用过的挪到最后
    else {
      hit = load();
      // 没下载成功的不留，下次再试
      hit.catch(() => { if (this.entries.get(key) === hit) this.entries.delete(key); });
    }
    this.entries.set(key, hit);
    this.trim();
    return hit;
  }

  /// 那个组件不用了（卸载、换了别的图）
  release(key: string) {
    const n = (this.users.get(key) ?? 0) - 1;
    if (n > 0) this.users.set(key, n); else this.users.delete(key);
    this.trim();
  }

  get size() { return this.entries.size; }

  /// 超出上限时从最早的开始放，跳过还在用的（都在用就先超着，等它们不用了再放）
  private trim() {
    if (this.entries.size <= this.limit) return;
    for (const [key, pending] of this.entries) {
      if (this.entries.size <= this.limit) break;
      if (this.users.has(key)) continue;
      this.entries.delete(key);
      void pending.then((u) => this.revoke(u), () => {});
    }
  }
}

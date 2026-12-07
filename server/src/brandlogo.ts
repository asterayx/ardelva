// 品牌 Logo 文件：放在用户自己的 R2 空间 u/<用户>/brand/<内容的 SHA-256>，设置里只记 LogoRef（见 notes/brand.ts）。
// 按内容寻址：上传只是存文件、返回 LogoRef，表单保存时才写进设置（「从品牌规范页导入」也是先填表单、用户确认后再保存）；
// 文件名就是哈希，客户端（iOS 离线导出）按哈希缓存，变了才重新下载。设置里不再引用、放了一天以上的文件在下次上传时清掉。
// R2 绑定在私有化部署里由 wrangler 在本机模拟，同一套代码。
//
// 接口（/api/brand/…）：
// - POST logo?name=<原文件名>        请求体是文件内容 → { logo: LogoRef }
// - POST logo?note=<笔记附件 id>      把知识库里的图片附件复制过来（导入品牌规范页时用）→ { logo: LogoRef }
// - GET  logo/<哈希> | logo/light | logo/dark   文件内容（light / dark 是设置里当前的那个）
import { checkLogo, LOGO_TYPES, type BrandConfig, type LogoRef } from "./notes/brand";
import { baseName, sha256Hex } from "./notes/paths";

/// 不再引用的 Logo 文件放多久以后删（刚上传、还没保存进设置的不删）
const ORPHAN_MS = 24 * 3600_000;

export class BrandLogoError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface BrandLogoDeps {
  bucket: R2Bucket;
  /// 本用户 Logo 文件的前缀，例如 u/<uid>/brand/
  prefix: () => string;
  /// 当前设置里的品牌
  brand: () => BrandConfig | null;
  /// 读知识库里的附件（导入用）：内容、文件名；不是附件时为 null
  noteFile?: (id: string) => Promise<{ data: Uint8Array; name: string } | null>;
}

export class BrandLogos {
  constructor(private d: BrandLogoDeps) {}

  private key(hash: string) { return this.d.prefix() + hash.toLowerCase(); }

  /// 读 Logo 文件（导出 PDF、技能复制进沙盒用）
  async read(ref: LogoRef): Promise<Uint8Array | null> {
    const obj = await this.d.bucket.get(this.key(ref.hash));
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  /// 检查、存下文件，返回引用（同样内容的文件只存一份）
  async save(data: Uint8Array, name: string): Promise<LogoRef> {
    const r = checkLogo(data);
    if ("error" in r) throw new BrandLogoError(r.error);
    const hash = await sha256Hex(data);
    const ext = LOGO_TYPES[r.mime];
    let clean = baseName(name || "").replace(/[\u0000-\u001f\u007f\\/]+/g, " ").trim().slice(0, 120);
    if (!clean) clean = `logo.${ext}`;
    await this.d.bucket.put(this.key(hash), data, { httpMetadata: { contentType: r.mime }, customMetadata: { name: encodeURIComponent(clean) } });
    await this.cleanup(hash).catch((e) => console.error("brand logo cleanup", e));
    return { hash, mime: r.mime, name: clean, size: data.byteLength };
  }

  /// 删掉设置里不再引用、放了一天以上的文件
  private async cleanup(keep: string) {
    const b = this.d.brand();
    const used = new Set([keep, b?.logo.light?.hash, b?.logo.dark?.hash].filter(Boolean).map((h) => this.key(h!)));
    const list = await this.d.bucket.list({ prefix: this.d.prefix(), limit: 200 });
    const old = list.objects.filter((o) => !used.has(o.key) && Date.now() - o.uploaded.getTime() > ORPHAN_MS).map((o) => o.key);
    if (old.length) await this.d.bucket.delete(old);
  }

  async handleHTTP(req: Request, seg: string[], url: URL): Promise<Response> {
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    try {
      if (seg[1] !== "logo") throw new BrandLogoError("接口不存在", 404);
      if (req.method === "POST" && seg.length === 2) {
        const note = url.searchParams.get("note");
        if (note) {
          const f = await this.d.noteFile?.(note);
          if (!f) throw new BrandLogoError("文件不存在", 404);
          return json({ logo: await this.save(f.data, f.name) });
        }
        const data = new Uint8Array(await req.arrayBuffer());
        return json({ logo: await this.save(data, url.searchParams.get("name") ?? "") });
      }
      if (req.method === "GET" && seg.length === 3) {
        const b = this.d.brand();
        const ref = seg[2] === "light" ? b?.logo.light : seg[2] === "dark" ? b?.logo.dark : null;
        const hash = ref?.hash ?? (/^[0-9a-f]{64}$/i.test(seg[2]) ? seg[2].toLowerCase() : null);
        const obj = hash ? await this.d.bucket.get(this.key(hash)) : null;
        if (!obj) throw new BrandLogoError("文件不存在", 404);
        const type = obj.httpMetadata?.contentType ?? "application/octet-stream";
        let name = "logo";
        try { name = decodeURIComponent(obj.customMetadata?.name ?? "logo"); } catch { /* 原样 */ }
        return new Response(obj.body, {
          headers: {
            "content-type": type,
            "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
            // SVG 只当图片用：直接打开地址时也不运行脚本、不加载外部资源
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
            "x-content-type-options": "nosniff",
            // 按哈希取的内容永远不变；light / dark 跟着设置变
            "cache-control": ref ? "private, no-cache" : "private, max-age=31536000, immutable",
            etag: `"${hash}"`,
          },
        });
      }
      throw new BrandLogoError("接口不存在", 404);
    } catch (e) {
      if (e instanceof BrandLogoError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
}

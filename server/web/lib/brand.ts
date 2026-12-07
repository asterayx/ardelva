// 品牌 Logo 文件（服务端见 src/brandlogo.ts）：上传返回 LogoRef，表单保存时才写进设置；按内容哈希取文件
import { api, auth, APIError } from "./api";
import { t } from "./i18n";
import type { LogoRef } from "../../src/notes/brand";

const urls = new Map<string, Promise<string>>();

export const BrandAPI = {
  upload: (file: Blob, name: string) =>
    api<{ logo: LogoRef }>("POST", `/brand/logo?name=${encodeURIComponent(name)}`, file, { headers: { "content-type": file.type || "application/octet-stream" } }).then((r) => r.logo),
  /// 把知识库里的图片附件复制成 Logo（从品牌规范页导入）
  fromNote: (id: string) => api<{ logo: LogoRef }>("POST", `/brand/logo?note=${encodeURIComponent(id)}`).then((r) => r.logo),
  /// Logo 的 blob 地址（同一个哈希只下载一次）
  logoURL(ref: LogoRef): Promise<string> {
    let p = urls.get(ref.hash);
    if (!p) {
      p = (async () => {
        const h = new Headers();
        auth.headers(h);
        const res = await fetch(`/api/brand/logo/${ref.hash}`, { headers: h });
        if (!res.ok) throw new APIError(t("读取失败（{status}）", { status: res.status }), res.status);
        // SVG 要带上类型，<img> 才认
        return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: ref.mime }));
      })();
      urls.set(ref.hash, p);
      p.catch(() => urls.delete(ref.hash));
    }
    return p;
  },
};

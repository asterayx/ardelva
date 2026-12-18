// 品牌 Logo 文件（服务端见 src/brandlogo.ts）：上传返回 LogoRef，表单保存时才写进设置；按内容哈希取文件
import { api, auth, APIError } from "./api";
import { t } from "./i18n";
import type { LogoRef } from "../../src/notes/brand";

import { Orgs } from "./orgs";
import { documentName, type Entry } from "../../src/org/spaceTypes";
import { readFolder } from "./networkFolder";
import type { CompanyBrandPage } from "../../src/org/companySkillTypes";
import { findBrandPage, printBrand } from "../../src/notes/brand";
import { autoUsable, selectBrand, type BrandSettings, type PublishedBrand } from "../../src/notes/brandChoice";

const urls = new Map<string, Promise<string>>();

export const BrandAPI = {
  upload: (file: Blob, name: string, org = "") =>
    api<{ logo: LogoRef }>("POST", `${org ? brandPath(org) : "/brand"}/logo?name=${encodeURIComponent(name)}`, file, { headers: { "content-type": file.type || "application/octet-stream" } }).then((r) => r.logo),
  /// 把知识库里的图片附件复制成 Logo（从品牌规范页导入）
  fromNote: (id: string) => api<{ logo: LogoRef }>("POST", `/brand/logo?note=${encodeURIComponent(id)}`).then((r) => r.logo),
  /// Logo 的 blob 地址（同一个哈希只下载一次）
  logoURL(ref: LogoRef, org = ""): Promise<string> {
    const key = auth.userId + ":" + org + ":" + ref.hash;
    let p = org ? undefined : urls.get(key);
    if (!p) {
      p = (async () => {
        const h = new Headers();
        auth.headers(h);
        const res = await fetch(`/api${org ? brandPath(org) : "/brand"}/logo/${ref.hash}`, { headers: h });
        if (!res.ok) throw new APIError(t("读取失败（{status}）", { status: res.status }), res.status);
        // SVG 要带上类型，<img> 才认
        return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: ref.mime }));
      })();
      if (!org) urls.set(key, p);
      p.catch(() => urls.delete(key));
    }
    return p;
  },
};

export type OrganizationBrand = PublishedBrand & { canEdit:boolean };
export const brandPath = (org:string) => `/o/${encodeURIComponent(org)}/brand`;
export const organizationBrand = (org:string) => api<OrganizationBrand>("GET", brandPath(org));
export async function availableBrands() {
  if (auth.demoReader) return [];
  const {orgs} = await Orgs.mine();
  return Promise.all(orgs.map(async org => ({...org, publication:await organizationBrand(org.id)})));
}

export async function readCompanyGuidelines(org:string) {
  const {pages} = await api<{pages:CompanyBrandPage[]}>("GET","/skills/company-brand?org="+encodeURIComponent(org)).catch((e)=>{
    if (e instanceof APIError && e.status === 404) return {pages:[]};
    throw e;
  });
  let space: string | undefined = pages[0]?.space;
  if (!space) {
    const {spaces} = await api<{spaces:{id:string;category:string}[]}>("GET",`/o/${org}/spaces`);
    space = spaces.find(s=>s.category==="common")?.id;
  }
  if (!space) throw Error(t("未找到全员空间"));
  const base = `/o/${org}/spaces/${space}`;
  const {items} = await readFolder(base,new AbortController().signal);
  const all = items.filter(i=>!i.deleted).map(i=>({id:i.id,path:documentName(i.title,i.kind)}));
  const path = findBrandPage(all.map(i=>i.path));
  const note = all.find(i=>pages[0]?.id ? i.id===pages[0].id : i.path===path);
  const content = note ? (await api<Entry>("GET",base+"/detail/"+note.id)).text : "";
  return {base,all,note,content};
}

export async function printSelection(org:string, override?:string) {
  const {config} = await api<{config:{settings:BrandSettings}}>("GET","/config");
  const options = [{id:"auto",name:t("使用默认品牌")},{id:"none",name:t("不使用品牌")}];
  let published:PublishedBrand|undefined;
  let autoOrg:string|undefined;
  if (org && !auth.demoReader) {
    published = await organizationBrand(org);
    if (published.rev) options.push({id:org,name:t("组织品牌")});
  } else if (!org) {
    if (config.settings.brand) options.push({id:"personal",name:t("个人品牌")});
    const list = await availableBrands().catch(()=>[]);
    const usable = list.filter(i=>i.publication.rev && i.publication.allowPersonal);
    options.push(...usable.map(({id,name})=>({id,name})));
    published = usable.find(i=>i.id===(override ?? config.settings.defaultBrand))?.publication;
    // 「自动」：没开个人品牌时用所在组织发布的品牌（恰好一个组织可用时，和服务器导出一致）
    const auto = usable.filter(i=>autoUsable(i.publication));
    if ((override ?? config.settings.defaultBrand ?? "auto")==="auto" && auto.length===1) { published = auto[0].publication; autoOrg = auto[0].id; }
  }
  const {brand,id} = selectBrand(config.settings,org,published,override,false,autoOrg);
  const logo = brand?.logo.light ? await BrandAPI.logoURL(brand.logo.light,id==="personal"?"":id) : null;
  return {brand:brand ? printBrand(brand,logo):null,options:published?.required && org ? [] : options,id};
}

import { askConfirm } from "../common";
import {findBrandPage} from "../../../src/notes/brand";
import {parseEnterpriseLink} from "../../../src/libraryLinks";
import {api} from "../../lib/api";
// 网页上点了回复里的 [[笔记]] / [[笔记#标题]]：找到那篇打开（带标题的跳过去）；
// 刚由助理新建、本地列表里还没有时先刷新一次笔记列表；还是找不到就提示。
import { navigate } from "wouter/use-browser-location";
import { baseName, resolveLink, useNotes, NotesAPI, type NoteMeta } from "../../lib/notes";
import { floatTip } from "../../lib/pdfExports";
import { Tables, workbookList } from "../../lib/tables";
import { lang, t } from "../../lib/i18n";
import brandStarterZh from "../../../src/skills/builtin/brand/starter/品牌规范.md?raw";
import brandStarterEn from "../../../src/skills/builtin/brand/starter/Brand Guidelines.md?raw";
import { setPendingSub } from "./Templates";

function find(target: string): NoteMeta | undefined {
  const all = Object.values(useNotes.getState().notes).filter((n) => !n.deleted);
  const hit = resolveLink(target, all.filter((n) => n.kind === "md").map((n) => n.path));
  if (hit) return all.find((n) => n.path === hit);
  // 附件：按路径或文件名
  const name = target.split("/").pop()!.toLowerCase();
  return all.find((n) => n.kind === "file" && (n.path === target || baseName(n.path).toLowerCase() === name || n.path.split("/").pop()!.toLowerCase() === name));
}

export async function openNoteLink(full: string, options?:{confirm?:(title:string)=>Promise<boolean>}) {
  try {
  const source=parseEnterpriseLink(full);
  if(source) {
    await api("GET",`/o/${source.org}/spaces/${source.space}/detail/${source.item}`);
    navigate(`/spaces?org=${source.org}&space=${source.space}&item=${source.item}`);
    return;
  }
  if(full.startsWith("org:"))throw new Error(t("企业文档链接无效"));
  const hash = full.indexOf("#");
  const raw = (hash >= 0 ? full.slice(0, hash) : full).trim();
  const target=raw==="个人品牌规范"?"品牌规范":raw;
  const sub = hash >= 0 ? full.slice(hash + 1).trim() : "";
  if (!target) return;
  const lookup=()=>{
    if(["品牌规范","Brand Guidelines"].includes(target)) {
      const path=findBrandPage(Object.values(useNotes.getState().notes).filter(n=>!n.deleted).map(n=>n.path));
      return path?find(path):undefined;
    }
    return find(target);
  };
  let n = lookup();
  if (!n) {
    await useNotes.getState().refresh().catch(() => undefined);
    n = lookup();
  }
  if(!n && ["品牌规范","Brand Guidelines","个人品牌规范"].includes(target)) {
    const title=t("在个人知识库创建品牌规范？");
    if(!(options?.confirm?await options.confirm(title):await askConfirm(title)))return;
    await useNotes.getState().refresh();
    n=lookup();
    if(!n) {
      // 和添加「品牌」技能时建的是同一份标准模板（颜色、字体表格等，「从品牌规范页导入」读的就是这个格式）
      const created=await NotesAPI.save(lang==="zh"?{path:"品牌规范.md",baseRev:0,content:brandStarterZh}:{path:"Brand Guidelines.md",baseRev:0,content:brandStarterEn});
      n=created.note;
    }
  }
  if (!n) {
    // 助理把刚建的表格名写成了 [[表格名]]：没有同名笔记时按名字找表格打开
    const tables = sub ? [] : (await Tables.list().catch(() => null))?.tables ?? [];
    const table = tables.find(x=>x.name===target) ?? workbookList(tables).find(x=>x.name===target);
    if (table) { navigate(`/tables/${encodeURIComponent(table.id)}`); return; }
    floatTip(t("找不到「{name}」", { name: target }), undefined, true);
    return;
  }
  if (sub && n.kind === "md") setPendingSub(n.id, sub);
  navigate(sub && n.kind === "md" ? `/notes/${n.id}#${encodeURIComponent(sub)}` : `/notes/${n.id}`);
  } catch(e) { floatTip(e instanceof Error?e.message:String(e),undefined,true); }
}

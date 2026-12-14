import { RowMenu } from "./Tree";
import { t } from "../../lib/i18n";
import { Copy, Download, FileDown, FolderInput, Hash, History, Link2, Pencil, Pin, PinOff, Smile, Trash2, type LucideIcon } from "lucide-react";
export type DocumentAction = { label: string; icon: LucideIcon; run: () => void; disabled?: boolean; danger?: boolean; busy?: boolean; group?:string };
type Props = {
  pinned?: boolean; pin?: () => void; rename?: () => void; icon?: () => void; move?: () => void;
  share?: () => void; copy?: () => void; history?: () => void; properties?: () => void;
  pdf?: DocumentAction[]; download?: () => void; markdown?: boolean; remove?: () => void;
  extra?: DocumentAction[]; busy?: boolean; deleteLabel?:string;
};
/** Both libraries use this order and presentation; each supplies authorized operations. */
export function DocumentMenu(p: Props) {
  const items: DocumentAction[] = [];
  const add = (label: string, icon: LucideIcon, run?: () => void, danger = false) => {
    if (run) items.push({label:t(label),icon,run,danger,disabled:p.busy,group:danger?"delete":"document"});
  };
  add(p.pinned ? "取消置顶" : "置顶", p.pinned ? PinOff : Pin, p.pin);
  add("重命名", Pencil, p.rename);
  add("图标…", Smile, p.icon);
  add("移动到…", FolderInput, p.move);
  add("链接分享", Link2, p.share);
  add("复制全文", Copy, p.copy);
  add("历史版本", History, p.history);
  add("属性", Hash, p.properties);
  items.push(...(p.pdf ?? []).map(a=>({...a,group:"document",disabled:p.busy||a.disabled})));
  add(p.markdown === false ? "下载" : "下载 .md", Download, p.download);
  items.push(...(p.extra ?? []).map(a=>({...a,group:"extra",disabled:p.busy||a.disabled})));
  add(p.deleteLabel ?? (p.markdown === false ? "删除附件" : "删除"), Trash2, p.remove, true);
  return <RowMenu label={t("更多")} items={items}/>;
}
export const pdfAction = (run: () => void, busy = false): DocumentAction => ({label:t(busy ? "正在生成 PDF…" : "导出 PDF"),icon:FileDown,run,disabled:busy});

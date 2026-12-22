import type { AppRun } from "../../src/apps/types";
import { api, saveBlob } from "./api";

export function downloadResult(file:NonNullable<AppRun["file"]>) {
  saveBlob(new Blob([file.content],{type:file.format==="pdf"?"application/pdf":"text/markdown;charset=utf-8"}),file.name);
}

export async function downloadRun(run:string) {
  const {item}=await api<{item:AppRun|null}>("GET","/light-apps/runs?run="+encodeURIComponent(run));
  if(!item?.file)throw new Error("找不到应用成果");
  downloadResult(item.file);
}

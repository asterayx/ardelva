import { fileLinks, fileResolver } from "../org/fileLinks";

export type CopyFile = {id:string; title:string; owned:boolean};

// Resolve against every visible file before testing ownership. A colliding
// basename must never turn an external reference into a child.
export async function copyLinks(text: string, files: CopyFile[], duplicate: (file: CopyFile)=>Promise<string>) {
  const resolve = fileResolver(files);
  const replacements = new Map<string,string>();
  const parts: string[] = [];
  let cursor = 0;
  for (const link of fileLinks(text)) {
    const file = resolve(link.target);
    if (!file?.owned) continue;
    if (!replacements.has(file.id)) replacements.set(file.id,await duplicate(file));
    const name = replacements.get(file.id)!;
    const raw = text.slice(link.from,link.to);
    const updated = /^!?\[\[/.test(raw)
      ? raw.replace(/^(\!?\[\[\s*)[^|#\]]+/,(_,start)=>start+name)
      : raw.replace(/(\]\()[^#)]+/,(_,start)=>start+name.split("/").map(s=>encodeURIComponent(s).replaceAll("(","%28").replaceAll(")","%29")).join("/"));
    parts.push(text.slice(cursor,link.from),updated);
    cursor = link.to;
  }
  return parts.join("") + text.slice(cursor);
}

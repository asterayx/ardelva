// Match the editor's [[file]] and ![[image]] uploads. Keep offsets so removing
// a reference never rewrites surrounding Markdown or code samples.
export function fileLinks(text: string) {
  const links: { target: string; from: number; to: number }[] = [];
  const tokens = /^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$|`[^`\n]*`|!?\[\[([^\[\]\n]+)\]\]|!?\[[^\[\]\n]*\]\(([^\s)]+)\)/gm;
  for (const match of text.matchAll(tokens)) {
    let target = match[2]?.split(/[|#]/, 1)[0].trim();
    if (match[3]) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(match[3])) continue;
      try { target = decodeURIComponent(match[3].split("#",1)[0]); } catch { continue; }
    }
    target = target?.replace(/^\.\//, "");
    if (target) links.push({ target, from: match.index, to: match.index + match[0].length });
  }
  return links;
}

export function fileResolver<T extends {title: string}>(files: T[]) {
  const paths = new Map<string,T | null>(), names = new Map<string,T | null>();
  for (const file of files) {
    const path = file.title.toLowerCase(), name = path.split("/").at(-1)!;
    paths.set(path, paths.has(path) ? null : file);
    names.set(name, names.has(name) ? null : file);
  }
  return (target: string) => {
    const key = target.toLowerCase();
    return paths.has(key) || key.includes("/") ? paths.get(key) : names.get(key);
  };
}

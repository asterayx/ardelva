const natural = new Intl.Collator("zh-CN", { numeric: true });

// Break numeric ties (e.g. 2 and 02) independently of the server's modification order.
export function compareNames(a: string, b: string) {
  return natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function isReadme(name: string) {
  return /^readme\.md$/i.test(name);
}

export function compareTreeNodes(a: {name:string; dir:boolean}, b: {name:string; dir:boolean}) {
  const rank = (node: typeof a) => node.dir ? 1 : isReadme(node.name) ? 0 : 2;
  return rank(a) - rank(b) || compareNames(a.name,b.name);
}

/// 补上中间缺的月份、季度、年（2026-01、2026-03 → 2026-01、2026-02、2026-03）
export function fillBuckets(labels: string[], bucket: string): string[] {
  const sorted = [...labels].sort();
  const parse = (s: string): number | null => {
    let m = /^(\d{4})-(\d{2})$/.exec(s);
    if (bucket === "month" && m) return +m[1] * 12 + (+m[2] - 1);
    m = /^(\d{4})-Q([1-4])$/.exec(s);
    if (bucket === "quarter" && m) return +m[1] * 4 + (+m[2] - 1);
    m = /^(\d{4})$/.exec(s);
    if (bucket === "year" && m) return +m[1];
    return null;
  };
  const a = parse(sorted[0]), b = parse(sorted[sorted.length - 1]);
  if (a === null || b === null || b - a > 600 || sorted.some((s) => parse(s) === null)) return sorted;
  const out: string[] = [];
  for (let i = a; i <= b; i++) {
    if (bucket === "month") out.push(`${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`);
    else if (bucket === "quarter") out.push(`${Math.floor(i / 4)}-Q${(i % 4) + 1}`);
    else out.push(String(i));
  }
  return out;
}


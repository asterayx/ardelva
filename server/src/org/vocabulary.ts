export interface Vocabulary {
  rev: number;
  terms: string[];
  fixes: { wrong: string; right: string }[];
}

// A short hint guides recognition. Only explicit corrections change a transcript.
export function vocabulary(input: unknown, rev: number): Vocabulary | null {
  const valid = (s: unknown): s is string =>
    typeof s === "string" && !!s.trim() && s.length <= 80 && !/[\x00-\x1f\x7f]/.test(s);
  const v = input as Partial<Vocabulary> | null;
  if (!Array.isArray(v?.terms) || !Array.isArray(v.fixes) || v.terms.length > 100 || v.fixes.length > 100)
    return null;
  if (!v.terms.every(valid)) return null;
  const terms = [...new Set(v.terms.map((t) => t.trim()))];
  const wrongs = new Set<string>();
  const fixes: Vocabulary["fixes"] = [];
  for (const pair of v.fixes) {
    if (!valid(pair?.wrong) || !valid(pair?.right)) return null;
    const wrong = pair.wrong.trim(),
      right = pair.right.trim();
    if (wrongs.has(wrong) || wrong === right) return null;
    wrongs.add(wrong);
    fixes.push({ wrong, right });
  }
  // Never apply a second rule to the output of the first one.
  if (fixes.some((f) => fixes.some((g) => g !== f && f.right.includes(g.wrong)))) return null;
  return { rev, terms, fixes };
}

// Resolve at request time, never in a shared cache or a persisted overlay.
export function dictationVocabulary(
  org: Vocabulary,
  personalHints: readonly string[],
  personalFixes: readonly Vocabulary["fixes"][number][],
) {
  const fold = (s: string) => s.trim().normalize("NFKC").toLowerCase();
  const protectedTerms = [...org.terms, ...org.fixes.flatMap((f) => [f.wrong, f.right])].map(fold);
  const overlaps = (value: string) => {
    const key = fold(value);
    return protectedTerms.some((w) => w.includes(key) || key.includes(w));
  };
  // Replace rules run longest-first. A longer private rule must not capture an
  // organization spelling, nor rewrite the result of an organization correction.
  const blocked = new Set(org.fixes.map((f) => fold(f.wrong)));
  const fixes = [...org.fixes];
  for (const f of personalFixes) {
    if (overlaps(f.wrong) || org.fixes.some((g) => fold(f.right).includes(fold(g.wrong))))
      blocked.add(fold(f.right));
    else fixes.push(f);
  }
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const word of [
    ...org.fixes.map((f) => f.right),
    ...org.terms,
    ...personalHints.filter((s) => !blocked.has(fold(s))),
  ]) {
    const key = fold(word);
    if (key && !seen.has(key)) {
      hints.push(word);
      seen.add(key);
    }
  }
  return { hints, fixes };
}

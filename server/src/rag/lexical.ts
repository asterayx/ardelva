import { KeywordScorer } from "../memory/retrieval";

// Keep the original case and token boundaries. A code may occur directly
// next to Chinese text. Do not match e.g. AX-62 inside AX-624.
export function identifiers(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/g) ?? [];
  return [...new Set(matches.filter(s =>
    s.length <= 128 && /\d/.test(s) && (/[a-z]/i.test(s) || /^\d{5,}$/.test(s))))];
}

export function exactHits(ids: readonly string[], text: string): number {
  if (!ids.length) return 0;
  const present = new Set(identifiers(text));
  return ids.reduce((n, id) => n + Number(present.has(id)), 0);
}

// Separate exact identifiers from the normalized lexical domain.
export function terms(text: string): string[] {
  return [...new Set([
    ...identifiers(text).map(id => "=" + id),
    ...KeywordScorer.tokens(text).filter(t => t.length <= 128),
  ])];
}

// Ranks are one-based. A missing candidate contributes no score.
export function rrf(...ranks: (number | undefined)[]): number {
  let sum = 0;
  for (const rank of ranks) if (rank !== undefined && rank > 0) sum += 1 / (60 + rank);
  return sum;
}

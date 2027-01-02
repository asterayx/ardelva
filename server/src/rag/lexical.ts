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

// RRF can give all slots to weak two-channel matches. Keep a small semantic
// quota for the reranker without increasing the number of documents sent.
export function rerankPool<T extends { vector: number }>(
  ordered: T[], size: number, exact: ReadonlyMap<T, number>, quota = Math.floor(size / 4),
): T[] {
  const pool = ordered.slice(0, size);
  if (ordered.length <= size) return pool;
  const semantic = new Set(ordered.filter(h => h.vector > 0.2)
    .sort((a,b) => b.vector - a.vector).slice(0, Math.max(0, Math.min(size, quota))));
  const selected = new Set(pool);
  let slot = pool.length - 1;
  for (const h of semantic) {
    if (selected.has(h)) continue;
    while (slot >= 0 && (exact.get(pool[slot]) || semantic.has(pool[slot]))) slot--;
    if (slot < 0) break;
    pool[slot--] = h;
  }
  return pool;
}

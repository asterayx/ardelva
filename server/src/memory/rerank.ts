import type { SearchHit } from "./model";

// A confident reranker can cluster many near-identical passages at the
// same score. Protect the leading results, then keep at most two distinct
// sources supported by lexical and hybrid ranks plus one independent
// semantic winner. Retain raw relevance for downstream recall thresholds.
// Never add a new source.
export function orderPersonalHits(pool: SearchHit[], byCode: (a: SearchHit, b: SearchHit) => number,
    allowConsensus: boolean) {
  const ranked = pool.slice().sort((a, b) => byCode(a, b) || (b.rerank ?? 0) - (a.rerank ?? 0));
  if (!allowConsensus || ranked.length <= 4) return ranked;
  const peak = ranked[0].rerank ?? 0;
  if (peak < 0.9 || peak > 1) return ranked;
  const key = (h: SearchHit) => h.chunk ? h.chunk.source + ":" + h.chunk.sourceID : h.id;
  const head = ranked.slice(0, 3);
  const seen = new Set(head.map(key));
  // Do not promote a term shared by a large tied group. pool is in hybrid
  // order except for the reserved semantic tail, which remains eligible to
  // win any of the ordinary reranked positions.
  const consensus = new Set<SearchHit>();
  for (const h of pool.slice(0, 2)) {
    if (seen.has(key(h)) || h.keyword <= 0 || h.vector <= 0.2 ||
        (h.rerank ?? 0) < Math.max(0.9, peak - 0.05)) continue;
    if (pool.filter(other => other.keyword >= h.keyword).length > 2) continue;
    seen.add(key(h));
    consensus.add(h);
  }
  // Preserve one independent semantic direction for paraphrases and
  // cross-language matches, which may have no shared terms. A tied vector
  // does not establish a winner. Keep the ordinary document recall floor.
  const semantic = pool.reduce((a, b) => a.vector >= b.vector ? a : b);
  if (semantic.vector > 0.2 && (semantic.rerank ?? 0) >= 0.2 && !seen.has(key(semantic)) &&
      !pool.some(h => h !== semantic && h.vector === semantic.vector)) consensus.add(semantic);
  if (!consensus.size) return ranked;
  const tail = ranked.slice(3);
  return [...head, ...tail.filter(h => consensus.has(h)), ...tail.filter(h => !consensus.has(h))];
}

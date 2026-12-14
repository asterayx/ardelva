// Keep short columns compact. Only shorten long columns when the whole table
// cannot fit; explicit user widths are never changed.
export function fitContentWidths(natural: Record<string, number>, saved: Record<string, number>, available: number) {
  const entries = Object.entries(natural);
  const total = (cap: number) => entries.reduce((sum, [id, width]) => sum + (saved[id] ?? Math.min(width, cap)), 0);
  let cap = Math.max(120, ...Object.values(natural));
  if (total(cap) > available) {
    let low = 120, high = cap;
    for (let i = 0; i < 20; i++) {
      const mid = (low + high) / 2;
      if (total(mid) > available) high = mid;
      else low = mid;
    }
    cap = low;
  }
  return Object.fromEntries(entries.map(([id, width]) => [id, saved[id] ?? Math.floor(Math.min(width, cap))]));
}

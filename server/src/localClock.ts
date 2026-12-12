// 不缓存时间或用户数据。同一 isolate 中的多个对话可复用成本较高的 ICU 格式化器。
const clocks = new Map<string, Intl.DateTimeFormat>();
const fallback = "Asia/Shanghai";

export function localClock(zone?: string | null): { zone: string; formatter: Intl.DateTimeFormat } {
  const key = zone || fallback;
  let formatter = clocks.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("zh-CN", {
        timeZone: key, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
        hour: "2-digit", minute: "2-digit", hour12: false,
      });
    } catch (error) {
      if (key === fallback) throw error;
      return localClock(fallback);
    }
    if (clocks.size >= 64) clocks.delete(clocks.keys().next().value!);
    clocks.set(key, formatter);
  }
  return { zone: key, formatter };
}

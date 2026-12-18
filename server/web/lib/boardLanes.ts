// 看板分组的顺序：按单选字段的选项顺序排；不在选项里的值（改过选项后的旧值）按字母排在后面，空值最后。
export function laneOrder(keys: Iterable<string>, choices: readonly { name: string }[] = []): string[] {
  const rank = new Map(choices.map((c, i) => [c.name, i]));
  const at = (k: string) => (k === "" ? Infinity : rank.get(k) ?? choices.length);
  return [...keys].sort((a, b) => at(a) - at(b) || a.localeCompare(b));
}

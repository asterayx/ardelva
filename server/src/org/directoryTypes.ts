export const definitions = {
  departments: { title: "部门名录", template: "组织", heading: "部门与成员" },
  people: { title: "成员名录", template: "人", heading: "成员与所属部门" },
} as const;
export type DirectoryKind = keyof typeof definitions;

export function generatedSection(kind: DirectoryKind, text: string) {
  const marker = "\n## " + definitions[kind].heading + "\n";
  const at = text.lastIndexOf(marker);
  return at < 0 ? "" : text.slice(at);
}

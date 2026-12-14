type Group = { id: string; name: string; parent?: string | null };

export function pathName(id: string, nodes: Group[]) {
  const names: string[] = [];
  let node = nodes.find(n => n.id === id);
  while (node && names.length < nodes.length) {
    names.unshift(node.name);
    const parent = node.parent;
    node = parent ? nodes.find(n => n.id === parent) : undefined;
  }
  return names.join(" / ");
}

// Mirrors team_groups. Only direct memberships may be written to group_members.
export function accessGroups(groups: Group[], direct: Set<string>) {
  const byId = new Map(groups.map(g => [g.id, g]));
  const inherited = new Set<string>();
  for (const id of direct) {
    let parent = byId.get(id)?.parent;
    while (parent && !inherited.has(parent)) {
      inherited.add(parent);
      parent = byId.get(parent)?.parent;
    }
  }
  return groups.filter(g => direct.has(g.id) || inherited.has(g.id))
    .map(g => ({ ...g, direct: direct.has(g.id), inherited: inherited.has(g.id) }));
}

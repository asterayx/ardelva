// Run with node --import tsx. Only add missing defaults, never overwrite admin choices.
import { defaultConfig } from '../src/defaults.ts';

export function freeServiceOps(config) {
  const defaults = defaultConfig(true);
  const ops = [];
  for (const [category, kind] of [['extract', 'localExtract'], ['maps', 'appleMaps']]) {
    const existing = config.services.find(s => s.kind === kind);
    const item = existing ?? defaults.services.find(s => s.kind === kind);
    if (!existing) ops.push({ op: 'put', coll: 'services', item });
    if (!config.activeServiceIDs[category] && !existing)
      ops.push({ op: 'active', category, serviceID: item.id });
  }
  for (const item of defaults.mcpServers) {
    if (!config.mcpServers.some(s => s.id === item.id || s.url === item.url))
      ops.push({ op: 'put', coll: 'mcpServers', item });
  }
  return ops;
}

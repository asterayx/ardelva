// Demo only. Reuse the personal client’s keyless remote reader, not the
// local HTML parser used to initialize a standalone server.
import { DEFAULT_SEARCH_MCP } from '../src/defaults.ts';
import { servicePresets, kindFlags } from '../web/lib/presets.ts';

export function freeServiceOps(config) {
  const ops = [];
  const reader = servicePresets.extract.find(s => s.kind === 'jinaReader');
  if (!reader || kindFlags.needsKey(reader.kind)) throw Error('No keyless Jina Reader preset');
  for (const [category, preset] of [['extract', reader], ['maps', servicePresets.maps.find(s => s.kind === 'appleMaps')]]) {
    const existing = config.services.find(s => s.kind === preset.kind && s.baseURL === preset.baseURL);
    const item = existing ?? { ...preset, id: crypto.randomUUID().toUpperCase() };
    if (!existing) ops.push({ op: 'put', coll: 'services', item });
    const active = config.services.find(s => s.id === config.activeServiceIDs[category]);
    if (!active || (category === 'extract' && active.kind === 'localExtract'))
      ops.push({ op: 'active', category, serviceID: item.id });
  }
  for (const item of DEFAULT_SEARCH_MCP) {
    if (!config.mcpServers.some(s => s.id === item.id || s.url === item.url))
      ops.push({ op: 'put', coll: 'mcpServers', item });
  }
  return ops;
}

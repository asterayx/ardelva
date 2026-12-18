import { DEFAULT_SEARCH_MCP } from "../defaults";
import type { OrgConfig } from "./model";

const parallel = DEFAULT_SEARCH_MCP.find(s => s.url === "https://search.parallel.ai/mcp")!;

export function parallelSearchReady(config: OrgConfig) {
  return config.services.some(s => s.id === config.activeServiceIDs.search && s.kind === "parallelSearch")
    && config.mcpServers.some(s => s.url === parallel.url && s.enabled);
}

// Demo visitors receive managed services, never the organization's MCP servers.
// Keep the preset available as a fallback if the explicit service is removed.
export function enableDemoSearch(config: OrgConfig): OrgConfig {
  if (parallelSearchReady(config)) return config;
  const next = structuredClone(config);
  let service = next.services.find(s => s.kind === "parallelSearch" && s.id === next.activeServiceIDs.search)
    ?? next.services.find(s => s.kind === "parallelSearch");
  if (!service) {
    service = { id: crypto.randomUUID().toUpperCase(), kind: "parallelSearch", name: "Parallel.ai Search",
      baseURL: "", model: "", language: "", extraHeaders: "" };
    next.services.push(service);
  }
  next.activeServiceIDs.search = service.id;
  const preset = next.mcpServers.find(s => s.url === parallel.url);
  if (preset) preset.enabled = true;
  else if (!next.mcpServers.some(s => s.id === parallel.id)) next.mcpServers.push({ ...parallel });
  return next;
}

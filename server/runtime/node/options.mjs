import { totalmem } from "node:os";

export function vectorCacheBytes(env, limit=process.constrainedMemory(), physical=totalmem()) {
  const mib=1024*1024;
  const value=env.VPS_VECTOR_CACHE_MB;
  if(value==null){
    // Leave space for the host, SQLite, thread heaps and transient rebuilds.
    const available=Math.max(0,Math.min(limit || physical,physical)-512*mib);
    return Math.min(640,Math.floor(available/(4*mib)))*mib;
  }
  if(!/^\d+$/.test(value) || Number(value)>4096)throw Error("Invalid VPS_VECTOR_CACHE_MB");
  return Number(value)*mib;
}

// Operator settings are read once from the private VPS configuration.
export function alarmOptions(env) {
  function integer(key, fallback, min, max) {
    if (env[key] == null) return fallback;
    const n = Number(env[key]);
    if (!/^\d+$/.test(env[key]) || !Number.isSafeInteger(n) || n < min || n > max)
      throw Error("Invalid " + key);
    return n;
  }
  return {
    concurrency: integer("ALARM_CONCURRENCY", 8, 1, 32),
    interval: integer("ALARM_INTERVAL_MS", 200, 50, 1000),
  };
}

export function applyInferenceGateway(config) {
  const url = config.INFERENCE_GATEWAY_URL;
  if (!url) return;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash)
      throw Error();
  } catch { throw Error("Invalid INFERENCE_GATEWAY_URL"); }
  if (config.SERVER_DEFAULTS == null) return;
  let defaults;
  try { defaults = JSON.parse(config.SERVER_DEFAULTS); }
  catch { throw Error("Invalid SERVER_DEFAULTS JSON"); }
  for (const role of ["chat","speech","embedding","rerank"]) {
    const service = defaults?.[role];
    if (service && typeof service === "object" && !Array.isArray(service) && service.kind!=="deepgram" && !("baseURL" in service))
      service.baseURL = url;
  }
  config.SERVER_DEFAULTS = JSON.stringify(defaults);
}

// search_places / geocode：高德、Google Maps（对应 iOS MapsClient）。
// Apple 地图只能在手机上用；当前地图服务是 Apple 地图或没有配置时，服务端不提供这两个工具。
import { Schema, ToolError, argNumber, argString, type AgentToolDef } from "../tool";
import { withApiLabel } from "../apilog";
import type { ServiceConfig, UserConfig } from "../types";
import { activeService, baseOf, fetchSignal, getSecret, sendJSON, servicesOf } from "./util";

export interface Place {
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  distance?: number;
  phone?: string;
  url?: string;
  category?: string;
  rating?: number;
}

/// 搜索中心点；gcj 表示坐标已经是 GCJ-02（来自高德地理编码），不需要再转换
export interface NearPoint { latitude: number; longitude: number; gcj?: boolean }

export function placeLine(p: Place, i: number): string {
  let s = `${i}. ${p.name}`;
  if (p.category) s += `（${p.category}）`;
  if (p.address) s += `\n   地址：${p.address}`;
  if (p.distance !== undefined && isFinite(p.distance)) {
    s += `\n   距离：约 ${p.distance >= 1000 ? `${(p.distance / 1000).toFixed(1)} 公里` : `${Math.trunc(p.distance)} 米`}`;
  }
  if (p.rating !== undefined && isFinite(p.rating)) s += `\n   评分：${p.rating}`;
  if (p.phone) s += `\n   电话：${p.phone}`;
  if (p.url) s += `\n   链接：${p.url}`;
  s += `\n   坐标：${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)}`;
  return s;
}

const SERVER_KINDS = new Set(["amap", "googleMaps"]);
export const isServerMaps = (cfg?: ServiceConfig) => !!cfg && SERVER_KINDS.has(cfg.kind);

export function coordinateNote(cfg?: ServiceConfig): string {
  switch (cfg?.kind) {
    case "amap": return "坐标为 GCJ-02（国内地图通用）";
    case "googleMaps": return "坐标为 WGS84";
    default: return "坐标来自 Apple 地图";
  }
}

export async function searchPlaces(q: string, near: NearPoint | null, radius: number, count: number,
  cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  switch (cfg.kind) {
    case "amap": return amapSearch(q, near, radius, count, cfg, key, signal);
    case "googleMaps": return googleSearch(q, near, radius, count, cfg, key, signal);
    default: throw new ToolError(`「${cfg.name}」只能在手机上使用`);
  }
}

export async function geocode(address: string, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  switch (cfg.kind) {
    case "amap": return amapGeocode(address, cfg, key, signal);
    case "googleMaps": return googleGeocode(address, cfg, key, signal);
    default: throw new ToolError(`「${cfg.name}」只能在手机上使用`);
  }
}

// MARK: 高德 Web 服务 https://lbs.amap.com/api/webservice/summary

async function amapGet(cfg: ServiceConfig, path: string, items: Record<string, string>, key: string, signal?: AbortSignal) {
  if (!key) throw new ToolError("高德地图需要 Key，请到 设置 > 地图与位置 中填写。");
  const u = new URL(baseOf(cfg, "https://restapi.amap.com") + path);
  for (const [k, v] of Object.entries(items)) u.searchParams.set(k, v);
  u.searchParams.set("key", key);
  u.searchParams.set("output", "JSON");
  const obj = await sendJSON(u, { signal: fetchSignal(signal, 20_000) });
  if (obj.status !== "1") {
    throw new ToolError(`高德接口错误：${typeof obj.info === "string" ? obj.info : JSON.stringify(obj)}`);
  }
  return obj;
}

/// "lng,lat" → [lat, lng]
function lnglat(s: unknown): [number, number] | null {
  if (typeof s !== "string") return null;
  const p = s.split(",").map((x) => Number(x));
  return p.length === 2 && p.every((x) => isFinite(x) && !isNaN(x)) ? [p[1], p[0]] : null;
}

const numOrUndef = (v: unknown) => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  return undefined;
};
const strOrUndef = (v: unknown) => (typeof v === "string" && v ? v : undefined);

async function amapSearch(q: string, near: NearPoint | null, radius: number, count: number,
  cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  const params: Record<string, string> = { keywords: q, page_size: String(Math.min(count, 25)), show_fields: "business" };
  let path: string;
  if (near) {
    const g = near.gcj ? near : CoordConvert.wgs84ToGcj02(near);
    params.location = `${g.longitude.toFixed(6)},${g.latitude.toFixed(6)}`;
    params.radius = String(Math.trunc(Math.min(Math.max(radius, 100), 50000)));
    params.sortrule = "distance";
    path = "/v5/place/around";
  } else {
    path = "/v5/place/text";
  }
  const obj = await amapGet(cfg, path, params, key, signal);
  const out: Place[] = [];
  for (const p of Array.isArray(obj.pois) ? obj.pois : []) {
    const ll = lnglat(p?.location);
    if (!ll) continue;
    const area = [p.pname, p.cityname, p.adname].filter((x): x is string => typeof x === "string");
    const biz = p.business && typeof p.business === "object" ? p.business : {};
    const type = typeof p.type === "string" ? p.type.split(";").filter(Boolean).pop() : undefined;
    out.push({
      name: strOrUndef(p.name) ?? q,
      address: [...area, typeof p.address === "string" ? p.address : ""].filter((x) => x).join(" "),
      latitude: ll[0], longitude: ll[1],
      distance: numOrUndef(p.distance),
      phone: strOrUndef(biz.tel),
      category: type,
      rating: numOrUndef(biz.rating),
    });
  }
  return out;
}

async function amapGeocode(address: string, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  const obj = await amapGet(cfg, "/v3/geocode/geo", { address }, key, signal);
  const out: Place[] = [];
  for (const g of Array.isArray(obj.geocodes) ? obj.geocodes : []) {
    const ll = lnglat(g?.location);
    if (!ll) continue;
    const addr = strOrUndef(g.formatted_address) ?? address;
    out.push({ name: addr, address: addr, latitude: ll[0], longitude: ll[1] });
  }
  return out;
}

// MARK: Google Maps Platform

async function googleSearch(q: string, near: NearPoint | null, radius: number, count: number,
  cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  if (!key) throw new ToolError("Google Maps 需要 API Key，请到 设置 > 地图与位置 中填写。");
  const body: Record<string, unknown> = { textQuery: q, pageSize: Math.min(count, 20), languageCode: "zh-CN" };
  if (near) {
    body.locationBias = { circle: {
      center: { latitude: near.latitude, longitude: near.longitude },
      radius: Math.min(Math.max(radius, 100), 50000),
    } };
  }
  const obj = await sendJSON(baseOf(cfg, "https://places.googleapis.com") + "/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location,places.nationalPhoneNumber,places.websiteUri,places.rating,places.primaryTypeDisplayName,places.googleMapsUri",
    },
    body: JSON.stringify(body),
    signal: fetchSignal(signal, 20_000),
  });
  const out: Place[] = [];
  for (const p of Array.isArray(obj.places) ? obj.places : []) {
    const lat = p?.location?.latitude, lng = p?.location?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    out.push({
      name: strOrUndef(p.displayName?.text) ?? q,
      address: strOrUndef(p.formattedAddress) ?? "",
      latitude: lat, longitude: lng,
      distance: near ? distanceMeters(near, { latitude: lat, longitude: lng }) : undefined,
      phone: strOrUndef(p.nationalPhoneNumber),
      url: strOrUndef(p.websiteUri) ?? strOrUndef(p.googleMapsUri),
      category: strOrUndef(p.primaryTypeDisplayName?.text),
      rating: typeof p.rating === "number" ? p.rating : undefined,
    });
  }
  return out;
}

async function googleGeocode(address: string, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Place[]> {
  if (!key) throw new ToolError("Google Maps 需要 API Key。");
  const u = new URL(baseOf(cfg, "https://maps.googleapis.com") + "/maps/api/geocode/json");
  u.searchParams.set("address", address);
  u.searchParams.set("key", key);
  u.searchParams.set("language", "zh-CN");
  const obj = await sendJSON(u, { signal: fetchSignal(signal, 20_000) });
  if (typeof obj.status === "string" && obj.status !== "OK" && obj.status !== "ZERO_RESULTS") {
    throw new ToolError(`Google 地理编码错误：${obj.status} ${typeof obj.error_message === "string" ? obj.error_message : ""}`);
  }
  const out: Place[] = [];
  for (const r of Array.isArray(obj.results) ? obj.results : []) {
    const lat = r?.geometry?.location?.lat, lng = r?.geometry?.location?.lng;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    const addr = strOrUndef(r.formatted_address) ?? address;
    out.push({ name: addr, address: addr, latitude: lat, longitude: lng });
  }
  return out;
}

/// 两点间球面距离（米）
export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad, dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// MARK: 坐标系转换：WGS84（GPS）→ GCJ-02（国内地图），境外坐标不转换

export const CoordConvert = {
  a: 6378245.0,
  ee: 0.00669342162296594323,

  outOfChina(c: { latitude: number; longitude: number }): boolean {
    return c.longitude < 72.004 || c.longitude > 137.8347 || c.latitude < 0.8293 || c.latitude > 55.8271;
  },

  wgs84ToGcj02(c: { latitude: number; longitude: number }): { latitude: number; longitude: number } {
    if (CoordConvert.outOfChina(c)) return { latitude: c.latitude, longitude: c.longitude };
    const { a, ee } = CoordConvert;
    let dLat = transformLat(c.longitude - 105.0, c.latitude - 35.0);
    let dLng = transformLng(c.longitude - 105.0, c.latitude - 35.0);
    const radLat = c.latitude / 180.0 * Math.PI;
    let magic = Math.sin(radLat);
    magic = 1 - ee * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * Math.PI);
    dLng = (dLng * 180.0) / (a / sqrtMagic * Math.cos(radLat) * Math.PI);
    return { latitude: c.latitude + dLat, longitude: c.longitude + dLng };
  },
};

function transformLat(x: number, y: number): number {
  const PI = Math.PI;
  let r = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
  r += (20.0 * Math.sin(y * PI) + 40.0 * Math.sin(y / 3.0 * PI)) * 2.0 / 3.0;
  r += (160.0 * Math.sin(y / 12.0 * PI) + 320 * Math.sin(y * PI / 30.0)) * 2.0 / 3.0;
  return r;
}

function transformLng(x: number, y: number): number {
  const PI = Math.PI;
  let r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
  r += (20.0 * Math.sin(x * PI) + 40.0 * Math.sin(x / 3.0 * PI)) * 2.0 / 3.0;
  r += (150.0 * Math.sin(x / 12.0 * PI) + 300.0 * Math.sin(x / 30.0 * PI)) * 2.0 / 3.0;
  return r;
}

// MARK: 工具

const HERE_WORDS = ["我的位置", "当前位置", "附近", "current", "here"];
export const NEED_LOCATION_MESSAGE =
  "服务端无法获取设备当前位置。请先调用 get_current_location 获取坐标，再把坐标按「纬度,经度」格式（例如 31.230416,121.473701）作为 near 传入；也可以直接传地址或地名。";

/// 解析 near："lat,lng" 坐标（WGS84）、地址（用当前地图服务地理编码）、"不限"；空或「我的位置」在服务端无法解析
async function resolveNear(near: string | undefined, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<[NearPoint | null, string]> {
  const n = (near ?? "").trim();
  if (!n || HERE_WORDS.includes(n.toLowerCase())) throw new ToolError(NEED_LOCATION_MESSAGE);
  if (n.toLowerCase() === "none" || n === "不限") return [null, "不限范围"];
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(n);
  if (m) {
    const lat = Number(m[1]), lng = Number(m[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return [{ latitude: lat, longitude: lng }, `坐标 ${lat},${lng} `];
  }
  // iOS 端用 Apple 地理编码统一成 WGS84；服务端用当前地图服务，高德结果是 GCJ-02，做标记避免重复转换
  const p = (await geocode(n, cfg, key, signal))[0];
  if (!p) throw new ToolError(`找不到地点：${n}`);
  return [{ latitude: p.latitude, longitude: p.longitude, gcj: cfg.kind === "amap" }, n];
}

/// 当前地图服务是高德或 Google 时返回 [search_places, geocode]，否则返回空（由手机端提供）
export function mapsTools(config: UserConfig): AgentToolDef[] {
  const active = activeService(config, "maps");
  if (!isServerMaps(active)) return [];
  const usable = servicesOf(config, "maps").filter(isServerMaps);
  const engines = usable.map((s) => s.name);
  const withEngine = (props: Record<string, unknown>) => {
    if (engines.length > 1) props.engine = Schema.enumString(engines, "使用哪个地图服务，默认用当前选中的");
    return props;
  };
  const pick = (engine?: string) => usable.find((s) => s.name === engine) ?? active!;

  return [
    {
      name: "search_places",
      description: "搜索地点、商户、POI，例如“附近的咖啡店”“国贸附近的停车场”“上海迪士尼”。返回名称、地址、距离、电话等。",
      schema: Schema.object(withEngine({
        query: Schema.string("搜索什么，例如 咖啡、加油站、某家店名"),
        near: Schema.string("在哪里附近：坐标“纬度,经度”（先用 get_current_location 取得当前坐标）、地址或地名；“不限”表示不限范围"),
        radius_m: Schema.number("搜索半径（米），默认 3000"),
        count: Schema.number("返回数量，默认 8，最多 20"),
      }), ["query"]),
      where: "server",
      async run(args, ctx) {
        const q = argString(args, "query");
        if (!q) throw new ToolError("query 为空");
        const cfg = pick(argString(args, "engine"));
        const key = await getSecret(ctx, `service.${cfg.id}`);
        const [near, label] = await withApiLabel({ kind: "maps", service: cfg.name }, () => resolveNear(argString(args, "near"), cfg, key, ctx.signal));
        const count = Math.min(Math.max(Math.trunc(argNumber(args, "count") ?? 8), 1), 20);
        const places = await withApiLabel({ kind: "maps", service: cfg.name }, () => searchPlaces(q, near, argNumber(args, "radius_m") ?? 3000, count, cfg, key, ctx.signal));
        if (places.length === 0) return { text: `在${label}附近没有找到「${q}」。` };
        return {
          text: `[${cfg.name}] 在${label}附近找到 ${places.length} 个结果（${coordinateNote(cfg)}）：\n\n`
            + places.map((p, i) => placeLine(p, i + 1)).join("\n"),
        };
      },
    },
    {
      name: "geocode",
      description: "把地址或地名转换成坐标和标准地址。",
      schema: Schema.object(withEngine({ address: Schema.string("地址或地名") }), ["address"]),
      where: "server",
      async run(args, ctx) {
        const a = argString(args, "address");
        if (!a) throw new ToolError("address 为空");
        const cfg = pick(argString(args, "engine"));
        const key = await getSecret(ctx, `service.${cfg.id}`);
        const places = await withApiLabel({ kind: "maps", service: cfg.name }, () => geocode(a, cfg, key, ctx.signal));
        if (places.length === 0) return { text: `找不到「${a}」。` };
        return { text: `（${coordinateNote(cfg)}）\n` + places.slice(0, 5).map((p, i) => placeLine(p, i + 1)).join("\n") };
      },
    },
  ];
}

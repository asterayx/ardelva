// Sparse view formatting, keyed by stable record/field IDs, never by display index.
export type Paint = {fill?:string;ink?:string};
export type PaintMap = Record<string,Paint>;
export const paintLimit=4000;
export const hex=(v:unknown):v is string=>typeof v==="string" && /^#[0-9a-f]{6}$/i.test(v);
export function validPaint(map:PaintMap) {
  if (!map || typeof map!=="object" || Array.isArray(map)) return false;
  const keys=Object.keys(map);
  return keys.length<=paintLimit && keys.every(key=>{
    const p=map[key];
    return /^(?:r\/[\w-]{1,128}|c\/[\w-]{1,128}|s\/[\w-]{1,128}\/[\w-]{1,128})$/.test(key) &&
      p && typeof p==="object" && (hex(p.fill)||hex(p.ink)) &&
      Object.entries(p).every(([k,v])=>(k==="fill"||k==="ink") && hex(v));
  });
}
export function resolvePaint(map:PaintMap|undefined,row:string,col:string):Paint|undefined {
  if (!map) return;
  const s=map["s/"+row+"/"+col], r=map["r/"+row], c=map["c/"+col];
  if (!s&&!r) return c;
  return {fill:s?.fill??r?.fill??c?.fill,ink:s?.ink??r?.ink??c?.ink};
}

import { api } from "./api";

const formats = new Map(Object.entries({
  svg: "svg+xml", jpg: "jpeg", jpeg: "jpeg", png: "png", gif: "gif",
  webp: "webp", bmp: "bmp", avif: "avif", heic: "heic",
}));

export function imageType(path: string) {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1].toLowerCase();
  const type = ext && formats.get(ext);
  return type ? "image/" + type : null;
}

// Use the authenticated file endpoint. Render SVG only as an image, never
// as inline markup or a same-origin document.
export async function teamImageUrl(base: string, id: string, path: string, signal?: AbortSignal) {
  const type = imageType(path);
  if (!type) return null;
  const { bytes } = await api<{bytes:string}>("GET", base + "/file/" + id, undefined, {signal});
  return `data:${type};base64,${bytes}`;
}

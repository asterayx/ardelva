// X（Twitter）的帖子和长文（Article）：x.com 的网页要登录、靠脚本渲染，直接下载拿不到正文。
// 部署配置了 X_POST_API 时（FxEmbed 的接口，https://docs.fxembed.com/api/twitter/，可以自建），
// 帖子地址改从 {X_POST_API}/2/status/{id} 取 JSON，在这里转成 Markdown。没配置时不发任何请求。
import { fetchSignal, sendJSON } from "./util";

/// 帖子地址里的帖子 ID；不是 X 的帖子地址时为 null（x.com/i/article/… 是长文自己的编号，接口查不了）
export function xStatusId(url: URL): string | null {
  if (!/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/i.test(url.hostname)) return null;
  return /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
}

type Range = { offset: number; length: number };
type Block = { text?: string; type?: string; inlineStyleRanges?: (Range & { style?: string })[]; entityRanges?: (Range & { key?: number })[] };
type Entity = { type?: string; data?: Record<string, any> };

const str = (v: unknown) => (typeof v === "string" ? v : "");

/// 一段文字里的粗体、斜体、删除线和链接
function inline(b: Block, entities: Map<string, Entity>): string {
  const text = str(b.text);
  const marks: (Range & { style?: string; url?: string })[] = [];
  for (const s of b.inlineStyleRanges ?? []) marks.push({ offset: s.offset, length: s.length, style: str(s.style).toLowerCase() });
  for (const r of b.entityRanges ?? []) {
    const e = entities.get(String(r.key));
    if (e?.type === "LINK" && /^https?:\/\//i.test(str(e.data?.url))) marks.push({ offset: r.offset, length: r.length, url: str(e.data!.url) });
  }
  if (!marks.length) return text;
  const cuts = [...new Set([0, text.length, ...marks.flatMap((m) => [m.offset, m.offset + m.length])])]
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= text.length).sort((a, c) => a - c);
  let out = "";
  for (let i = 0; i + 1 < cuts.length; i++) {
    const piece = text.slice(cuts[i], cuts[i + 1]);
    const on = marks.filter((m) => m.offset <= cuts[i] && m.offset + m.length >= cuts[i + 1]);
    // Markdown 的标记不能贴着空白，把两头的空白留在标记外面
    const core = piece.trim();
    if (!core || !on.length) { out += piece; continue; }
    const wrap = (on.some((m) => m.style === "bold") ? "**" : "") + (on.some((m) => m.style === "italic") ? "*" : "");
    const strike = on.some((m) => m.style === "strikethrough") ? "~~" : "";
    let s = strike + wrap + core + [...wrap].reverse().join("") + strike;
    const link = on.find((m) => m.url)?.url;
    if (link) s = `[${s}](${link})`;
    out += piece.slice(0, piece.indexOf(core)) + s + piece.slice(piece.indexOf(core) + core.length);
  }
  return out;
}

/// 长文正文（Draft.js 的 blocks + entityMap）转 Markdown
function articleMarkdown(article: Record<string, any>): string {
  const entities = new Map<string, Entity>();
  const map = article.content?.entityMap;
  // 接口给的是 [{key, value}]；原始的 Draft.js 是 {key: value}
  for (const e of Array.isArray(map) ? map : Object.entries(map ?? {}).map(([key, value]) => ({ key, value })))
    if (e && typeof e.value === "object") entities.set(String(e.key), e.value);
  const images = new Map<string, string>();
  for (const m of Array.isArray(article.media_entities) ? article.media_entities : []) {
    const src = str(m?.media_info?.original_img_url);
    if (src) images.set(String(m.media_id), src);
  }
  const atomic = (b: Block) => (b.entityRanges ?? []).map((r) => {
    const e = entities.get(String(r.key));
    switch (e?.type) {
      case "MEDIA": return (Array.isArray(e.data?.mediaItems) ? e.data!.mediaItems : [])
        .flatMap((m: any) => { const src = images.get(String(m?.mediaId)); return src ? [`![](${src})`] : []; }).join("\n\n");
      case "DIVIDER": return "---";
      case "MARKDOWN": return str(e.data?.markdown).trim();
      case "TWEET": return /^\d+$/.test(str(e.data?.tweetId)) ? `https://x.com/i/status/${e.data!.tweetId}` : "";
      default: return "";
    }
  }).filter(Boolean).join("\n\n");

  const out: string[] = [];
  let list = false;
  let n = 0;
  for (const b of (Array.isArray(article.content?.blocks) ? article.content.blocks : []) as Block[]) {
    const type = str(b.type);
    const item = type === "unordered-list-item" || type === "ordered-list-item";
    n = type === "ordered-list-item" ? n + 1 : 0;
    const text = type === "atomic" ? atomic(b) : type === "code-block" ? str(b.text) : inline(b, entities);
    if (!text.trim()) { list = false; continue; }
    const head: Record<string, string> = { "header-one": "# ", "header-two": "## ", "header-three": "### ", "header-four": "#### " };
    const line = type === "unordered-list-item" ? "- " + text
      : type === "ordered-list-item" ? `${n}. ` + text
      : type === "blockquote" ? text.split("\n").map((l) => "> " + l).join("\n")
      : type === "code-block" ? "```\n" + text + "\n```"
      : (head[type] ?? "") + text;
    // 连着的列表项之间不空行
    if (item && list) out[out.length - 1] += "\n" + line;
    else out.push(line);
    list = item;
  }
  return out.join("\n\n");
}

function media(status: Record<string, any>): string {
  const all = Array.isArray(status.media?.all) ? status.media.all : [];
  return all.map((m: any) => {
    const src = str(m?.url);
    if (!/^https?:\/\//i.test(src)) return "";
    return m.type === "photo" ? `![${str(m.altText).replace(/[\[\]\n]/g, " ")}](${src})` : `[${m.type === "gif" ? "GIF" : "视频"}](${src})`;
  }).filter(Boolean).join("\n\n");
}

/// 接口返回的帖子转成 { 标题, Markdown }。长文给全文；普通帖子给正文、图片和引用的帖子
export function xPostMarkdown(status: Record<string, any>): { title?: string; content: string } {
  const author = status.author ?? {};
  const who = [str(author.name), author.screen_name ? "@" + author.screen_name : ""].filter(Boolean).join(" ");
  const meta = [who, str(status.created_at)].filter(Boolean).join(" · ");
  const article = status.article && typeof status.article === "object" ? status.article : null;
  const parts: string[] = [];
  if (article) {
    const title = str(article.title).trim();
    if (title) parts.push("# " + title);
    if (meta) parts.push(meta);
    const cover = str(article.cover_media?.media_info?.original_img_url);
    if (cover) parts.push(`![](${cover})`);
    parts.push(articleMarkdown(article) || str(article.preview_text));
    return { title: title || undefined, content: parts.filter((p) => p.trim()).join("\n\n") };
  }
  if (meta) parts.push(meta);
  parts.push(str(status.text), media(status));
  const quote = status.quote && typeof status.quote === "object" ? status.quote : null;
  if (quote) {
    const inner = [str(quote.author?.screen_name) && "@" + quote.author.screen_name, str(quote.text), str(quote.url)].filter(Boolean).join("\n");
    if (inner) parts.push(inner.split("\n").map((l) => "> " + l).join("\n"));
  }
  const text = str(status.text).replace(/\s+/g, " ").trim();
  return { title: who ? `${who}：${text.slice(0, 60)}` : undefined, content: parts.filter((p) => p.trim()).join("\n\n") };
}

/// 从配置的接口读一条帖子；地址不是帖子、没配置接口时返回 null（调用方照常抓网页）
export async function fetchXPost(url: URL, api: string | undefined, signal?: AbortSignal): Promise<{ title?: string; content: string; photos?: string[] } | null> {
  const id = xStatusId(url);
  const base = (api ?? "").trim().replace(/\/+$/, "");
  if (!id || !/^https?:\/\//i.test(base)) return null;
  const obj = await sendJSON(`${base}/2/status/${id}`, { headers: { Accept: "application/json", "User-Agent": "Ardelva/1.0 (personal assistant; content translation)" }, signal: fetchSignal(signal, 30_000) });
  const status = obj.status ?? obj.tweet;
  if (!status || typeof status !== "object") return null;
  const page = xPostMarkdown(status);
  if (String(status.id) === id && Array.isArray(status.media?.photos)) {
    const photos = status.media.photos.map((m: any) => str(m?.url));
    if (photos.length && photos.length <= 20) return { ...page, photos };
  }
  return page.content.trim() ? page : null;
}

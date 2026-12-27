// remark 插件：按 src/notes/safeHtml.ts 的白名单把安全 HTML 节点转换为 MDAST/HAST 节点，
// 其余原始 HTML（<script>、<iframe>、<style>、<form> 等）保持原样，由 react-markdown 忽略不渲染。
// 编辑器实时预览（blocks.ts / livePreview.ts）、对话/阅读器（Markdown.tsx）和 PDF 导出（PrintNote.tsx）共用同一套规则。
import {
  isHtmlCommentBlock,
  isSafeHrTag,
  normalizeSvgSource,
  parseAlignBlock,
  parseDetailsBlock,
  parseFigureImgBlock,
  parseHtmlAttrs,
  parseSafeAlign,
  parseSafeAnchorOpen,
  parseSafeImgTag,
  parseSvgBlock,
  SAFE_INLINE_TAGS,
  safeStyle,
  stripHtmlTags,
  extractSvgTitle,
  type SafeAlign,
} from "../../src/notes/safeHtml";

export interface MdNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

const CONTAINER_BLOCKS = new Set(["root", "blockquote", "listItem", "safeDetails", "safeAlign", "safeFigure"]);

const BR_RE = /^<br\s*\/?>$/i;
const COMMENT_OPEN_RE = /^<!--/;
const COMMENT_CLOSE_RE = /-->$/;
const SPAN_OPEN_RE = /^<span\b([^>]*)>$/i;
const SPAN_CLOSE_RE = /^<\/span\s*>$/i;
const ANCHOR_CLOSE_RE = /^<\/a\s*>$/i;
const INLINE_OPEN_RE = /^<([a-z][a-z0-9]*)\b[^>]*>$/i;
const INLINE_CLOSE_RE = /^<\/([a-z][a-z0-9]*)\s*>$/i;

function makeImgNode(src: string, alt: string, width: number | null, height: number | null): MdNode {
  const hProperties: Record<string, unknown> = {};
  if (width) hProperties.width = width;
  if (height) hProperties.height = height;
  return {
    type: "image",
    url: src,
    alt,
    ...(Object.keys(hProperties).length ? { data: { hProperties } } : {}),
  };
}

function makeSvgFigureNode(svg: string, title: string, caption: string, align: SafeAlign | null): MdNode {
  const hProperties: Record<string, unknown> = {
    className: "md-svg-figure",
    "data-safe-svg": svg,
  };
  if (title) hProperties["data-title"] = title;
  if (caption) hProperties["data-caption"] = caption;
  if (align) hProperties["data-align"] = align;
  return { type: "safeSvgFigure", data: { hName: "figure", hProperties }, children: [] };
}

function makeInlineSvgNode(svg: string, title: string): MdNode {
  const hProperties: Record<string, unknown> = {
    className: "md-svg-inline",
    "data-safe-svg": svg,
  };
  if (title) hProperties["data-title"] = title;
  return { type: "safeInlineSvg", data: { hName: "span", hProperties }, children: [] };
}

function makeFigcaptionNode(caption: string): MdNode {
  return {
    type: "safeFigcaption",
    data: { hName: "figcaption" },
    children: [{ type: "text", value: caption }],
  };
}

function parseSingleNodeInnerHtml(body: string): MdNode[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const svg = parseSvgBlock(trimmed);
  if (svg) return [makeSvgFigureNode(svg.svg, svg.title, svg.caption, svg.align)];
  const figImg = parseFigureImgBlock(trimmed);
  if (figImg) {
    const children: MdNode[] = [makeImgNode(figImg.img.src, figImg.img.alt, figImg.img.width, figImg.img.height)];
    if (figImg.caption) children.push(makeFigcaptionNode(figImg.caption));
    return [{
      type: "safeFigure",
      data: {
        hName: "figure",
        hProperties: { className: "md-figure", ...(figImg.align ? { style: `text-align:${figImg.align}` } : {}) },
      },
      children,
    }];
  }
  const img = parseSafeImgTag(trimmed);
  if (img) return [{ type: "paragraph", children: [makeImgNode(img.src, img.alt, img.width, img.height)] }];
  // 纯文本或含行内 HTML（如 <br>、<b>、<a href> 等）
  return [{ type: "paragraph", children: tokenizeInlineHtml(trimmed) }];
}

/// 把单块 HTML 内的纯文本与白名单行内标签拆为 MDAST 节点（用于单节点 <details> / <div align> 内文）
function tokenizeInlineHtml(raw: string): MdNode[] {
  const out: MdNode[] = [];
  const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*\/?>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) out.push({ type: "text", value: raw.slice(last, m.index) });
    out.push({ type: "html", value: m[0] });
    last = m.index + m[0].length;
  }
  if (last < raw.length) out.push({ type: "text", value: raw.slice(last) });
  transformInlineChildren(out);
  return out;
}

/// 在容器块（root / blockquote / listItem 等）中处理跨节点与单节点的安全块级 HTML
function transformBlockChildren(kids: MdNode[]) {
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (n.type !== "html" || typeof n.value !== "string") {
      walk(n);
      continue;
    }
    const val = n.value.trim();
    if (!val) {
      kids.splice(i, 1);
      i--;
      continue;
    }

    // 1. 单节点 HTML 注释 <!-- ... -->
    if (isHtmlCommentBlock(val)) {
      kids.splice(i, 1);
      i--;
      continue;
    }

    // 2. 跨空行 HTML 注释 <!-- ... -->
    if (COMMENT_OPEN_RE.test(val) && !val.includes("-->")) {
      const end = kids.findIndex((k, j) => j > i && k.type === "html" && typeof k.value === "string" && COMMENT_CLOSE_RE.test(k.value.trim()));
      if (end > i) {
        kids.splice(i, end - i + 1);
        i--;
        continue;
      }
    }

    // 3. <hr> / <hr/>
    if (isSafeHrTag(val)) {
      kids.splice(i, 1, { type: "thematicBreak" });
      continue;
    }

    // 4. 单节点 <svg>…</svg> 或 <figure>…<svg>…</svg>…</figure>
    const svgBlock = parseSvgBlock(val);
    if (svgBlock) {
      kids.splice(i, 1, makeSvgFigureNode(svgBlock.svg, svgBlock.title, svgBlock.caption, svgBlock.align));
      continue;
    }

    // 5. 跨空行 <svg>…</svg>
    if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(val) && !/<\/svg>\s*$/i.test(val)) {
      const end = kids.findIndex((k, j) => j > i && k.type === "html" && typeof k.value === "string" && /<\/svg>\s*$/i.test(k.value.trim()));
      if (end > i) {
        const joined = kids.slice(i, end + 1).map((k) => k.value ?? "").join("\n\n");
        const parsed = parseSvgBlock(joined);
        if (parsed) {
          kids.splice(i, end - i + 1, makeSvgFigureNode(parsed.svg, parsed.title, parsed.caption, parsed.align));
          continue;
        }
      }
    }

    // 6. 单节点 <figure>…<img …>…</figure>
    const figImg = parseFigureImgBlock(val);
    if (figImg) {
      const children: MdNode[] = [makeImgNode(figImg.img.src, figImg.img.alt, figImg.img.width, figImg.img.height)];
      if (figImg.caption) children.push(makeFigcaptionNode(figImg.caption));
      kids.splice(i, 1, {
        type: "safeFigure",
        data: {
          hName: "figure",
          hProperties: { className: "md-figure", ...(figImg.align ? { style: `text-align:${figImg.align}` } : {}) },
        },
        children,
      });
      continue;
    }

    // 7. 跨空行 <figure>…</figure>（可能包 <svg> 或 <img> 或 Markdown 内容）
    if (/^<figure\b/i.test(val) && !/<\/figure>\s*$/i.test(val)) {
      const end = kids.findIndex((k, j) => j > i && k.type === "html" && typeof k.value === "string" && /<\/figure>\s*$/i.test(k.value.trim()));
      if (end > i) {
        const slice = kids.slice(i, end + 1);
        if (slice.every((k) => k.type === "html")) {
          const joined = slice.map((k) => k.value ?? "").join("\n\n");
          const parsedSvg = parseSvgBlock(joined);
          if (parsedSvg) {
            kids.splice(i, end - i + 1, makeSvgFigureNode(parsedSvg.svg, parsedSvg.title, parsedSvg.caption, parsedSvg.align));
            continue;
          }
          const parsedImg = parseFigureImgBlock(joined);
          if (parsedImg) {
            const children: MdNode[] = [makeImgNode(parsedImg.img.src, parsedImg.img.alt, parsedImg.img.width, parsedImg.img.height)];
            if (parsedImg.caption) children.push(makeFigcaptionNode(parsedImg.caption));
            kids.splice(i, end - i + 1, {
              type: "safeFigure",
              data: {
                hName: "figure",
                hProperties: { className: "md-figure", ...(parsedImg.align ? { style: `text-align:${parsedImg.align}` } : {}) },
              },
              children,
            });
            continue;
          }
        }
        // 混合 Markdown 子块（如 <figure>\n\n![alt](img.png)\n\n<figcaption>说明</figcaption>\n\n</figure>）
        const openM = /^<figure\b([^>]*)>([\s\S]*)$/i.exec(val);
        const closeVal = (kids[end].value ?? "").trim();
        const closeM = /^([\s\S]*)<\/figure>$/i.exec(closeVal);
        if (openM && closeM) {
          const align = parseSafeAlign(parseHtmlAttrs(openM[1]));
          const inner: MdNode[] = [];
          const headRest = openM[2].trim();
          if (headRest) inner.push({ type: "html", value: headRest });
          inner.push(...kids.slice(i + 1, end));
          const tailRest = closeM[1].trim();
          if (tailRest) inner.push({ type: "html", value: tailRest });
          // 把单独的 <figcaption>…</figcaption> HTML 节点转为 safeFigcaption
          for (let k = 0; k < inner.length; k++) {
            const c = inner[k];
            if (c.type === "html" && typeof c.value === "string") {
              const cm = /^<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>$/i.exec(c.value.trim());
              if (cm) inner.splice(k, 1, makeFigcaptionNode(stripHtmlTags(cm[1])));
            }
          }
          transformBlockChildren(inner);
          kids.splice(i, end - i + 1, {
            type: "safeFigure",
            data: {
              hName: "figure",
              hProperties: { className: "md-figure", ...(align ? { style: `text-align:${align}` } : {}) },
            },
            children: inner,
          });
          continue;
        }
      }
    }

    // 8. 单节点 <details>…</details>
    const details = parseDetailsBlock(val);
    if (details) {
      const summaryNode: MdNode = {
        type: "safeSummary",
        data: { hName: "summary" },
        children: [{ type: "text", value: details.summary || "详情" }],
      };
      const bodyChildren = details.body ? parseSingleNodeInnerHtml(details.body) : [];
      const hProperties: Record<string, unknown> = { className: "md-details" };
      if (details.open) hProperties.open = true;
      kids.splice(i, 1, {
        type: "safeDetails",
        data: { hName: "details", hProperties },
        children: [summaryNode, ...bodyChildren],
      });
      continue;
    }

    // 9. 跨空行 <details>…</details>（追踪嵌套深度）
    const detOpen = /^<details\b([^>]*)>([\s\S]*)$/i.exec(val);
    if (detOpen && !/<\/details>\s*$/i.test(val)) {
      let depth = 1;
      let end = -1;
      for (let j = i + 1; j < kids.length; j++) {
        const kj = kids[j];
        if (kj.type !== "html" || typeof kj.value !== "string") continue;
        const t = kj.value.trim();
        const opens = (t.match(/<details\b[^>]*>/gi) ?? []).length;
        const closes = (t.match(/<\/details\s*>/gi) ?? []).length;
        depth += opens - closes;
        if (depth <= 0) { end = j; break; }
      }
      if (end > i) {
        const attrs = parseHtmlAttrs(detOpen[1]);
        const open = "open" in attrs && attrs.open.toLowerCase() !== "false";
        let summary = "";
        let headRest = detOpen[2];
        const sm = /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(headRest);
        if (sm) {
          summary = stripHtmlTags(sm[1]);
          headRest = headRest.slice(sm[0].length);
        }
        const inner: MdNode[] = [];
        if (headRest.trim()) inner.push(...parseSingleNodeInnerHtml(headRest));
        const middle = kids.slice(i + 1, end);
        // 如果 <summary> 单独占下一个节点
        if (!summary && middle[0]?.type === "html" && typeof middle[0].value === "string") {
          const sm2 = /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>\s*$/i.exec(middle[0].value);
          if (sm2) {
            summary = stripHtmlTags(sm2[1]);
            middle.shift();
          }
        }
        inner.push(...middle);
        const closeBefore = (kids[end].value ?? "").replace(/<\/details\s*>\s*$/i, "").trim();
        if (closeBefore) inner.push(...parseSingleNodeInnerHtml(closeBefore));
        transformBlockChildren(inner);
        const summaryNode: MdNode = {
          type: "safeSummary",
          data: { hName: "summary" },
          children: [{ type: "text", value: summary || "详情" }],
        };
        const hProperties: Record<string, unknown> = { className: "md-details" };
        if (open) hProperties.open = true;
        kids.splice(i, end - i + 1, {
          type: "safeDetails",
          data: { hName: "details", hProperties },
          children: [summaryNode, ...inner],
        });
        continue;
      }
    }

    // 10. 单节点 <div align="…">…</div> 或 <p align="…">…</p>
    const alignBlock = parseAlignBlock(val);
    if (alignBlock) {
      const inner = parseSingleNodeInnerHtml(alignBlock.body);
      kids.splice(i, 1, {
        type: "safeAlign",
        data: { hName: alignBlock.tag, hProperties: { className: "md-align", style: `text-align:${alignBlock.align}` } },
        children: inner,
      });
      continue;
    }

    // 11. 跨空行 <div align="…">…</div> 或 <p align="…">…</p>
    const alignOpen = /^<(div|p)\b([^>]*)>([\s\S]*)$/i.exec(val);
    if (alignOpen) {
      const tag = alignOpen[1].toLowerCase() as "div" | "p";
      const align = parseSafeAlign(parseHtmlAttrs(alignOpen[2]));
      const closeRe = new RegExp(`</${tag}\\s*>\\s*$`, "i");
      if (align && !closeRe.test(val)) {
        const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
        const closeAllRe = new RegExp(`</${tag}\\s*>`, "gi");
        let depth = 1;
        let end = -1;
        for (let j = i + 1; j < kids.length; j++) {
          const kj = kids[j];
          if (kj.type !== "html" || typeof kj.value !== "string") continue;
          const t = kj.value.trim();
          depth += (t.match(openRe) ?? []).length - (t.match(closeAllRe) ?? []).length;
          if (depth <= 0) { end = j; break; }
        }
        if (end > i) {
          const inner: MdNode[] = [];
          if (alignOpen[3].trim()) inner.push(...parseSingleNodeInnerHtml(alignOpen[3]));
          inner.push(...kids.slice(i + 1, end));
          const closeBefore = (kids[end].value ?? "").replace(closeRe, "").trim();
          if (closeBefore) inner.push(...parseSingleNodeInnerHtml(closeBefore));
          transformBlockChildren(inner);
          kids.splice(i, end - i + 1, {
            type: "safeAlign",
            data: { hName: tag, hProperties: { className: "md-align", style: `text-align:${align}` } },
            children: inner,
          });
          continue;
        }
      }
    }

    // 12. 独立成块的 <img …>
    const standaloneImg = parseSafeImgTag(val);
    if (standaloneImg) {
      const imgNode = makeImgNode(standaloneImg.src, standaloneImg.alt, standaloneImg.width, standaloneImg.height);
      kids.splice(i, 1, standaloneImg.align
        ? { type: "safeAlign", data: { hName: "p", hProperties: { className: "md-align", style: `text-align:${standaloneImg.align}` } }, children: [imgNode] }
        : { type: "paragraph", children: [imgNode] });
      continue;
    }
  }
}

/// 在行内容器（paragraph / heading / tableCell 等）中处理白名单行内 HTML
function transformInlineChildren(kids: MdNode[]) {
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (n.type !== "html" || typeof n.value !== "string") {
      walk(n);
      continue;
    }
    const val = n.value.trim();

    // 1. HTML 注释 <!-- ... -->
    if (isHtmlCommentBlock(val)) {
      kids.splice(i, 1);
      i--;
      continue;
    }

    // 2. <br> / <br/>
    if (BR_RE.test(val)) {
      kids.splice(i, 1, { type: "break" });
      continue;
    }

    // 3. <img …>
    const img = parseSafeImgTag(val);
    if (img) {
      kids.splice(i, 1, makeImgNode(img.src, img.alt, img.width, img.height));
      continue;
    }

    // 4. 行内完整 <svg>…</svg>
    if (/^<svg\b/i.test(val)) {
      const direct = normalizeSvgSource(val);
      if (direct) {
        kids.splice(i, 1, makeInlineSvgNode(direct, extractSvgTitle(direct)));
        continue;
      }
      // 跨节点行内 <svg> … </svg>
      const end = kids.findIndex((k, j) => j > i && k.type === "html" && typeof k.value === "string" && /<\/svg\s*>$/i.test(k.value.trim()));
      if (end > i) {
        const joined = kids.slice(i, end + 1).map((k) => k.value ?? "").join("");
        const norm = normalizeSvgSource(joined);
        if (norm) {
          kids.splice(i, end - i + 1, makeInlineSvgNode(norm, extractSvgTitle(norm)));
          continue;
        }
      }
    }

    // 5. <span style="…">…</span>（支持嵌套）
    const spanOpen = SPAN_OPEN_RE.exec(val);
    if (spanOpen) {
      const attrs = parseHtmlAttrs(spanOpen[1]);
      if (attrs.style !== undefined) {
        const end = findMatchingClose(kids, i, SPAN_OPEN_RE, SPAN_CLOSE_RE);
        if (end > i) {
          const style = safeStyle(attrs.style);
          const inner = kids.slice(i + 1, end);
          transformInlineChildren(inner);
          const node: MdNode = style
            ? { type: "styledSpan", children: inner, data: { hName: "span", hProperties: { style } } }
            : { type: "styledSpan", children: inner, data: { hName: "span" } };
          kids.splice(i, end - i + 1, node);
          continue;
        }
      }
    }

    // 6. <a href="…">…</a>
    const anchor = parseSafeAnchorOpen(val);
    if (anchor) {
      const end = findMatchingClose(kids, i, /^<a\b[^>]*>$/i, ANCHOR_CLOSE_RE);
      if (end > i) {
        const inner = kids.slice(i + 1, end);
        transformInlineChildren(inner);
        kids.splice(i, end - i + 1, {
          type: "link",
          url: anchor.href,
          ...(anchor.title ? { title: anchor.title } : {}),
          children: inner,
        });
        continue;
      }
    }

    // 7. 纯语义行内标签（<sup><sub><kbd><u><mark><del><ins><small><strong><b><em><i><s><code>）
    const open = INLINE_OPEN_RE.exec(val);
    if (open && !val.endsWith("/>")) {
      const tag = open[1].toLowerCase();
      if (SAFE_INLINE_TAGS.has(tag)) {
        const tagOpenRe = new RegExp(`^<${tag}\\b[^>]*>$`, "i");
        const tagCloseRe = new RegExp(`^</${tag}\\s*>$`, "i");
        const end = findMatchingClose(kids, i, tagOpenRe, tagCloseRe);
        if (end > i) {
          const inner = kids.slice(i + 1, end);
          transformInlineChildren(inner);
          kids.splice(i, end - i + 1, {
            type: "safeInlineTag",
            children: inner,
            data: { hName: tag },
          });
          continue;
        }
      }
    }

    // 未匹配的闭合安全标签不做吞并，保持原样交由 react-markdown 处理
    void INLINE_CLOSE_RE;
  }
}

function findMatchingClose(kids: MdNode[], start: number, openRe: RegExp, closeRe: RegExp): number {
  let depth = 1;
  for (let j = start + 1; j < kids.length; j++) {
    const k = kids[j];
    if (k.type !== "html" || typeof k.value !== "string") continue;
    const t = k.value.trim();
    if (closeRe.test(t)) {
      depth--;
      if (depth === 0) return j;
    } else if (openRe.test(t) && !t.endsWith("/>")) {
      depth++;
    }
  }
  return -1;
}

function walk(node: MdNode) {
  if (!node.children || !node.children.length) return;
  if (CONTAINER_BLOCKS.has(node.type)) {
    transformBlockChildren(node.children);
  } else {
    transformInlineChildren(node.children);
  }
}

export function remarkSafeHtml() {
  return (tree: MdNode) => walk(tree);
}

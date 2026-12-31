// 浏览器端生成 1200x630 Open Graph 动态标题卡片 PNG（使用本机/网页中文字体，支持完整中英文排版）。

export const OG_CARD_WIDTH = 1200;
export const OG_CARD_HEIGHT = 630;

export interface OgCardInput {
  title: string;
  excerpt?: string;
  author?: string | null;
  host?: string;
  badge?: string;
}

export interface RenderedOgCard {
  dataUrl: string;
  base64: string;
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  // 将英文单词作为整体、中文/符号按字符拆分，兼顾中英文混排折行
  const tokens = clean.match(/[A-Za-z0-9_.'’/-]+\s*|\s+|./gu) ?? [];
  const lines: string[] = [];
  let line = "";
  let truncated = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const candidate = line ? line + token : token.trimStart();
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
      continue;
    }
    if (!line) {
      // 单个超长英文词按字符截断
      let part = "";
      for (const ch of Array.from(candidate)) {
        if (ctx.measureText(part + ch).width > maxWidth && part) {
          lines.push(part);
          part = ch;
          if (lines.length >= maxLines) {
            truncated = true;
            break;
          }
        } else {
          part += ch;
        }
      }
      if (truncated) break;
      line = part;
      continue;
    }
    lines.push(line.trimEnd());
    if (lines.length >= maxLines) {
      truncated = true;
      line = "";
      break;
    }
    line = token.trimStart();
  }
  if (line.trim() && lines.length < maxLines) lines.push(line.trimEnd());
  if (truncated && lines.length) {
    let last = lines[lines.length - 1];
    while (last.length > 1 && ctx.measureText(last + "…").width > maxWidth) {
      last = Array.from(last).slice(0, -1).join("");
    }
    lines[lines.length - 1] = last.trimEnd() + "…";
  }
  return lines;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export async function renderOgCardPng(input: OgCardInput): Promise<RenderedOgCard | null> {
  if (typeof document === "undefined") return null;
  try {
    if (document.fonts?.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 400))]);
    }
  } catch { /* 字体未就绪时使用系统回退字体 */ }

  const canvas = document.createElement("canvas");
  canvas.width = OG_CARD_WIDTH;
  canvas.height = OG_CARD_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const w = OG_CARD_WIDTH;
  const h = OG_CARD_HEIGHT;

  // 1. 温暖纸面背景
  const bgGrad = ctx.createLinearGradient(0, 0, w, h);
  bgGrad.addColorStop(0, "#FBFAF7");
  bgGrad.addColorStop(1, "#F3EFE7");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  // 柔和装饰光晕
  const glow = ctx.createRadialGradient(w - 140, 120, 20, w - 140, 120, 320);
  glow.addColorStop(0, "rgba(26, 127, 114, 0.10)");
  glow.addColorStop(1, "rgba(26, 127, 114, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // 2. 主卡片容器
  const padX = 56;
  const padY = 44;
  const cardW = w - padX * 2;
  const cardH = h - padY * 2;
  ctx.save();
  ctx.shadowColor = "rgba(22, 30, 36, 0.08)";
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  roundRect(ctx, padX, padY, cardW, cardH, 24);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.restore();

  roundRect(ctx, padX, padY, cardW, cardH, 24);
  ctx.strokeStyle = "#E7E2D8";
  ctx.lineWidth = 2;
  ctx.stroke();

  // 卡片顶部强调色条（裁剪在圆角内）
  ctx.save();
  roundRect(ctx, padX, padY, cardW, cardH, 24);
  ctx.clip();
  ctx.fillStyle = "#1A7F72";
  ctx.fillRect(padX, padY, cardW, 10);
  ctx.restore();

  const innerX = padX + 56;
  const innerW = cardW - 112;
  const serif = '"Noto Serif SC", "Noto Serif", "Songti SC", "STSong", Georgia, serif';
  const sans = '"Noto Sans SC", "Noto Sans", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif';

  // 3. 顶部品牌栏
  const headerY = padY + 62;
  roundRect(ctx, innerX, headerY - 22, 36, 36, 10);
  ctx.fillStyle = "#1A7F72";
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.font = `700 22px ${serif}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText("A", innerX + 18, headerY - 3);

  ctx.textAlign = "left";
  ctx.fillStyle = "#1A2126";
  ctx.font = `600 28px ${serif}`;
  ctx.fillText("Ardelva", innerX + 50, headerY - 4);

  if (input.badge) {
    ctx.font = `500 20px ${sans}`;
    const bw = ctx.measureText(input.badge).width + 32;
    const bx = innerX + innerW - bw;
    roundRect(ctx, bx, headerY - 22, bw, 36, 18);
    ctx.fillStyle = "#E8F4F1";
    ctx.fill();
    ctx.fillStyle = "#15685D";
    ctx.textAlign = "center";
    ctx.fillText(input.badge, bx + bw / 2, headerY - 3);
    ctx.textAlign = "left";
  }

  // 4. 文章标题（大号衬线，自适应 1–3 行）
  const title = input.title.trim() || "Ardelva";
  const titleSize = Array.from(title).length > 34 ? 48 : 56;
  ctx.fillStyle = "#161D22";
  ctx.font = `700 ${titleSize}px ${serif}`;
  ctx.textBaseline = "top";
  const titleLines = wrapText(ctx, title, innerW, 3);
  const titleLineHeight = Math.round(titleSize * 1.32);
  let cursorY = padY + 132;
  for (const line of titleLines) {
    ctx.fillText(line, innerX, cursorY);
    cursorY += titleLineHeight;
  }

  // 5. 正文摘要（2–3 行柔和次级文字）
  const excerpt = (input.excerpt ?? "").trim();
  if (excerpt) {
    const maxExcerptLines = titleLines.length >= 3 ? 2 : 3;
    ctx.fillStyle = "#5A656E";
    ctx.font = `400 26px ${sans}`;
    const excerptLines = wrapText(ctx, excerpt, innerW, maxExcerptLines);
    let ey = cursorY + 22;
    for (const line of excerptLines) {
      if (ey + 36 > padY + cardH - 96) break;
      ctx.fillText(line, innerX, ey);
      ey += 40;
    }
  }

  // 6. 底部作者与域名栏
  const footerLineY = padY + cardH - 92;
  ctx.strokeStyle = "#ECE8DF";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(innerX, footerLineY);
  ctx.lineTo(innerX + innerW, footerLineY);
  ctx.stroke();

  const footerCenterY = footerLineY + 46;
  const author = input.author?.trim() || "";
  if (author) {
    const initial = Array.from(author)[0] || "A";
    ctx.beginPath();
    ctx.arc(innerX + 20, footerCenterY, 20, 0, Math.PI * 2);
    ctx.fillStyle = "#E8F4F1";
    ctx.fill();
    ctx.fillStyle = "#15685D";
    ctx.font = `600 20px ${sans}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initial, innerX + 20, footerCenterY + 1);

    ctx.textAlign = "left";
    ctx.fillStyle = "#2E3840";
    ctx.font = `500 24px ${sans}`;
    ctx.fillText(author.slice(0, 32), innerX + 52, footerCenterY + 1);
  }

  const host = (input.host ?? (typeof location !== "undefined" ? location.host : "")) || "ardelva.com";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#77828B";
  ctx.font = `500 22px ${sans}`;
  ctx.fillText(host, innerX + innerW, footerCenterY + 1);

  const dataUrl = canvas.toDataURL("image/png");
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) return null;
  return { dataUrl, base64: dataUrl.slice(prefix.length) };
}

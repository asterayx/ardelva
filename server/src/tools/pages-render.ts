import { ToolError } from "../tool";
import { diagnoseEditMismatch } from "./edit-match";

export interface PageDraft {
  pages: string[];
  hashes: Record<string,string>;
}

// Edits are resolved against the last successful export, never model-supplied archive paths.
export function revisePages(args: Record<string,unknown>, previous?: PageDraft): string[] {
  if (args.edits == null) {
    validatePages(args.pages);
    return args.pages;
  }
  if (!previous || args.pages != null || !Array.isArray(args.edits) || !args.edits.length || args.edits.length > 100)
    throw new ToolError("首次请传 pages；校对时只传 edits 数组，一次提交 1–100 处修改");
  const pages = previous.pages.slice();
  for (const edit of args.edits) {
    const { page, find, replace } = edit ?? {};
    if (!Number.isInteger(page) || page < 1 || page > pages.length || typeof find !== "string" || typeof replace !== "string")
      throw new ToolError("请提供有效的页码 page、原文 find 和新文 replace");
    const text = pages[page-1];
    if (!find) pages[page-1] = replace;
    else {
      const at = text.indexOf(find);
      if (at < 0 || at !== text.lastIndexOf(find)) {
        const count = at < 0 ? 0 : text.split(find).length - 1;
        throw new ToolError(diagnoseEditMismatch(text, find, count, {
          notFoundBase: `第 ${page} 页原文不存在，请核对原文，或用空 find 替换该页全文。本批修改未应用。`,
          multipleBase: (n) => `第 ${page} 页原文出现了 ${n} 次（不唯一），请增加上下文，或用空 find 替换该页全文。本批修改未应用。`,
        }));
      }
      pages[page-1] = text.slice(0, at) + replace + text.slice(at + find.length);
    }
    if (pages[page-1].length > 4000) throw new ToolError(`第 ${page} 页超过 4000 字`);
  }
  validatePages(pages);
  return pages;
}

function validatePages(pages: unknown): asserts pages is string[] {
  if (!Array.isArray(pages) || !pages.length || pages.length > 20 ||
      pages.some(p => typeof p !== "string" || !p.trim() || p.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(p)))
    throw new ToolError("请提供 1–20 页非空文本，每页最多 4000 字");
}

export function pageScript(pages: unknown, previous?: PageDraft): string {
  validatePages(pages);
  // Changing the count invalidates the page counter printed on every sheet.
  const reuse = pages.flatMap((p,i) => previous?.pages.length === pages.length && previous.pages[i] === p ? [i+1] : []);
  const literal = (value: unknown) => "json.loads(" + JSON.stringify(JSON.stringify(value)) + ")";
  return "import json\npages = " + literal(pages) + "\nreuse = " + literal(reuse)
    + "\nhashes = " + literal(previous?.hashes ?? {}) + "\n" + RENDER;
}

const RENDER = String.raw`
import hashlib, io, zipfile, html, tempfile, os, xml.etree.ElementTree as ET
from PIL import Image, ImageDraw, ImageFont
def font(weight, size):
    return ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSansCJK-'+weight+'.ttc', size, index=2)
title, body, label = font('Bold', 60), font('Regular', 36), font('Bold', 28)
ink, teal, paper = '#152f42', '#00796d', '#faf9f5'

def render(number, page):
    rows = [(76, label, teal, f'{number:02}   /   {len(pages):02}')]
    y = 156
    for i, paragraph in enumerate(page.strip().splitlines()):
        face = body if i else title
        line = paragraph.strip()
        while line:
            lo, hi = 1, min(len(line), 140)
            while lo < hi:
                mid = (lo + hi + 1) // 2
                if face.getlength(line[:mid]) <= 1020: lo = mid
                else: hi = mid - 1
            if lo < len(line) and line[lo-1].isascii() and line[lo].isascii():
                space = line.rfind(' ', lo//2, lo)
                if space > 0: lo = space
            rows.append((y, face, ink, line[:lo]))
            line = line[lo:].lstrip()
            y += 56 if i else 82
        y += 18 if i else 38
        if y > 9600: raise ValueError(f'第 {number} 页过长，请减少空行或拆页')
    height = max(1350, y + 64)
    image = Image.new('RGB', (1200, height), paper)
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 1199, 13), fill=teal)
    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="{height}" viewBox="0 0 1200 {height}">',
           f'<rect width="1200" height="{height}" fill="{paper}"/><rect width="1200" height="14" fill="{teal}"/>']
    for top, face, color, text in rows:
        baseline = top + face.size
        draw.text((84, baseline), text, font=face, anchor='ls', fill=color)
        weight = 400 if face is body else 700
        svg.append(f'<text x="84" y="{baseline}" xml:space="preserve" font-family="Noto Sans CJK SC, PingFang SC, Microsoft YaHei, sans-serif" font-weight="{weight}" font-size="{face.size}" fill="{color}">{html.escape(text)}</text>')
    data = io.BytesIO()
    image.save(data, 'PNG')
    return ''.join(svg) + '</svg>', data.getvalue()

# Only reuse the exact pair saved on the previous successful call in this conversation.
def reusable():
    if not reuse: return {}
    cached = {}
    try:
        for ext in ('svg','png'):
            name = 'pages-'+ext+'.zip'
            with open('output/'+name, 'rb') as source:
                data = source.read(20*1024*1024+1)
            if hashlib.sha256(data).hexdigest() != hashes.get(name): return {}
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for n in reuse:
                    cached[n,ext] = archive.read(f'{n:02}.'+ext)
    except (OSError, KeyError, zipfile.BadZipFile):
        return {}
    return cached

cached = reusable()
rendered = []
with tempfile.TemporaryDirectory(dir='.') as temp:
    with zipfile.ZipFile(temp+'/svg.zip','w',zipfile.ZIP_DEFLATED) as svgs, zipfile.ZipFile(temp+'/png.zip','w') as pngs:
        for n, page in enumerate(pages, 1):
            if (n,'svg') in cached and (n,'png') in cached:
                svg, png = cached[n,'svg'], cached[n,'png']
            else:
                svg, png = render(n, page)
                rendered.append(n)
                ET.fromstring(svg)
                with Image.open(io.BytesIO(png)) as check:
                    check.verify()
            svgs.writestr(f'{n:02}.svg', svg)
            pngs.writestr(f'{n:02}.png', png)
    for ext in ('svg','png'):
        path = temp+'/'+ext+'.zip'
        if os.path.getsize(path) > 20*1024*1024:
            raise ValueError('压缩包超过 20 MB，请分批导出')
        with zipfile.ZipFile(path) as check:
            if len(check.namelist()) != len(pages) or check.testzip() is not None:
                raise ValueError('压缩包校验失败')
    for ext in ('svg','png'):
        os.replace(temp+'/'+ext+'.zip', 'output/pages-'+ext+'.zip')
print('渲染页码：'+','.join(map(str,rendered))+f'；复用 {len(pages)-len(rendered)} 页。')
print(f'已生成 {len(pages)} 页可编辑 SVG 和 PNG，已校验页数、格式和压缩包。')
`;

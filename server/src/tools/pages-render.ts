import { ToolError } from "../tool";

// Encode the payload as a JSON document inside a quoted Python string. Never interpolate page markup.
export function pageScript(pages: unknown): string {
  if (!Array.isArray(pages) || !pages.length || pages.length > 20 ||
      pages.some(p => typeof p !== "string" || !p.trim() || p.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(p)))
    throw new ToolError("请提供 1–20 页非空文本，每页最多 4000 字");
  return "import json\npages = json.loads(" + JSON.stringify(JSON.stringify(pages)) + ")\n" + RENDER;
}

const RENDER = String.raw`
import io, zipfile, html, tempfile, os, xml.etree.ElementTree as ET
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

with tempfile.TemporaryDirectory(dir='.') as temp:
    with zipfile.ZipFile(temp+'/svg.zip','w',zipfile.ZIP_DEFLATED) as svgs, zipfile.ZipFile(temp+'/png.zip','w') as pngs:
        for n, page in enumerate(pages, 1):
            svg, png = render(n, page)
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
print(f'已生成 {len(pages)} 页可编辑 SVG 和 PNG，已校验页数、格式和压缩包。')
`;

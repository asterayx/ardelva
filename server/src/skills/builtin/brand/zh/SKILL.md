---
name: 品牌
description: 做任何对外的东西时使用——PPT、Word 文档、PDF、报告、图表、海报、网页或邮件模板——按公司的品牌规范（颜色、字体、Logo、模板）统一视觉。用户说“按公司风格 / 品牌 / 公司模板”，或者东西要发给客户、合作方、公开发布时都用。
license: Apache-2.0（见 LICENSE.txt）。参考 anthropics/skills 的 brand-guidelines 改写，见 NOTICE.txt。
---

# 品牌规范

公司的品牌资料在知识库的 [[品牌规范]] 页面里（颜色、字体、Logo 使用规则，附件里是 Logo 文件和可选的 PPT / Word 模板）。加载这个技能时页面内容会附在下面，页面引用的附件会复制到沙盒的 `skills/品牌/refs/`（文件名和知识库里一样）。品牌资料只在那一页维护，这个技能只写“怎么用”。

## 先检查资料

1. 读下面附的「品牌规范」页面。如果它开头还有「这是模板」那一行，或者颜色还是示例值、写着「（填写）」，说明还没填：告诉用户「品牌规范还没填，先用中性的默认配色做，填好后可以一键重做」，不要自己编品牌色。
2. 看「引用的知识库附件」列表：有 `.potx` / `.pptx` 就是 PPT 模板，`.dotx` / `.docx` 是 Word 模板，图片是 Logo（通常有深色底和浅色底两个版本）。页面里找不到的东西（比如没有 Logo 文件）就不要用，也不要从网上找。
3. 颜色按主题槽位理解：`dk1`/`lt1` 是正文深色和浅色背景，`dk2`/`lt2` 是第二深色和浅色，`accent1`–`accent6` 是强调色（图表系列按这个顺序用），`hlink`/`folHlink` 是超链接。颜色一律是 6 位十六进制、不带 `#`。

## PPT

先加载 `pptx` 技能（skill_load pptx），按它的做法建 deck、做 QA。品牌部分：

- **有公司模板就用模板**：`prs = open_deck("skills/品牌/refs/<模板>.potx")`，用 `print_layouts(prs)` 和 `render.py <模板> --layouts` 看有哪些版式，`delete_all_slides(prs)` 后按版式加页、填占位符。模板自带主题、字体、Logo 和页脚，**不要再 apply_theme**，也不要在页面上另外贴 Logo。
- **没有模板**：`new_deck()` → `style_master(...)` → 做页面 → `prs.save()` → `apply_theme(path, THEME)`，THEME 用品牌规范里的颜色和字体：
  ```python
  THEME = {"name": "<公司名>", "headFontFace": "<标题西文字体>", "bodyFontFace": "<正文西文字体>",
           "headFontEa": "<标题中文字体>", "bodyFontEa": "<正文中文字体>",
           "colors": {"dk1": "...", "lt1": "...", "dk2": "...", "lt2": "...", "accent1": "...", "accent2": "...",
                      "accent3": "...", "accent4": "...", "accent5": "...", "accent6": "...", "hlink": "...", "folHlink": "..."}}
  ```
  规范里没给全 12 个颜色时：缺的强调色从已有颜色取深浅变化补齐（同色相、不同明度），`hlink` 用 accent1，`folHlink` 用 dk2。
- **Logo 放在版式或母版上，不要每页贴**：`add_layout_picture(prs.slide_master, "skills/品牌/refs/logo.png", left, top, height=...)`，或只放在需要的版式上（封面通常用更大的 Logo，单独放在 Title Slide 版式）。深色背景的版式用浅色版 Logo。保持原始比例，留出规范要求的安全距离，不要改色、加阴影、拉伸或旋转。
- 所有颜色用主题色（`theme_color(...)`），不要写死十六进制；QA 时用品牌色检查：`check_deck.py deck.pptx --theme theme.json`（theme.json 就是上面的 THEME）。

## Word 文档

用 python-docx。

- **有 .dotx / .docx 模板就从模板开始**（样式、页眉页脚、Logo 都在里面）。python-docx 不直接打开 .dotx，先改内容类型：
  ```python
  import io, zipfile
  from docx import Document

  def open_docx(path):
      data = open(path, "rb").read()
      z = zipfile.ZipFile(io.BytesIO(data))
      ct = z.read("[Content_Types].xml")
      if b"wordprocessingml.template.main+xml" not in ct:
          return Document(io.BytesIO(data))
      out = io.BytesIO()
      with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zo:
          for it in z.infolist():
              b = z.read(it.filename)
              if it.filename == "[Content_Types].xml":
                  b = b.replace(b"wordprocessingml.template.main+xml", b"wordprocessingml.document.main+xml")
              zo.writestr(it, b)
      out.seek(0)
      return Document(out)

  doc = open_docx("skills/品牌/refs/<模板>.dotx")
  for p in list(doc.paragraphs):          # 模板里的示例正文（保留页眉页脚）
      p._element.getparent().remove(p._element)
  ```
  然后只用模板里的样式写内容：`doc.add_heading(..., level=1)`、`doc.add_paragraph(..., style="List Bullet")`。用 `[s.name for s in doc.styles]` 看有哪些样式。存成 `.docx`。
- **没有模板**：`Document()` 后先改样式，再写内容——改样式而不是逐段设格式：
  ```python
  from docx.shared import Pt, RGBColor
  from docx.oxml.ns import qn

  def style_font(style, latin, ea, size=None, color=None, bold=None):
      f = style.font
      f.name = latin
      style.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), ea)   # 中文字体
      if size: f.size = Pt(size)
      if color: f.color.rgb = RGBColor.from_string(color)
      if bold is not None: f.bold = bold

  style_font(doc.styles["Normal"], "<正文西文字体>", "<正文中文字体>", 11, "<dk1>")
  for lvl, size in ((1, 18), (2, 14), (3, 12)):
      style_font(doc.styles[f"Heading {lvl}"], "<标题西文字体>", "<标题中文字体>", size, "<accent1>", True)
  ```
  Logo 放在页眉：`doc.sections[0].header.paragraphs[0].add_run().add_picture("skills/品牌/refs/logo.png", height=Cm(1))`，不要放在正文里。表格表头用 accent1 底色、lt1 文字。

## 图表、PDF、网页

- **matplotlib 图表**：系列颜色按 accent1→accent6 的顺序；文字用 dk1，网格线用很浅的灰；字体用品牌字体（沙盒里没有时用 Noto Sans CJK SC，并在交付时说明）。
  ```python
  import matplotlib.pyplot as plt
  plt.rcParams["axes.prop_cycle"] = plt.cycler(color=["#" + c for c in ACCENTS])
  ```
- **HTML / PDF**：把颜色写成 CSS 变量（`--brand-accent1: #...`），标题和正文用规范里的字体（带上备用字体），Logo 用图片文件原样放置。

## 原则

- 品牌规范优先于 pptx 技能里的配色建议：有品牌色就不要另选“更好看”的颜色。
- 不编造品牌资料：规范里没有的颜色、字体、口号、Logo 不要自己补，必要时问用户。
- Logo 只用规范提供的文件，保持比例和最小尺寸，不改色、不加效果。
- 对比度要够：深色背景上用浅色文字和浅色版 Logo。
- 交付时简单说明用了哪些品牌元素（模板 / 主题色 / Logo），以及哪些因为资料缺失没用上。

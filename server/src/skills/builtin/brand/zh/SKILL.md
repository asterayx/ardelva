---
name: 品牌
description: 做任何对外的东西时使用——PPT、Word 文档、Excel 表格、PDF、报告、图表、海报、网页或邮件模板——按公司的品牌规范（颜色、字体、Logo、模板）统一视觉。用户说“按公司风格 / 品牌 / 公司模板”，或者东西要发给客户、合作方、公开发布时都用。
license: Apache-2.0（见 LICENSE.txt）。参考 anthropics/skills 的 brand-guidelines 改写，见 NOTICE.txt。
---

# 品牌规范

公司的品牌资料分两处，加载这个技能时都会附在下面：

- **「设置 → 品牌」**：品牌色、字体、公司全称、页脚文字和两个 Logo 文件。附在下面的「设置里的品牌」一节，带一份现成的 `THEME`；Logo 复制到沙盒的 `skills/品牌/refs/logo-light.<扩展名>`（浅色背景用，白底页面）和 `skills/品牌/refs/logo-dark.<扩展名>`（深色背景用）。**颜色、字体、Logo 一律以这里为准。**
- **知识库的 [[品牌规范]] 页面**：用户填写品牌资料的地方——颜色和字体两张表格、Logo 文件、文字上的规范（Logo 使用规则、文风等）和模板文件（.potx / .dotx / .xltx）。用户填好后在「设置 → 品牌」点「从品牌规范页导入」，颜色、字体、Logo 才进到设置里。页面内容附在下面，页面引用的附件复制到 `skills/品牌/refs/`（文件名和知识库里一样）。页面不存在时让用户点 [[品牌规范]] 这个链接，会自动建一篇标准模板。

这个技能只写“怎么用”。

## 先检查资料

1. 先看「设置里的品牌」一节。写着「还没有填品牌资料」时：告诉用户「设置 → 品牌里还没填品牌色和 Logo，先用中性的默认配色做，填好后可以一键重做」，不要自己编品牌色。品牌规范页里已经填了颜色、字体而设置里没有时：提醒用户到「设置 → 品牌」点「从品牌规范页导入」；两边不一样时以设置为准。帮用户整理或改写品牌规范页时，保持标准模板的格式（颜色表格的槽位名 dk1、accent1… 不要改，字体表格的「标题 / 正文」两行不要改），否则导入读不出来。
2. 颜色：`THEME` 里的槽位按主题理解——`dk1`/`lt1` 是正文深色和浅色背景，`dk2`/`lt2` 是第二深色和浅色（标题、浅色底纹），`accent1`–`accent6` 是强调色（图表系列按这个顺序用），`hlink`/`folHlink` 是超链接。颜色一律是 6 位十六进制、不带 `#`。
3. 再读「品牌规范」页面里的规则和文风，看「引用的知识库附件」列表：`.potx` / `.pptx` 是 PPT 模板，`.dotx` / `.docx` 是 Word 模板，`.xltx` / `.xlsx` 是 Excel 模板。没有的东西（比如没上传 Logo）就不要用，也不要从网上找。
4. Logo 是 `.svg` 时，python-pptx、python-docx、openpyxl 放不进去：先用 PyMuPDF 转成 PNG（`fitz.open("skills/品牌/refs/logo-light.svg")[0].get_pixmap(dpi=300).save("logo-light.png")`），保持透明背景。

## PPT

先加载 `pptx` 技能（skill_load pptx），按它的做法建 deck、做 QA。品牌部分：

- **有公司模板就用模板**：`prs = open_deck("skills/品牌/refs/<模板>.potx")`，用 `print_layouts(prs)` 和 `render.py <模板> --layouts` 看有哪些版式，`delete_all_slides(prs)` 后按版式加页、填占位符。模板自带主题、字体、Logo 和页脚，**不要再 apply_theme**，也不要在页面上另外贴 Logo。
- **没有模板**：`new_deck()` → `style_master(...)` → 做页面 → `prs.save()` → `apply_theme(path, THEME)`，THEME 就是「设置里的品牌」给的那份，补齐后是这个样子：
  ```python
  THEME = {"name": "<公司名>", "headFontFace": "<标题西文字体>", "bodyFontFace": "<正文西文字体>",
           "headFontEa": "<标题中文字体>", "bodyFontEa": "<正文中文字体>",
           "colors": {"dk1": "...", "lt1": "...", "dk2": "...", "lt2": "...", "accent1": "...", "accent2": "...",
                      "accent3": "...", "accent4": "...", "accent5": "...", "accent6": "...", "hlink": "...", "folHlink": "..."}}
  ```
  设置里没给全 12 个颜色时：缺的强调色从已有颜色取深浅变化补齐（同色相、不同明度），`hlink` 用 accent1，`folHlink` 用 dk2。
- **Logo 放在版式或母版上，不要每页贴**：`add_layout_picture(prs.slide_master, "skills/品牌/refs/logo-light.png", left, top, height=...)`，或只放在需要的版式上（封面通常用更大的 Logo，单独放在 Title Slide 版式）。深色背景的版式用 `logo-dark`（深色背景用的那个）。保持原始比例，留出规范要求的安全距离，不要改色、加阴影、拉伸或旋转。
- 所有颜色用主题色（`theme_color(...)`），不要写死十六进制；QA 时用品牌色检查：`check_deck.py deck.pptx --theme theme.json`（theme.json 就是上面的 THEME）。

## Word 文档

先加载 `docx` 技能（skill_load docx），按它的做法写文档、做 QA（`render.py` 看每一页）。品牌部分：

- **有 .dotx / .docx 模板就从模板开始**（样式、页面设置、页眉页脚、Logo 都在里面）：
  ```python
  import sys; sys.path.insert(0, "skills/docx/scripts")
  from docx_helpers import *
  doc = open_docx("skills/品牌/refs/<模板>.dotx")   # .dotx 也能直接打开
  clear_body(doc)                                   # 去掉示例正文，保留分节、页眉页脚
  ```
  然后只用模板里的样式写内容（`docx_text.py <模板> --styles` 看示例段落各用什么样式，模板有「正文」「标题 1」这类自定义样式就用它们）。**不要再改模板的样式和字体，也不要另外贴 Logo**。存成 `.docx`。
- **没有模板**：先用品牌字体和颜色改样式，再写内容：
  ```python
  doc = new_document(page="A4")
  style_fonts(doc, latin="<正文西文字体>", ea="<正文中文字体>", size=11, color="<dk1>")
  style_headings(doc, latin="<标题西文字体>", ea="<标题中文字体>", color="<dk2 或 accent1>")
  add_table(doc, rows, header_fill="<accent1>", header_color="<lt1>")
  doc.sections[0].header.paragraphs[0].add_run().add_picture("skills/品牌/refs/logo-light.png", height=Cm(1))
  ```
  Logo 只放在页眉，不放在正文里。

## Excel 表格

先加载 `xlsx` 技能。有 Excel 模板（.xltx / .xlsx）就用 `open_workbook()` 从模板开始；没有时：

```python
import sys; sys.path.insert(0, "skills/xlsx/scripts")
from xlsx_helpers import *
apply_theme(wb, THEME)                                   # THEME 和上面 PPT 的一样：表格样式、图表跟着品牌色
set_default_font(wb, "<正文字体>", 10)
style_header(ws, row=1, fill="<accent1>", color="<lt1>")  # 表头用 accent1 底色、lt1 文字
```

图表系列按 accent1→accent6 的顺序。Logo 只在用户要求时放，不要盖住数据。

## 图表、PDF、网页

- **matplotlib 图表**：系列颜色按 accent1→accent6 的顺序；文字用 dk1，网格线用很浅的灰；字体用品牌字体（沙盒里没有时用 Noto Sans CJK SC，并在交付时说明）。
  ```python
  import matplotlib.pyplot as plt
  plt.rcParams["axes.prop_cycle"] = plt.cycler(color=["#" + c for c in ACCENTS])
  ```
- **PDF 报告**：加载 `pdf` 技能，用 HTML + `skills/pdf/assets/report.css` 经 Chromium（`html_to_pdf.py`）生成。在 CSS 里把 `--brand-dk1`、`--brand-dk2`、`--brand-lt2`、`--brand-accent1`… 设成品牌色，`--font-head` / `--font-body` 先写品牌字体再写 Noto Sans CJK SC；封面放 `logo-light`（深色封面用 `logo-dark`），页眉 Logo 用 `--header-logo`。
- **网页 / 邮件**：把颜色写成 CSS 变量（`--brand-accent1: #...`），标题和正文用规范里的字体（带上备用字体），Logo 用图片文件原样放置。

## 原则

- 品牌设置和规范优先于 pptx / docx / xlsx / pdf 技能里的配色建议：有品牌色就不要另选“更好看”的颜色。
- 不编造品牌资料：设置和规范里没有的颜色、字体、口号、Logo 不要自己补，必要时问用户。
- Logo 只用设置里上传的文件，保持比例和最小尺寸，不改色、不加效果。
- 对比度要够：深色背景上用浅色文字和 `logo-dark`。
- 交付时简单说明用了哪些品牌元素（模板 / 主题色 / Logo），以及哪些因为资料缺失没用上。

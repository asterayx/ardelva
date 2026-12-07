import { type MDRun, parse, plain, runs as mdRuns, trimWS, xmlEscape } from "./markdown";
import { coreXML } from "./docx";
import type { DocFonts } from "./index";
import { ZipWriter } from "./zip";

/// 生成 PowerPoint (.pptx)，16:9。第一页为封面（标题 + 副标题），其余为标题 + 要点。
export interface PptxSlide {
  title: string;
  subtitle?: string;
  /// 要点；行首每两个空格缩进一级，支持 **粗体**
  bullets: string[];
}

// 尺寸单位 EMU：1 英寸 = 914400
const width = 12_192_000;
const height = 6_858_000;
const accent = "1F3A5F";
const accent2 = "3D7DD8";

export function makePptx(slides: PptxSlide[], title: string, fonts?: DocFonts): Uint8Array {
  const list: PptxSlide[] = slides.length === 0 ? [{ title, bullets: [] }] : slides;
  const zip = new ZipWriter();
  zip.add("[Content_Types].xml", contentTypes(list.length));
  zip.add("_rels/.rels", rootRels);
  zip.add("docProps/core.xml", coreXML(title));
  zip.add("ppt/presentation.xml", presentation(list.length));
  zip.add("ppt/_rels/presentation.xml.rels", presentationRels(list.length));
  zip.add("ppt/presProps.xml", presProps);
  zip.add("ppt/viewProps.xml", viewProps);
  zip.add("ppt/tableStyles.xml", tableStyles);
  zip.add("ppt/theme/theme1.xml", themeXML(fonts));
  zip.add("ppt/slideMasters/slideMaster1.xml", master);
  zip.add("ppt/slideMasters/_rels/slideMaster1.xml.rels", masterRels);
  zip.add("ppt/slideLayouts/slideLayout1.xml", layout);
  zip.add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", layoutRels);
  list.forEach((s, i) => {
    const xml = i === 0 && s.bullets.length === 0 ? coverSlide(s) : contentSlide(s, i + 1);
    zip.add(`ppt/slides/slide${i + 1}.xml`, xml);
    zip.add(`ppt/slides/_rels/slide${i + 1}.xml.rels`, slideRels);
  });
  return zip.finish();
}

/// Markdown → 幻灯片：# 为封面标题，## 开始新的一页，列表项和段落成为要点。
/// 没有 ## 时按 # 分页。
export function slidesFromMarkdown(md: string, title: string): PptxSlide[] {
  const blocks = parse(md);
  const headingLevels = blocks.flatMap((b) => (b.kind === "heading" ? [b.level] : []));
  // 分页用的标题级别：有二级标题用二级，否则用最高级别
  const splitLevel = headingLevels.includes(2) ? 2 : headingLevels.length > 0 ? Math.min(...headingLevels) : 2;
  const slides: PptxSlide[] = [];
  let current: PptxSlide | null = null;
  let cover: PptxSlide | null = null;
  const make = (t: string): PptxSlide => ({ title: t, bullets: [] });

  const push = () => { if (current) slides.push(current); current = null; };

  for (const b of blocks) {
    switch (b.kind) {
      case "heading": {
        const t = plain(b.runs);
        if (b.level < splitLevel) {
          if (cover === null && slides.length === 0 && current === null) cover = make(t);
          else { push(); current = make(t); }
        } else if (b.level === splitLevel) {
          push();
          current = make(t);
        } else {
          if (current === null) current = make(t); else current.bullets.push(`**${t}**`);
        }
        break;
      }
      case "paragraph": {
        const t = flat(b.runs);
        if (current === null && cover !== null && cover.subtitle === undefined && slides.length === 0) {
          cover.subtitle = plain(b.runs);
        } else {
          current ??= make(title);
          current.bullets.push(t);
        }
        break;
      }
      case "listItem":
        current ??= make(cover === null ? title : "");
        current.bullets.push("  ".repeat(b.level) + flat(b.runs));
        break;
      case "quote":
        current ??= make(title);
        current.bullets.push(`“${flat(b.runs)}”`);
        break;
      case "table":
        current ??= make(title);
        current.bullets.push(...b.rows.map((r) => r.join("  |  ")));
        break;
      case "code":
        current ??= make(title);
        current.bullets.push(...b.text.split("\n").slice(0, 12));
        break;
      case "rule":
        push();
        break;
    }
  }
  push();
  if (cover === null && slides.length > 0 && slides[0].bullets.length > 0) cover = make(title);
  return (cover ? [cover] : []).concat(slides);
}

/// 保留 **粗体** 标记，去掉其他格式
const flat = (rs: MDRun[]): string => rs.map((r) => (r.bold ? `**${r.text}**` : r.text)).join("");

// MARK: 幻灯片

const groupHeader = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;

const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;

function runXML(text: string, size: number, bold: boolean, color: string): string {
  return `<a:r><a:rPr lang="zh-CN" altLang="en-US" sz="${size}" b="${bold ? 1 : 0}" dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:rPr><a:t>${xmlEscape(text)}</a:t></a:r>`;
}

function richRuns(text: string, size: number, color: string): string {
  const rs = mdRuns(text);
  if (rs.length === 0) return `<a:endParaRPr lang="zh-CN" sz="${size}" dirty="0"/>`;
  return rs.map((r) => runXML(r.text, size, r.bold, color)).join("");
}

function textBox(o: { id: number; name: string; x: number; y: number; cx: number; cy: number;
  anchor: string; paragraphs: string; fill?: string }): string {
  const fillXML = o.fill !== undefined ? `<a:solidFill><a:srgbClr val="${o.fill}"/></a:solidFill>` : "<a:noFill/>";
  return `<p:sp><p:nvSpPr><p:cNvPr id="${o.id}" name="${o.name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${o.x}" y="${o.y}"/><a:ext cx="${o.cx}" cy="${o.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXML}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="${o.anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${o.paragraphs}</p:txBody></p:sp>`;
}

function rect(id: number, x: number, y: number, cx: number, cy: number, color: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Bar ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
}

function slideXML(background: string | null, shapes: string): string {
  const bg = background !== null ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${background}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${ns}><p:cSld>${bg}<p:spTree>${groupHeader}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function coverSlide(s: PptxSlide): string {
  const margin = 914_400;
  let shapes = textBox({ id: 2, name: "Title", x: margin, y: 2_011_680, cx: width - 2 * margin, cy: 1_554_480,
    anchor: "b", paragraphs: `<a:p><a:pPr algn="l"/>${richRuns(s.title, 4400, "FFFFFF")}</a:p>` });
  shapes += rect(3, margin + 91_440, 3_657_600, 1_097_280, 54_864, accent2);
  if (s.subtitle) {
    shapes += textBox({ id: 4, name: "Subtitle", x: margin, y: 3_840_480, cx: width - 2 * margin, cy: 1_188_720,
      anchor: "t", paragraphs: `<a:p><a:pPr algn="l"/>${richRuns(s.subtitle, 2000, "D6DEEA")}</a:p>` });
  }
  return slideXML(accent, shapes);
}

function contentSlide(s: PptxSlide, num: number): string {
  const margin = 640_080;
  let shapes = textBox({ id: 2, name: "Title", x: margin, y: 320_040, cx: width - 2 * margin, cy: 868_680,
    anchor: "b", paragraphs: `<a:p>${richRuns(s.title, 3200, accent)}</a:p>` });
  shapes += rect(3, margin + 91_440, 1_225_296, 731_520, 45_720, accent2);
  // 要点多时字号自动缩小
  const count = s.bullets.length;
  const size = count > 12 ? 1400 : count > 8 ? 1600 : count > 5 ? 1800 : 2000;
  let paras = "";
  for (const b of s.bullets) {
    const indent = Math.floor((/^ */.exec(b)?.[0].length ?? 0) / 2);
    const level = Math.min(indent, 3);
    const text = trimWS(b);
    const marL = 342_900 + level * 400_050;
    const bullet = level === 0 ? "•" : "–";
    paras += `<a:p><a:pPr marL="${marL}" lvl="${level}" indent="-342900"><a:spcBef><a:spcPts val="600"/></a:spcBef><a:buClr><a:srgbClr val="${accent2}"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="${bullet}"/></a:pPr>${richRuns(text, level === 0 ? size : size - 200, "333333")}</a:p>`;
  }
  if (paras === "") paras = `<a:p><a:endParaRPr lang="zh-CN" dirty="0"/></a:p>`;
  shapes += textBox({ id: 4, name: "Body", x: margin, y: 1_463_040, cx: width - 2 * margin, cy: 4_754_880,
    anchor: "t", paragraphs: paras });
  shapes += textBox({ id: 5, name: "Page", x: width - margin - 914_400, y: height - 502_920, cx: 914_400, cy: 320_040,
    anchor: "ctr", paragraphs: `<a:p><a:pPr algn="r"/>${runXML(String(num), 1100, false, "999999")}</a:p>` });
  return slideXML(null, shapes);
}

// MARK: 包结构

function contentTypes(n: number): string {
  let s = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`;
  for (let i = 1; i <= n; i++) {
    s += `<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
  }
  return s + "</Types>";
}

const rootRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/></Relationships>";

function presentation(n: number): string {
  let ids = "";
  for (let i = 1; i <= n; i++) ids += `<p:sldId id="${255 + i}" r:id="rId${10 + i}"/>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${ns} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="${width}" cy="${height}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
}

function presentationRels(n: number): string {
  let s = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>`;
  for (let i = 1; i <= n; i++) {
    s += `<Relationship Id="rId${10 + i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`;
  }
  return s + "</Relationships>";
}

const presProps = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<p:presentationPr xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"/>";

const viewProps = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<p:viewPr xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:gridSpacing cx=\"76200\" cy=\"76200\"/></p:viewPr>";

const tableStyles = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<a:tblStyleLst xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" def=\"{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}\"/>";

const slideRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/></Relationships>";

const layoutRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>";

const masterRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme\" Target=\"../theme/theme1.xml\"/></Relationships>";

const layout = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<p:sldLayout xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" type=\"blank\" preserve=\"1\"><p:cSld name=\"Blank\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>";

const master = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<p:sldMaster xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:cSld><p:bg><p:bgRef idx=\"1001\"><a:schemeClr val=\"bg1\"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/><p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz=\"3200\"><a:latin typeface=\"+mj-lt\"/><a:ea typeface=\"+mj-ea\"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz=\"2000\"><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz=\"1800\"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>";

/// 主题字体换成品牌字体：标题（major）和正文（minor）各一组
function themeXML(f: DocFonts | undefined): string {
  if (!f) return theme;
  const set = (latin: string, ea: string) => `<a:latin typeface="${xmlEscape(latin)}"/><a:ea typeface="${xmlEscape(ea)}"/>`;
  const latin = f.latin ?? "Calibri", ea = f.cjk ?? "Microsoft YaHei";
  const def = '<a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/>';
  return theme
    .replace(`<a:majorFont>${def}`, `<a:majorFont>${set(f.headLatin ?? latin, f.headCjk ?? ea)}`)
    .replace(`<a:minorFont>${def}`, `<a:minorFont>${set(latin, ea)}`);
}

const theme = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" name=\"Assistant\"><a:themeElements><a:clrScheme name=\"Assistant\"><a:dk1><a:sysClr val=\"windowText\" lastClr=\"000000\"/></a:dk1><a:lt1><a:sysClr val=\"window\" lastClr=\"FFFFFF\"/></a:lt1><a:dk2><a:srgbClr val=\"1F3A5F\"/></a:dk2><a:lt2><a:srgbClr val=\"EDEFF3\"/></a:lt2><a:accent1><a:srgbClr val=\"3D7DD8\"/></a:accent1><a:accent2><a:srgbClr val=\"E07B39\"/></a:accent2><a:accent3><a:srgbClr val=\"4AA564\"/></a:accent3><a:accent4><a:srgbClr val=\"8E6AC8\"/></a:accent4><a:accent5><a:srgbClr val=\"D9A93B\"/></a:accent5><a:accent6><a:srgbClr val=\"C9514A\"/></a:accent6><a:hlink><a:srgbClr val=\"0563C1\"/></a:hlink><a:folHlink><a:srgbClr val=\"954F72\"/></a:folHlink></a:clrScheme><a:fontScheme name=\"Assistant\"><a:majorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"Microsoft YaHei\"/><a:cs typeface=\"\"/></a:majorFont><a:minorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"Microsoft YaHei\"/><a:cs typeface=\"\"/></a:minorFont></a:fontScheme><a:fmtScheme name=\"Assistant\"><a:fillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w=\"6350\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln><a:ln w=\"12700\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln><a:ln w=\"19050\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>";

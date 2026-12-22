import { check } from "./index";

// WinAnsi differs from Unicode in the 0x80–0x9f range. Spaces mark unused slots.
const extras="€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ";
function latinByte(ch:string) {
  const cp=ch.codePointAt(0)!;
  if((cp>=32 && cp<=126) || (cp>=160 && cp<=255))return cp;
  const slot=extras.indexOf(ch);
  return slot<0?undefined:128+slot;
}

// Restrict symbols to those mapped by UniGB-UCS2-H. Whole Unicode blocks
// contain unmapped glyphs that would silently disappear in the quotation.
const gb=/[\u4e00-\u9fa5！-～￠-￥Α-ΡΣ-Ωα-ρσ-ω‐―‖‥′″‵※℃℅℉№℡Ⅰ-Ⅻⅰ-ⅹ←↑→↓↖↗↘↙∈∏∑∕√∝∞∟∠∣∥∧∨∩∪∫∮∴∵∶∷∽≈≌≒≠≡≤≥≦≧≮≯⊕⊙⊥⊿⋯①-⑩⑴-⒛■□▲△▼▽◆◇○◎●★☆　-〃々-〓〔-〗〝〞㈠-㈩㈱㊣㎎㎏㎜㎝㎞㎡㏄㏎㏑㏒㏕]/u;

// Immutable, ASCII-serialized PDF. Encode user text as hex, never PDF operators.
export function quotePDF(text:string) {
  text=text.normalize("NFC").replace(/\r\n?/g,"\n").replace(/\t/g," ");
  const lines=text.split("\n").flatMap(line=>{
    const out:string[]=[];
    while(line.length>42){
      const space=line.lastIndexOf(" ",42);
      const end=space>20?space:42;
      out.push(line.slice(0,end));
      line=line.slice(end).trimStart();
    }
    return [...out,line];
  });
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>","",
    "<< /Type /Font /Subtype /Type0 /BaseFont /SimSun /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSun /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R >>",
    "<< /Type /FontDescriptor /FontName /SimSun /Flags 6 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  const pages:string[]=[];
  for(let offset=0;offset<lines.length;offset+=35) {
    pages.push((objects.length+1)+" 0 R");
    let stream="0.07 0.24 0.35 rg 48 787 500 3 re f\n";
    lines.slice(offset,offset+35).forEach((s,i)=>{
      const size=offset+i===0?20:/^(合计|Total) /.test(s)?15:11;
      stream+="BT 50 "+(755-i*20)+" Td ";
      let font="",hex="";
      for(const ch of s){
        const byte=latinByte(ch);
        check(byte!==undefined || gb.test(ch),"报价包含无法显示的字符「"+ch+"」，请替换后重试");
        const next=byte===undefined?"/C":"/L";
        if(next!==font){
          if(hex)stream+=font+" "+size+" Tf <"+hex+"> Tj ";
          font=next;
          hex="";
        }
        hex+=(byte??ch.charCodeAt(0)).toString(16).padStart(byte===undefined?4:2,"0");
      }
      if(hex)stream+=font+" "+size+" Tf <"+hex+"> Tj ";
      stream+="ET\n";
    });
    stream+="BT /L 10 Tf 485 36 Td ("+pages.length+" / "+Math.ceil(lines.length/35)+") Tj ET\n";
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /C 3 0 R /L 6 0 R >> >> /Contents "+(objects.length+2)+" 0 R >>",
      "<< /Length "+stream.length+" >>\nstream\n"+stream+"endstream");
  }
  objects[1]="<< /Type /Pages /Count "+pages.length+" /Kids ["+pages.join(" ")+"] >>";
  let pdf="%PDF-1.4\n",xref="0000000000 65535 f\r\n";
  objects.forEach((obj,i)=>{
    xref+=String(pdf.length).padStart(10,"0")+" 00000 n\r\n";
    pdf+=(i+1)+" 0 obj\n"+obj+"\nendobj\n";
  });
  return pdf+"xref\n0 "+(objects.length+1)+"\n"+xref+"trailer\n<< /Size "+(objects.length+1)+" /Root 1 0 R >>\nstartxref\n"+pdf.length+"\n%%EOF\n";
}

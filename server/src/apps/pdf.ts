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

// Helvetica and Helvetica-Bold advances in thousandths of an em, ASCII 32..126.
// Reserve a full em for other glyphs (the CID font uses the default width).
const regular=[
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
  ...Array(10).fill(556),278,278,584,584,584,556,1015,
  667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,
  278,278,278,469,556,333,
  556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,
  334,260,334,584
];
const bold=[
  278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,
  ...Array(10).fill(556),333,333,584,584,584,611,975,
  722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,
  333,278,333,584,556,333,
  556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,
  389,280,389,584
];

function advance(ch:string, heavy:boolean) {
  if(ch==="¥")return 0.556;
  if(ch==="ß")return 0.611;
  if(ch==="€")return 0.556;
  const base=ch.normalize("NFD")[0];
  if(latinByte(ch)!==undefined && /^[a-zA-Z]$/.test(base))ch=base;
  return ((heavy?bold:regular)[ch.charCodeAt(0)-32]??1000)/1000;
}

export function wrap(text:string,width:number,size:number,heavy=false) {
  const lines:string[]=[];
  for(const part of text.normalize("NFC").replace(/\r\n?/g,"\n").replace(/\t/g," ").split("\n")){
    let line="",used=0;
    for(const ch of part){
      const w=advance(ch,heavy)*size;
      if(line && used+w>width){
        lines.push(line);
        line="";
        used=0;
      }
      line+=ch;
      used+=w;
    }
    lines.push(line);
  }
  return lines;
}

export class UnsupportedGlyph extends Error {}

// A4, top-left coordinates in points. Only trusted layout code supplies colors
// and geometry. All user text is hex encoded so streams and offsets stay ASCII.
export class PdfPage {
  stream="";

  rect(x:number,y:number,w:number,h:number,color:string) {
    this.stream+=color+" rg "+x+" "+(842-y-h)+" "+w+" "+h+" re f\n";
  }

  polygon(points:[number,number][],color:string) {
    this.stream+=color+" rg "+points.map(([x,y],i)=>x+" "+(842-y)+(i?" l":" m")).join(" ")+" f\n";
  }

  text(value:string,x:number,y:number,size:number,color:string,heavy=false,right=false,maxWidth=Infinity) {
    const chars=Array.from(value.normalize("NFC"));
    const width=chars.reduce((sum,ch)=>sum+advance(ch,heavy),0);
    const scale=Math.min(1,maxWidth/(width*size));
    if(right)x-=width*size*scale;
    this.stream+="BT "+color+" rg "+color+" RG "+(scale*100)+" Tz "+x+" "+(842-y)+" Td ";
    let font="",hex="";
    const flush=()=>{
      if(hex)this.stream+=font+" "+size+" Tf "+(heavy && font==="/C"?"2 Tr "+(size*0.035)+" w":"0 Tr")+" <"+hex+"> Tj ";
      hex="";
    };
    for(const ch of chars){
      const byte=latinByte(ch);
      if(byte===undefined && !gb.test(ch))throw new UnsupportedGlyph(ch);
      const next=byte===undefined?"/C":heavy?"/B":"/L";
      if(next!==font){
        flush();
        font=next;
      }
      hex+=(byte??ch.charCodeAt(0)).toString(16).padStart(byte===undefined?4:2,"0");
    }
    flush();
    this.stream+="ET\n";
    return x;
  }
}

export function serializePDF(pages:PdfPage[]) {
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>","",
    "<< /Type /Font /Subtype /Type0 /BaseFont /SimSun /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSun /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R >>",
    "<< /Type /FontDescriptor /FontName /SimSun /Flags 6 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  const refs:string[]=[];
  for(const {stream} of pages) {
    refs.push((objects.length+1)+" 0 R");
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /C 3 0 R /L 6 0 R /B 7 0 R >> >> /Contents "+(objects.length+2)+" 0 R >>",
      "<< /Length "+stream.length+" >>\nstream\n"+stream+"endstream");
  }
  objects[1]="<< /Type /Pages /Count "+pages.length+" /Kids ["+refs.join(" ")+"] >>";
  let pdf="%PDF-1.4\n",xref="0000000000 65535 f\r\n";
  objects.forEach((obj,i)=>{
    xref+=String(pdf.length).padStart(10,"0")+" 00000 n\r\n";
    pdf+=(i+1)+" 0 obj\n"+obj+"\nendobj\n";
  });
  return pdf+"xref\n0 "+(objects.length+1)+"\n"+xref+"trailer\n<< /Size "+(objects.length+1)+" /Root 1 0 R >>\nstartxref\n"+pdf.length+"\n%%EOF\n";
}

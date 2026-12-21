// Immutable, ASCII-serialized PDF. Encode user text as hex, never PDF operators.
export function quotePDF(text:string) {
  const lines=text.split("\n").flatMap(line=>line.match(/.{1,42}/gu)??[""]);
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>","",
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R >>",
    "<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const pages:string[]=[];
  for(let offset=0;offset<lines.length;offset+=35) {
    pages.push((objects.length+1)+" 0 R");
    let stream="0.07 0.24 0.35 rg 48 787 500 3 re f\n";
    lines.slice(offset,offset+35).forEach((s,i)=>{
      const size=offset+i===0?20:s.startsWith("合计 ")?15:11;
      stream+="BT 50 "+(755-i*20)+" Td ";
      for(const part of s.match(/[ -~]+|[^ -~]+/g)??[]) {
        const latin=/^[ -~]/.test(part);
        const hex=part.split("").map(ch=>ch.charCodeAt(0).toString(16).padStart(latin?2:4,"0")).join("");
        stream+=(latin?"/L ":"/C ")+size+" Tf <"+hex+"> Tj ";
      }
      stream+="ET\n";
    });
    stream+="BT /L 10 Tf 485 36 Td ("+pages.length+" / "+Math.ceil(lines.length/35)+") Tj ET\n";
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /C 3 0 R /L 6 0 R >> >> /Contents "+(objects.length+2)+" 0 R >>",
      "<< /Length "+stream.length+" >>\nstream\n"+stream+"endstream");
  }
  objects[1]="<< /Type /Pages /Count "+pages.length+" /Kids ["+pages.join(" ")+"] >>";
  let pdf="%PDF-1.4\n",xref="0000000000 65535 f \n";
  objects.forEach((obj,i)=>{
    xref+=String(pdf.length).padStart(10,"0")+" 00000 n \n";
    pdf+=(i+1)+" 0 obj\n"+obj+"\nendobj\n";
  });
  return pdf+"xref\n0 "+(objects.length+1)+"\n"+xref+"trailer\n<< /Size "+(objects.length+1)+" /Root 1 0 R >>\nstartxref\n"+pdf.length+"\n%%EOF\n";
}

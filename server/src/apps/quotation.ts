import type { Quotation } from "./cases";
import { AppError } from "./index";
import { PdfPage, serializePDF, UnsupportedGlyph, wrap } from "./pdf";

function money(cents:bigint) {
  return (cents/100n).toLocaleString("en-US")+"."+(cents%100n).toString().padStart(2,"0");
}

function unitPrice(millionths:bigint) {
  return money(millionths/10000n)+(millionths%10000n).toString().padStart(4,"0").replace(/0+$/,"");
}

export function quoteText(q:Quotation,en:boolean) {
  const body=q.items.map((item,i)=>(i+1)+". "+item.name+"\n    "+money(item.cents)+" x "+
    item.quantity+" x "+item.percent+"% = "+money(item.amount));
  if(en)return ["Quotation","Customer  "+q.customer,...body,"Total CNY "+money(q.total),
    "Rounded per line. 90% means 10% off."].join("\n\n");
  return ["产品报价单","客户信息  "+q.customer,...body,"合计 CNY "+money(q.total),"按行四舍五入到分，成交比例 90% 表示九折。"].join("\n\n");
}

const ink="0.08 0.18 0.26", teal="0 0.42 0.39", muted="0.3 0.4 0.47", rule="0.82 0.88 0.9";
const left=42,right=553,width=right-left;

function header(p:PdfPage,q:Quotation,en:boolean) {
  p.rect(left,48,width,2,ink);
  p.text(en?"P R I C I N G":"Q U O T A T I O N",left,88,9,teal,true);
  p.text(en?"Quotation":"产品报价单",left,127,30,ink,true);
  ["0.83 0.93 0.92","0.38 0.76 0.71",teal].forEach((color,i)=>{
    const x=455+i*24;
    p.polygon([[x,130],[x+32,82],[x+50,82],[x+18,130]],color);
  });

  // Expand long customer details across the banner below the amount. Even
  // 300 full-width characters leave room for a complete first line item.
  const text=q.customer.replace(/\s+/g," ");
  const short=wrap(text,233,14,true);
  const wide=short.length>6;
  const customer=wide?wrap(text,464,10.5):short;
  const height=wide?102+(customer.length-1)*13:78+(customer.length-1)*21;
  p.rect(left,166,width,height,"0.93 0.97 0.96");
  p.rect(left,166,3,height,teal);
  p.text(en?"Customer":"报价客户",64,wide?225:195,10,muted);
  customer.forEach((line,i)=>p.text(line,64,wide?247+i*13:221+i*21,wide?10.5:14,ink,!wide));
  p.text(en?"Quotation total":"报价总额",533,195,10,muted,false,true);
  const amountLeft=p.text(money(q.total),533,222,25,teal,true,true,191);
  p.text("CNY",amountLeft-7,222,11,teal,true,true);
  const y=166+height+52;
  p.text(en?"Line items":"产品明细",left,y,14,ink,true);
  const count=q.items.length;
  p.text(en?"Lines: "+count+"    Total quantity: "+q.quantity:"共 "+count+" 行明细，合计 "+q.quantity+" 件",
    right,y,10,muted,false,true);
  return y+13;
}

function summary(p:PdfPage,q:Quotation,en:boolean,y:number) {
  p.text(en?"Pricing notes":"计价说明",left,y,11,ink,true);
  p.text(en?"80% means 20% off the list price.":"成交比例为目录价的百分比，80% 表示八折。",left,y+23,10,muted);
  p.text(en?"Each line is rounded to the nearest cent.":"每行小计四舍五入到分后，再汇总报价。",left,y+43,10,muted);
  p.text(en?"List total":"目录价合计",316,y,11,ink);
  p.text(money(q.listTotal),right,y,11,ink,false,true);
  p.text(en?"Discount":"优惠金额",316,y+25,11,ink);
  p.text((q.discount?"- ":"")+money(q.discount),right,y+25,11,ink,false,true);
  p.rect(316,y+39,237,1.5,teal);
  p.text(en?"Total":"报价总额",316,y+66,12,teal,true);
  p.text("¥ "+money(q.total),right,y+66,17,teal,true,true,177);
}

function render(q:Quotation,en:boolean) {
  const pages=[new PdfPage()];
  let page=pages[0];
  const headings=en?["No.","Product","Qty","List price","Rate","Unit price","Subtotal"]:
    ["序号","产品名称","数量","目录单价","成交比例","成交单价","小计"];
  // Each column ends before the next begins, even for the maximum permitted prices.
  const columns=[
    {x:51,w:23},{x:82,w:94},{x:220,w:38},{x:303,w:76},
    {x:360,w:50},{x:450,w:83},{x:544,w:87}
  ];
  function row(cells:string[],y:number,heading=false){
    cells.forEach((cell,i)=>{
      const {x,w}=columns[i];
      page.text(cell,x,y,heading?9.5:10.5,heading?"1 1 1":i===0?muted:ink,
        heading || i===1 || i===6,i>1,w);
    });
  }
  function tableHead(y:number){
    page.rect(left,y,width,35,"0.09 0.23 0.31");
    row(headings,y+21,true);
    return y+35;
  }
  let y=tableHead(header(page,q,en));
  q.items.forEach((item,i)=>{
    const names=wrap(item.name,columns[1].w,10.5,true);
    const height=51+(names.length-1)*15;
    // Keep the summary with the last row and leave space for the footer.
    if(y+height+(i===q.items.length-1?112:0)>762){
      page=new PdfPage();
      pages.push(page);
      page.text(en?"Quotation":"产品报价单",left,64,16,ink,true);
      y=tableHead(82);
    }
    row([String(i+1).padStart(2,"0"),names[0],item.quantity,money(item.cents),
      item.percent+"%",unitPrice(item.unit),money(item.amount)],y+29);
    names.slice(1).forEach((name,j)=>page.text(name,columns[1].x,y+44+j*15,10.5,ink,true));
    y+=height;
    page.rect(left,y,width,0.7,rule);
  });
  summary(page,q,en,y+40);
  pages.forEach((p,i)=>{
    p.rect(left,778,width,1,rule);
    p.text(en?"Currency    CNY":"币种   人民币（CNY）",left,802,10,muted);
    p.text(en?"Page "+(i+1)+" of "+pages.length:"第 "+(i+1)+" 页 / 共 "+pages.length+" 页",
      right,802,10,muted,false,true);
  });
  return serializePDF(pages);
}

export function quotePDF(q:Quotation,en:boolean) {
  try {
    return render(q,en);
  } catch(error) {
    if(error instanceof UnsupportedGlyph)throw new AppError("报价包含无法显示的字符「"+error.message+"」，请替换后重试");
    throw error;
  }
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractText } from "unpdf";
import { calculateQuote } from "../src/apps/cases";
import { quotePDF, quoteText } from "../src/apps/quotation";

function read(pdf:string) {
  assert.match(pdf,/^[\x00-\x7f]+$/);
  const offset=Number(pdf.match(/startxref\n(\d+)/)?.[1]);
  assert.equal(pdf.slice(offset,offset+4),"xref");
  return extractText(new TextEncoder().encode(pdf));
}

test("样稿两份报价共用同一份计价结果，PDF 可提取明细、优惠和总额",async()=>{
  for(const [price,list,saving,total,unit] of [
    [100000,"8,000.00","1,200.00","6,800.00","1,600.00"],
    [32000,"2,560.00","384.00","2,176.00","512.00"]
  ] as const){
    const q=calculateQuote("客户",[{id:"a",name:"样品甲",cents:price},{id:"b",name:"样品乙",cents:price*2}],
      [{product:"a",quantity:"2",percent:"100"},{product:"b",quantity:"3",percent:"80"}]);
    const {text,totalPages}=await read(quotePDF(q,false));
    assert.equal(totalPages,1);
    assert.ok(quoteText(q,false).includes("合计 CNY "+total));
    for(const label of ["样品甲","样品乙","80% "+unit,"目录价合计 "+list,"优惠金额 - "+saving,"报价总额 ¥ "+total])
      assert.ok(text[0].includes(label),label);
  }
});

test("英文单价保留分以下精度，逐行舍入后汇总，用户文字不会成为 PDF 操作符",async()=>{
  const q=calculateQuote("Müller ) ET endstream",[{id:"p",name:"Widget",cents:1}],
    ["50","50","33.33"].map(percent=>({product:"p",quantity:"1",percent})));
  assert.equal(q.total,2n);
  assert.equal(q.discount,1n);
  const pdf=quotePDF(q,true);
  assert.ok(!pdf.includes(") ET endstream"));
  const {text}=await read(pdf);
  assert.match(text[0],/Müller \) ET endstream/);
  assert.match(text[0],/50% 0\.005 0\.01/);
  assert.match(text[0],/33\.33% 0\.003333 0\.00/);
  assert.match(text[0],/Total ¥ 0\.02/);
});

test("最长客户和产品、最大数量与金额分页，逐页重绘表头，合计跟随末行",async()=>{
  const q=calculateQuote("客".repeat(300),[{id:"p",name:"钢".repeat(80),cents:10000000000}],
    Array.from({length:30},()=>({product:"p",quantity:"999999",percent:"100"})));
  const {text,totalPages}=await read(quotePDF(q,false));
  assert.ok(totalPages>1);
  text.forEach((page,index)=>{
    assert.match(page,/产品名称.*成交单价.*小计/);
    assert.ok(page.includes("第 "+(index+1)+" 页 / 共 "+totalPages+" 页"));
    assert.ok(page.includes("钢"));
    assert.equal(page.includes("目录价合计"),index===totalPages-1);
  });
  assert.equal(text.join("").match(/钢/g)?.length,2400);
  assert.equal(text.join("").match(/客/g)?.length,301);
  assert.match(text.at(-1)!,/2,999,997,000,000,000\.00/);
});

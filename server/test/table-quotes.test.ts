import {test} from "node:test";
import assert from "node:assert/strict";
import {readQuote,refreshQuote,acceptQuote,quote} from "../src/tables/rates";
import {resolvePaint,validPaint} from "../src/tables/paint";

test("FX service uses a dated reference on failure and preserves its origin in the cache",async()=>{
  const saved=new Map<string,string>(), urls:string[]=[];
  const date=new Date().toISOString().slice(0,10);
  const q=await refreshQuote({getKV:key=>saved.get(key)??null,setKV:(k,v)=>saved.set(k,v)},async url=>{
    urls.push(String(url));
    return urls.length===1 ? new Response(null,{status:503}) : Response.json({amount:1,base:"USD",date,rates:{CNY:6.9}});
  });
  assert.equal(urls.length,2);
  assert.equal(q?.rate,6.9);
  assert.equal(q?.source,"Frankfurter");
  assert.deepEqual(JSON.parse([...saved.values()][0]),q);
  assert.equal(acceptQuote({rate:1,at:Date.now()-8*86400000}),false);
  assert.equal(await readQuote(false,async()=>Response.json({success:true,base:"EUR",timestamp:Date.now()/1000,rates:{CNY:7}})),undefined);
  assert.equal(quote()?.rate,6.9);
  await readQuote(false,async()=>Response.json({success:true,base:"USD",timestamp:Math.floor(Date.now()/1000),rates:{CNY:7}}));
  assert.equal(quote()?.rate,7);
  assert.equal(quote()?.source,"FXRatesAPI");
});

test("row, column and cell colors cascade independently and reject arbitrary CSS",()=>{
  const m={"c/a":{ink:"#ffffff",fill:"#222222"},"r/b":{fill:"#010203"},"s/b/a":{ink:"#778899"}};
  assert.ok(validPaint(m));
  assert.deepEqual(resolvePaint(m,"b","a"),{ink:"#778899",fill:"#010203"});
  assert.deepEqual(resolvePaint(m,"d","a"),m["c/a"]);
  assert.ok(!validPaint({"r/a":{fill:"url(https://invalid.example)"}}));
});

test("alignment cascades independently and only accepts known values",()=>{
  const map={"c/a":{align:"right"},"r/b":{align:"left"},"s/b/a":{ink:"#123456"}} as const;
  assert.ok(validPaint(map));
  assert.equal(resolvePaint(map,"b","a")?.align,"left");
  assert.equal(resolvePaint({...map,"s/b/a":{align:"center"}},"b","a")?.align,"center");
  assert.ok(!validPaint({"c/a":{align:"unset" as "left"}}));
});

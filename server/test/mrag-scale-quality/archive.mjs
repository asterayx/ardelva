// Lossless offline replay. Only the first 1024 floats are used by EmbeddingClient.
// Keep pre-normalization bytes and let the product perform its normal conversion.
import assert from "node:assert/strict";
import {existsSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
import {gzipSync,gunzipSync} from "node:zlib";
import {cache,entry,key,queryText,texts,queries,sha,save} from "./service.mjs";
import {digest} from "./ann.mjs";

const pack=process.argv[2]==="--pack";
assert.deepEqual(process.argv.slice(2),pack?["--pack"]:[]);
const folder=new URL("../../../docs/memory-rag/results/",import.meta.url);
const vectors=new URL("scale-quality-f32.gz",folder);
const responses=new URL("scale-quality-responses.json.gz",folder);
const manifest=new URL("scale-quality-archive.json",folder);
const inputs=[...texts.map(x=>x.text),...queries.map(x=>queryText(x.text))];
assert.equal(new Set(inputs).size,2600);
const inputHash=sha(JSON.stringify(inputs));
function store(path,value) {
  if (!existsSync(path)) save(path,value);
}
if(pack) {
  const raw=Buffer.concat(inputs.map(t=>Buffer.from(entry(t),"base64").subarray(0,4096)));
  assert.equal(raw.length,inputs.length*4096);
  const files=readdirSync(cache).filter(f=>/^(rank|gen)-[0-9a-f]{64}$/.test(f)).sort();
  const records=files.map(f=>{
    const data=JSON.parse(readFileSync(cache+"/"+f,"utf8"));
    if (f.startsWith("gen-")) return [f,data];
    return [f,{results:data.results.map(r=>({index:r.index,score:r.score??r.relevance_score}))}];
  });
  const ranks=files.filter(f=>f.startsWith("rank-")).length;
  assert.equal(ranks,1000);
  const generations=records.length-ranks;
  assert.ok([20,1000].includes(generations));
  const scores=JSON.stringify(records);
  assert.ok(!scores.includes("PRIVATE-"));
  const report=JSON.parse(readFileSync(new URL("scale-quality-live.json",folder),"utf8"));
  assert.equal(generations,report.all.generated);
  const git=report.sha;
  writeFileSync(vectors,gzipSync(raw),{flag:"wx"});
  writeFileSync(responses,gzipSync(scores),{flag:"wx"});
  writeFileSync(manifest,JSON.stringify({git,digest,inputHash,format:"little-endian float32",
    dimensions:1024,vectors:inputs.length,rawSHA256:sha(raw),ranks,generations,responsesSHA256:sha(scores)},null,2)+"\n",{flag:"wx"});
} else {
  const meta=JSON.parse(readFileSync(manifest,"utf8"));
  assert.equal(meta.digest,digest);
  assert.equal(meta.inputHash,inputHash);
  const raw=gunzipSync(readFileSync(vectors),{maxOutputLength:inputs.length*4096});
  const scores=gunzipSync(readFileSync(responses),{maxOutputLength:5_000_000}).toString("utf8");
  assert.equal(sha(raw),meta.rawSHA256);
  assert.equal(sha(scores),meta.responsesSHA256);
  inputs.forEach((text,i)=>{
    const bytes=raw.subarray(i*4096,(i+1)*4096);
    store(key(text),{text,embedding:bytes.toString("base64")});
    assert.ok(Buffer.from(entry(text),"base64").subarray(0,4096).equals(bytes));
  });
  for(const [name,value] of JSON.parse(scores)) {
    assert.match(name,/^(rank|gen)-[0-9a-f]{64}$/);
    store(cache+"/"+name,value);
  }
  console.log(meta.git);
}

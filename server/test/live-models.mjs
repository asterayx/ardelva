// Opt-in integration check. No account, API keys, user data, or tools.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const base = "https://tg.ardelva.ai/v1";
const query = "When does the library open?";
const documents = ["The weather is sunny.", "The library opens at nine in the morning."];
const checks = [
  ["chat/completions", "inkling-2-small", () => ({
    messages: [{role:"user",content:"Return just the number that is the sum of 14 and 23."}], max_tokens: 256, temperature: 0,
  }), r => assert.match(r.choices[0].message.content, /\b37\b/)],
  ["embeddings", "Qwen3-Embedding-8B", () => ({input:[query,...documents]}), r => {
    const [q,a,b] = r.data.map(row => row.embedding);
    assert.ok(q.length && [q,a,b].every(x => x.length === q.length && x.every(Number.isFinite)));
    const dot = (x,y) => x.reduce((s,v,i) => s + v*y[i], 0);
    const sim = x => dot(q,x)/Math.sqrt(dot(x,x)*dot(q,q));
    assert.ok(sim(b)>sim(a));
    return q.length + " dimensions";
  }],
  ["rerank", "Qwen3-Reranker-4B", () => ({query,documents,top_n:2}), r => {
    const rows = r.results ?? r.data;
    assert.equal(rows[0].index,1);
    assert.equal(rows[1].index,0);
  }],
  ["audio/transcriptions", "Qwen3-ASR-1.7B", () => {
    const wav = execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i",
      "flite=text='The library opens at nine in the morning.':voice=slt","-ar","16000","-f","wav","pipe:1"]);
    // ffmpeg cannot seek back to write lengths when piping WAV.
    const data = wav.indexOf("data", 36);
    assert.ok(data >= 36);
    wav.writeUInt32LE(wav.length-8, 4);
    wav.writeUInt32LE(wav.length-data-8, data+4);
    const body = new FormData();
    body.set("file",new Blob([wav],{type:"audio/wav"}),"sample.wav");
    body.set("response_format","json");
    return body;
  }, r => { assert.match(r.text, /library/i); assert.match(r.text,/nine|9/i); return r.text; }],
];
for (const [path,model,make,check] of checks) {
  const start = Date.now();
  try {
    const payload = make();
    const form = payload instanceof FormData;
    if (form) payload.set("model",model);
    const res = await fetch(base+"/"+path, {method:"POST", redirect:"error",signal:AbortSignal.timeout(60000),
      headers: form ? {} : {"content-type":"application/json"}, body:form ? payload : JSON.stringify({model,...payload})});
    if (!res.ok) throw new Error("HTTP "+res.status);
    const detail = check(await res.json());
    console.log(model, "OK", Date.now()-start, "ms", detail ?? "");
  } catch(e) { console.error(model,e.message,e.cause?.code ?? ""); process.exitCode=1; }
}

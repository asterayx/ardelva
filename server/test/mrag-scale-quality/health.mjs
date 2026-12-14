// Probe only the two affected private model APIs. No redirects, credentials,
// remote bodies, trace identifiers or identifiable data in the evidence.
import {baseURL,embedding} from "./service.mjs";
for(const [route,body] of [
  ["embeddings",{model:embedding.model,input:["合成测试 A"],encoding_format:"base64"}],
  ["chat/completions",{model:"inkling-2-small",messages:[{role:"user",content:"合成连通测试。只回复 OK。"}],max_tokens:8,stream:false}],
]){
  const result={at:new Date().toISOString(),route,valid:false};
  try{
    const response=await fetch(baseURL+"/"+route,{method:"POST",redirect:"error",
      signal:AbortSignal.timeout(30000),headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const raw=await response.text();
    result.status=response.status;
    result.tunnel=raw.includes("Cloudflare Tunnel error");
    result.valid=response.ok && (route==="embeddings"?!!JSON.parse(raw).data?.[0]?.embedding:
      typeof JSON.parse(raw).choices?.[0]?.message?.content==="string");
  }catch{}
  console.log(JSON.stringify(result));
  if(!result.valid)process.exitCode=1;
}

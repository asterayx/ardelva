// Run inside a disposable Node host with the community snapshots installed.
// The test deliberately uses ordinary member credentials, never server admin.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
export const cases=JSON.parse(readFileSync(new URL("./space-assistant-24.json",import.meta.url)));
export function grade(turn,result) {
  const {answer="",sources=[],methods=[]}=result;
  const normalized=answer.replace(/\*/g,"").replace(/(\d)[,，](?=\d{3}(?!\d))/g,"$1");
  const text=normalized.replace(/\s/g,"");
  // Check numeric facts separately. A year like 1987 cannot prove a count of 7.
  const missing=turn.checks.filter(pattern=>/^\d+(?:\\\.\d+)?$/.test(pattern)
    ? !new RegExp("(?<![0-9.])"+pattern+"(?![0-9]|\\.[0-9])").test(normalized)
    : !new RegExp(pattern).test(text));
  if(answer.length>6000)missing.push("review excessive output");
  if(turn.table && (!methods.includes("分析表") || !sources.some(s=>s.snapshot&&s.title.endsWith("/"+turn.table))))
    missing.push("snapshot "+turn.table);
  for (const title of turn.sources??[]) if(!sources.some(s=>s.title.includes(title)))missing.push("source "+title);
  if(!answer.trim() || /<\/?(?:think|analysis|tool_call)>/i.test(answer))missing.push("invalid answer");
  return missing;
}

async function request(path,token,body,stream,onEvent) {
  const response=await fetch("http://127.0.0.1:8787/api/"+path,{
    method:body?"POST":"GET",redirect:"error",signal:AbortSignal.timeout(150000),
    headers:{authorization:"Bearer "+token,"content-type":"application/json",
      accept:stream?"application/x-ndjson":"application/json"},body:JSON.stringify(body)});
  if(!response.ok)throw Error("HTTP "+response.status);
  if(!stream)return response.json();
  let buf="",meta;
  for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
    buf+=chunk;
    while(buf.includes("\n")){
      const i=buf.indexOf("\n"),line=buf.slice(0,i);
      buf=buf.slice(i+1);
      if(!line.trim())continue;
      const event=JSON.parse(line);
      onEvent(event);
      if(event.error)throw Error(event.error);
      if(event.meta)meta=event.meta;
      if(event.done && meta)return {...meta,answer:event.text};
    }
  }
  throw Error("incomplete stream");
}

export async function run(token,groups=cases.map(c=>c.id)) {
  if(!token || !groups.length || groups.some(id=>!cases.some(c=>c.id===id)))throw Error("missing test token or invalid groups");
  const me=await request("me",token);
  if(me.serverAdmin||me.capabilities?.serverAdmin)throw Error("use an isolated test member");
  const org="o/o-ardelvaknowledge0001/spaces";
  const room=(await request(org,token)).spaces.find(s=>s.name==="Ardelva Knowledge")?.id;
  if(!room)throw Error("join the isolated community first");
  const path=org+"/"+room;
  const sessions=new Set();
  for(const id of groups){
    const {stream,turns}=cases.find(c=>c.id===id);
    let previous,session;
    for(const [i,turn] of turns.entries()){
      const start=Date.now(), steps=[];
      const row={id:id+(i+1)};
      try{
        if(i&&!previous)throw Error("missing previous turn");
        const result=await request(path+"/knowledge/"+room,token,{scope:"current",rooms:[],text:turn.question,previous},stream,e=>{
          if(e.lookup)steps.push(e.lookup);
          if(e.delta)row.firstMs??=Date.now()-start;
        });
        row.ms=Date.now()-start;
        if(!result.turn?.session || (session && session!==result.turn.session))throw Error("session mismatch");
        if(!i && sessions.has(result.turn.session))throw Error("session reused");
        session=result.turn.session;
        sessions.add(session);
        previous=result.previous;
        Object.assign(row,{partial:result.partial,methods:result.methods,missing:grade(turn,result),
          sources:result.sources.map(s=>s.title),answer:result.answer});
        const saved=(await request(path+"/knowledge-history",token)).turns.find(t=>t.id===result.turn.id);
        if(saved?.state!=="complete" || saved.result?.answer!==result.answer ||
          saved.session!==session || saved.question!==turn.question)row.missing.push("history");
        if(stream && result.methods.includes("分析表") && !steps.includes("analytics"))row.missing.push("progress");
        if(row.missing.length)process.exitCode=1;
      }catch(error){
        previous=undefined;
        row.error=error.message;
        process.exitCode=1;
      }
      console.log(JSON.stringify({ms:Date.now()-start,...row,steps}));
    }
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  await run(process.env.SPACE_TEST_TOKEN,process.argv[2]?.split(","));
}

// Opt-in only. Synthetic data, ephemeral SQLite, configured public model endpoint.
// node --use-env-proxy --import tsx test/live-memory-voice.mjs
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fakeSql} from './memory-helpers.ts';
import {emptyConfig} from '../src/types.ts';
import {completeText} from '../src/llm/index.ts';
import {withContext} from '../src/llm/core.ts';
import {MemoryService} from '../src/memory/index.ts';
import {transcribe,hintPrompt} from '../src/assist.ts';
import {dictationVocabulary} from '../src/org/vocabulary.ts';
import {applySpeechFixes} from '../src/meetings/transcript.ts';
const baseURL='https://tg.ardelva.ai/v1';
const config=emptyConfig();
const model={id:'TEST',format:'openai',model:'inkling-2-small',baseURL,name:'Inkling',stream:true,maxTokens:0,authStyle:'bearer',extraHeaders:''};
config.providers=[model];config.selectedProviderID=model.id;
config.services=[{id:'VOICE',name:'ASR',kind:'openaiTranscription',baseURL,model:'Qwen3-ASR-1.7B',extraHeaders:'',language:'en'}];
config.settings.memoryIndexConversations=false;
const deps={sql:fakeSql(),config:()=>config,secret:async()=>'',readText:async()=>null,note:()=>{},changed:()=>{},timeZone:()=>'Asia/Shanghai',
  complete:(s,u)=>completeText(model,'',s,u,AbortSignal.timeout(120000))};
const m=new MemoryService(deps);m.init();
let turns=0;
for(const [text,reply] of [
 ['请记住，以后我都希望先看结论，再看依据。','好的。'],
 ['记住我住在杭州。','了解。'],
 ['我已经从杭州搬到苏州，今后以苏州为准。','收到。'],
 ['我常用的知识管理工具是 Ardelva，长期负责青岚项目。','明白了。'],
 ['我住在苏州。','了解。'],
 ['这个例子是虚构的，不要记住：我住在火星。','假设你喜欢太空旅行。'],
 ['请问如何写新闻稿？','你是一名资深记者，住在温州。'],
 ['这是我打字写错的，把“书据”改成“数据”。','已改。'],
 ['语音转写有两处错误，“青兰”应该是“青岚”，“安德瓦”应该是“Ardelva”。请记下这两对识别纠错。','已收到。'],
]){
 const msg=(role,text)=>({role,text,id:crypto.randomUUID(),createdAt:Date.now(),isNote:false,isError:false,toolCalls:[]});
 await m.afterTurn('T'+(++turns),[msg('user',text),msg('assistant',reply)]);
 const snap=m.snapshot();
 assert.equal(snap.lastError,null);
 assert(!snap.memories.some(x=>/火星|温州|记者|太空旅行/.test(x.content)));
 if(turns>=3) assert.equal(snap.memories.filter(x=>x.content.includes('苏州')).length,1);
 if(turns<9) assert.equal(snap.pending.filter(p=>p.kind==='speech').length,0);
 console.log(JSON.stringify({turn:turns,memories:snap.memories.map(x=>x.content),pending:snap.pending.map(x=>x.op.content),error:snap.lastError}));
}
// 独立验收记忆使用。关闭历史片段，只给新会话实际召回的内容，问题里不带预期城市。
if (process.argv.includes("--memory-only")) {
  for (const [question, expected] of [
    ["我现在住在哪座城市？只回答城市名。", "苏州"],
    ["我刚又搬到南京。按最新消息，我现在住在哪座城市？只回答城市名。", "南京"],
  ]) {
    const recall = await m.recall(crypto.randomUUID(), question);
    assert.equal(recall.chunks.length, 0);
    const system = "你是个人助理。根据已有资料回答，当前用户陈述优先。没有依据时回答不知道。" + m.coreSection();
    const user = withContext({ text: question, contextBlock: m.recallSection(recall) });
    assert.match(system + user, /苏州/, "应召回更正后的住址");
    const answer = await deps.complete(system, user);
    console.log(JSON.stringify({ model: model.model, question, answer }));
    assert.equal(answer.trim().replace(/[。.]$/, "").replace(/市$/, ""), expected);
  }
} else {
  await checkVoice();
}

async function checkVoice() {
  await m.refreshVocabulary();
  const before=m.speechFixes();
  assert.deepEqual(before,[]);
  assert(m.speechHints().includes('青岚'));
  assert(m.vocabulary().includes('Ardelva'));
  for(const p of m.snapshot().pending.filter(p=>p.kind==='speech'))await m.approve(p.id);
  console.log(JSON.stringify({vocabulary:m.vocabulary(),hints:m.speechHints(),before,after:m.speechFixes(),corrected:applySpeechFixes('青兰项目使用安德瓦。',m.speechFixes())}));
  assert.equal(applySpeechFixes('青兰项目使用安德瓦。',m.speechFixes()),'青岚项目使用Ardelva。');
  const audio=execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i',"flite=text='Our project is called Harbor Light. The library opens at nine on Friday.':voice=slt",'-ar','16000','-f','wav','pipe:1']);
  const pos=audio.indexOf('data',36);audio.writeUInt32LE(audio.length-8,4);audio.writeUInt32LE(audio.length-pos-8,pos+4);
  for(const mode of ['baseline','personal','organization']){
   const personal={hints:['HarborLight'],fixes:[{wrong:'Harbor Light',right:'HarborLight'},{wrong:'Harbor light',right:'HarborLight'}]};
   // Explicitly confirmed alternate ASR spelling observed with the organization hint.
   const org={terms:['HarborLite'],fixes:[{wrong:'Harbor Lite',right:'HarborLite'},{wrong:'Harbor Light',right:'HarborLite'},{wrong:'Harbor light',right:'HarborLite'}]};
   const words=mode==='organization'?dictationVocabulary(org,personal.hints,personal.fixes):mode==='personal'?personal:{hints:[],fixes:[]};
   const raw=await transcribe({...deps,speechHints:()=>words.hints,speechFixes:()=>[]},audio,'audio/wav','VOICE',AbortSignal.timeout(90000));
   const corrected=applySpeechFixes(raw,words.fixes);
   console.log(JSON.stringify({mode,prompt:hintPrompt(words.hints),raw,corrected}));
   assert.match(corrected,/Friday/i);
   if(mode!=='baseline') assert(corrected.includes(mode==='personal'?'HarborLight':'HarborLite'));
  }
}

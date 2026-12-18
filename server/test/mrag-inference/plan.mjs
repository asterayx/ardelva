// Offline only: no HTTP client, endpoint, credentials, or model adapter.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const stages = [
  {phase:'baseline', concurrency:1, retrievalTargetMs:150},
  {phase:'normal', concurrency:10, retrievalTargetMs:150},
  {phase:'peak', concurrency:20, retrievalTargetMs:300},
  {phase:'burst', concurrency:50, retrievalTargetMs:1000},
  {phase:'recovery', concurrency:10, retrievalTargetMs:150},
];
export const scenarios = {
  embedding:['embedding'], rerank:['rerank'], llm:['llm'], asr:['asr'],
  serial:['embedding','rerank'], mixed:['embedding','rerank','llm'],
};
export function buildPlan() {
  const bytes=readFileSync(new URL('../mrag-live/synthetic.json',import.meta.url));
  const corpus=JSON.parse(bytes);
  if (corpus.length!==50 || corpus.some(pair=>pair.length!==2 || pair.some(
    row=>['content','query','answer'].some(key=>typeof row[key]!=='string' || !row[key])))) {
    throw new Error('Unexpected synthetic corpus');
  }
  const cells=[];
  for (const route of ['A','B','C','D']) {
    for (const [scenario,operations] of Object.entries(scenarios)) {
      for (const stage of stages) cells.push({route,scenario,...stage,
        samples:100,batches:100/stage.concurrency,modelCalls:100*operations.length,
        operations,ready:false});
    }
  }
  return {schema:'inference-plan-v1',mode:'offline-plan',liveAuthorized:false,
    fixture:'server/test/mrag-live/synthetic.json',
    fixtureSha256:createHash('sha256').update(bytes).digest('hex'),
    fixtureUsers:50,fixtureQuestions:100,
    sequencing:'Each route/scenario independently: baseline, normal, peak, burst, immediate recovery.',
    inputMapping:'Within each stage: user=index%50; question=floor(index/50); index=0..99.',
    mixedMeaning:'Concurrent workflows; embedding then rerank then LLM per workflow. Not three independent concurrency ceilings.',
    cells, totals:{cells:cells.length,workflows:cells.length*100,
      modelCalls:cells.reduce((sum,row)=>sum+row.modelCalls,0)},
    controls:{routes:['A','B','C','D'],profiles:['json-1KiB','json-32KiB','sse-8x256B'],
      stages:stages.map(({phase,concurrency})=>({phase,concurrency,samples:100})),
      requests:4*3*5*100,modelCalls:0,ready:false},
    comparisonE:'Existing Demo archive only; no new Demo calls in this plan.',
    prerequisites:['SSH audit','business baseline and stop thresholds','ASR speech fixture and gold transcript',
      'frozen request adapters and quality checks','reviewed monitoring and fixed-response endpoint',
      'explicit user authorization: 可以开始压测'],
    excludes:['warmup','extra repetitions','quality regression','new E run','long-context variants'],
    warning:'Counts are estimates, not executed requests. No real-model runner is included.'};
}
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  if (process.argv.length!==2) throw new Error('Offline plan accepts no flags or endpoints');
  console.log(JSON.stringify(buildPlan(),null,2));
}

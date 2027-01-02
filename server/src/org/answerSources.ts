import type {KnowledgeAnswer,KnowledgeContext} from "./knowledgeHistoryTypes";

type Ref=KnowledgeAnswer["sources"][number];

// Presentation only. Never use this shortlist for authorization, revocation,
// or as the model's evidence. Those always require the full dependency set.
export function answerSources(question:string,answer:string,current:Ref[],opened:Set<string>,
                              previous?:KnowledgeContext) {
  const terms=(question+" "+answer.slice(0,2000)).toLowerCase();
  // Slugs often use hyphens for spaces or colons. Match whole numeric
  // ratios (including a plural suffix) without treating 11:10 as 1:1.
  const phrases=terms.replace(/[-_]/g," ");
  const ratios=new Set(Array.from(terms.matchAll(/(?<!\d)(\d+)[:：-](\d+)s?(?!\d)/g),
    ([,a,b])=>a+"-"+b));
  const byId=new Map(current.map(s=>[s.id,s]));
  const follow=/刚才|上一?轮|第一轮|前一|上面|上述|这两|其中|沿用|改成|整理|回到|previous|earlier|those|same\b/i.test(question);
  const round=/第一轮|first (question|round)/i.test(question)?previous?.turns.find(t=>t.round===1):previous?.turns.at(-1);
  const carried=new Set(follow?round?.citations:[]);
  // Listing a table may create a hidden dependency. Only carry ids that
  // appeared as visible citations, with their original version proof.
  for(const s of previous?.sources??[])if(carried.has(s.id)&&!byId.has(s.id))byId.set(s.id,s);
  const score=(s:Ref)=>{
    const name=s.title.split("/").at(-1)!.replace(/\.md$/i,"").toLowerCase();
    const named=(name.length>=4 && (terms.includes(name) || phrases.includes(name.replace(/[-_]/g," ")))) ||
      ratios.has(name.replace(/s$/,""));
    return Number(opened.has(s.id))*8+Number(named)*4+Number(carried.has(s.id))*2;
  };
  return [...byId.values()].sort((a,b)=>score(b)-score(a)).slice(0,6);
}

// Device-only retrieval. Match titles and short windows independently, keeping
// at most two matching passages per document so one long note cannot crowd out other sources.
export function localTerms(question:string) {
  const terms=new Set<string>();
  const cleaned=question.toLowerCase().replace(/(?:个人)?知识库|笔记|搜索|检索|查找|请使用|依据|当前|原文|编号|文档|note_search|search_memory|documents/g," ");
  for(const [word] of cleaned.matchAll(/[\p{Script=Han}]+|[\p{Letter}\d_-]{2,}/gu)) {
    if(!/\p{Script=Han}/u.test(word))terms.add(word);
    else for(let i=1;i<word.length;i++)terms.add(word.slice(i-1,i+1));
  }
  // Expand common bilingual concepts locally, without shipping a vault to an embedding service.
  const exact=[...terms].slice(0,40);
  const related=["预算 budget","采购 procurement","费用 cost","审计 audit","收入 revenue","合同 contract","库存 inventory","交付 delivery","发票 invoice","利润 profit","风险 risk","审批 approval","销售 sales","招聘 recruitment","市场 marketing"];
  for(const pair of related){
    const [zh,en]=pair.split(" ");
    if(exact.includes(zh))exact.push(en);
    else if(exact.includes(en))exact.push(zh);
  }
  return exact;
}

export function localHits(rows:Iterable<{path:string;content:string}>,terms:string[]) {
  const hits:{path:string;text:string;score:number}[]=[];
  for(const {path,content} of rows) {
    const title=path.toLowerCase().split("/").pop()!.replace(/\.md$/,"");
    const boost=terms.filter(w=>title.includes(w)).length*3;
    let best=0, text="",offset=0;
    for(let start=0;start<content.length;start+=1200){
      const window=content.slice(start,start+1500),lower=window.toLowerCase();
      const score=boost+terms.filter(w=>lower.includes(w)).length;
      if(score>best){best=score;text=window;offset=start}
    }
    if(!best)continue;
    const lower=text.toLowerCase();
    const missing=terms.filter(w=>!lower.includes(w));
    let extra="",bonus=0,earlier=false;
    if(missing.length)for(let start=0;start<content.length;start+=1200){
      if(Math.abs(start-offset)<1500)continue;
      const window=content.slice(start,start+1500),other=window.toLowerCase();
      const score=missing.filter(w=>other.includes(w)).length;
      if(score>bonus){bonus=score;extra=window;earlier=start<offset}
    }
    if(extra) text=(earlier?[extra,text]:[text,extra]).join("\n[…]\n");
    hits.push({path,text,score:best+bonus});
  }
  hits.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
  return hits.slice(0,16).map(({path,text})=>({path,text}));
}

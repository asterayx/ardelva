// Device-only retrieval. Match titles and short windows independently, keeping
// one passage per document so one long note cannot crowd out other sources.
export function localTerms(question:string) {
  const terms=new Set<string>();
  const cleaned=question.toLowerCase().replace(/(?:个人)?知识库|笔记|搜索|检索|查找|请使用|依据|当前|原文|编号|文档|note_search|search_memory|documents/g," ");
  for(const [word] of cleaned.matchAll(/[\p{Script=Han}]+|[\p{Letter}\d_-]{2,}/gu)) {
    if(!/\p{Script=Han}/u.test(word))terms.add(word);
    else for(let i=1;i<word.length;i++)terms.add(word.slice(i-1,i+1));
  }
  return [...terms].slice(0,40);
}

export function localHits(rows:Iterable<{path:string;content:string}>,terms:string[]) {
  const hits:{path:string;text:string;score:number}[]=[];
  for(const {path,content} of rows) {
    const title=path.toLowerCase().split("/").pop()!.replace(/\.md$/,"");
    const boost=terms.filter(w=>title.includes(w)).length*3;
    let best=0, text="";
    for(let start=0;start<content.length;start+=1200){
      const window=content.slice(start,start+1500),lower=window.toLowerCase();
      const score=boost+terms.filter(w=>lower.includes(w)).length;
      if(score>best){best=score;text=window}
    }
    if(best)hits.push({path,text,score:best});
  }
  hits.sort((a,b)=>b.score-a.score);
  return hits.slice(0,6).map(({path,text})=>({path,text}));
}

// Coordinates are projected from IDs only at display/export time. Never change
// a stored value or use a covered neighbour as a replacement for the anchor.
export type Merge = {rows:string[];columns:string[]};
export type Rectangle = {top:number;bottom:number;left:number;right:number};
export const mergeBudget=20000;

export function validMerges(merges:Merge[]):boolean {
  if(!Array.isArray(merges)||merges.length>mergeBudget/2)return false;
  const seen=new Set<string>();
  for(const m of merges){
    if(!m||!Array.isArray(m.rows)||!Array.isArray(m.columns))return false;
    const n=m.rows.length*m.columns.length;
    if(n<2||seen.size+n>mergeBudget||!m.rows.every(id=>typeof id==="string"&&/^r[a-z0-9]{9}$/.test(id))||
       !m.columns.every(id=>typeof id==="string"&&/^c[a-z0-9]{6}$/.test(id)))return false;
    for(const r of m.rows)for(const c of m.columns){
      const key=r+"/"+c;
      if(seen.has(key))return false;
      seen.add(key);
    }
  }
  return true;
}

type Item={id:string};
export function projectMerges(merges:Merge[]|undefined,rows:Item[],columns:Item[]):Rectangle[]{
  if(!merges?.length)return [];
  const y=new Map(rows.map((r,i)=>[r.id,i])),x=new Map(columns.map((c,i)=>[c.id,i]));
  const result:Rectangle[]=[];
  for(const m of merges){
    const top=y.get(m.rows[0]),left=x.get(m.columns[0]);
    if(top===undefined||left===undefined)continue;
    if(m.rows.every((id,i)=>y.get(id)===top+i)&&m.columns.every((id,i)=>x.get(id)===left+i))
      result.push({top,left,bottom:top+m.rows.length-1,right:left+m.columns.length-1});
  }
  return result;
}

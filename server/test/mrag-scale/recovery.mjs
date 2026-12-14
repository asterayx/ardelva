// Only for the isolated round-robin fixture. Each room is filled evenly,
// and ShardCoordinator needs a short terminal page, even on exact multiples.
// A query can issue at most 10 initial + 200 * 2 page + 10 final shard RPCs.
// Three concurrent page streams keep vector payloads in flight bounded.
// Never allocate a full-sized room's ~195 MiB of vectors in the request.
export function coldRecovery(row,pageSize,rooms) {
  const disabled=async()=>false;
  if(!row || row.owner!==-1 || row.total!==row.cursor ||
     !Number.isSafeInteger(row.total) || row.total<=0 || row.total>50000 ||
     rooms.length!==10 || row.total%(10*rooms.length)!==0 ||
     !Number.isSafeInteger(pageSize) || pageSize<=0 || pageSize>256)return disabled;
  const pages=1+Math.floor(row.total/rooms.length/pageSize);
  if(pages>20)return disabled;
  const claimed=new Set(),waiting=[];
  let active=0, stopped=false;
  return async (room,verify,advance)=>{
    if(stopped || !rooms.includes(room) || claimed.has(room))return false;
    claimed.add(room);
    if(active<3)active++;
    else await new Promise(resolve=>waiting.push(resolve));
    try {
      for(let i=0;i<pages && !stopped;i++){
        verify();
        const ready=await advance();
        verify();
        if(ready===true)return !stopped;
      }
      stopped=true;
      return false;
    }catch(error){
      stopped=true;
      throw error;
    }finally{
      if(waiting.length)waiting.shift()();
      else active--;
    }
  };
}

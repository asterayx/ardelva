// Spread synchronous knowledge and SQLite work at the start of a burst
// across event-loop turns. Do not serialize remote AI calls. The host verifies the
// caller before admission and rechecks access when the wait ends.
export function knowledgeQueue(limit=256) {
  const waiting=new Set();
  let tick;
  function next(){
    tick=undefined;
    const admit=waiting.values().next().value;
    if(!admit)return;
    admit();
    if(waiting.size)tick=setImmediate(next);
  }
  return signal=>{
    signal.throwIfAborted();
    if(waiting.size>=limit)return false;
    return new Promise((resolve,reject)=>{
      const abort=()=>{
        waiting.delete(admit);
        reject(signal.reason);
      };
      const admit=()=>{
        waiting.delete(admit);
        signal.removeEventListener("abort",abort);
        resolve(true);
      };
      waiting.add(admit);
      signal.addEventListener("abort",abort,{once:true});
      tick??=setImmediate(next);
    });
  };
}

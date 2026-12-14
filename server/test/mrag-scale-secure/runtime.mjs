// Node 24 only. Load the production Org class with a local DurableObject base.
// No providers, secrets or network are used. Keep Cloudflare runtime tests separate.
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

const hooks=registerHooks({
  resolve(specifier, context, next) {
    return specifier==="cloudflare:workers" ? {
      url:"data:text/javascript,export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}}",
      shortCircuit:true
    } : next(specifier,context);
  }
});
export const {Org}=await import("../../src/org/org.ts");
hooks.deregister();

// The SQLite cursor exposes exactly the fields consumed by this scenario.
// Cache statements, not rows or authorization decisions.
export function storage(){
  const db=new DatabaseSync(":memory:");
  const cache=new Map();
  const exec=(query,...args)=>{
    if(!args.length && (/^\s*CREATE\b/i.test(query)||/;\s*\w+/i.test(query))){
      db.exec(query);
      query="SELECT 1 WHERE 0";
    }
    let st=cache.get(query);
    if(!st) {
      st=db.prepare(query);
      st.setReturnArrays(false);
      cache.set(query,st);
    }
    const bindings=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):typeof v==="boolean"?Number(v):v??null);
    const rows=st.all(...bindings);
    for(const row of rows){
      if(row.vector instanceof Uint8Array)row.vector=row.vector.slice().buffer;
    }
    return {toArray:()=>rows,one:()=>{assert.equal(rows.length,1);return rows[0]},
      [Symbol.iterator]:()=>rows[Symbol.iterator]()};
  };
  return {
    sql:{exec},
    transactionSync(fn){
      db.exec("SAVEPOINT op");
      try { const result=fn(); db.exec("RELEASE op"); return result; }
      catch(e){db.exec("ROLLBACK TO op; RELEASE op");throw e}
    },
    getAlarm:async()=>null,setAlarm:async()=>{},close:()=>db.close()
  };
}

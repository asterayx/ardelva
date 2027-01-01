import { DurableObject } from "../platform/objects";
import { ShardState, shardName, type Stamp, type Ticket, type PageRow } from "./shardState";

// Only server-held namespace bindings can call these methods.
export class RetrievalShard extends DurableObject<{SHARDS:DurableObjectNamespace}> {
  private partition?:ShardState;
  private bind(s:Stamp){
    // A remotely delivered DO id may not retain its original name.
    // Derive it from the claimed scope and authenticate against this DO.
    if(!this.partition){
      const name=shardName(s.owner,s.room);
      if(!this.ctx.id.equals(this.env.SHARDS.idFromName(name)))throw Error("invalid partition");
      this.partition=new ShardState(name);
    }
    return this.partition;
  }
  progress(stamp:Stamp){return this.bind(stamp).progress(stamp);}
  append(stamp:Stamp,after:number,rows:PageRow[],last:boolean){return this.bind(stamp).append(stamp,after,rows,last);}
  // Separate RPC for an opt-in caller. An existing partial, expired or
  // mismatched snapshot must never be mistaken for an empty instance.
  searchOrCold(ticket:Ticket){
    const first=!this.partition;
    const value=this.search(ticket);
    if(first && !value){
      const {request,subject,owner,room,model,generation}=ticket;
      return {cold:true as const,request,subject,stamp:{owner,room,model,generation}};
    }
    return value;
  }
  search(ticket:Ticket){return this.bind(ticket).search(ticket);}
}

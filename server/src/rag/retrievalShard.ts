import { DurableObject } from "cloudflare:workers";
import { ShardState, type Stamp, type Ticket, type PageRow } from "./shardState";

// Only server-held namespace bindings can call these methods.
export class RetrievalShard extends DurableObject {
  private partition = new ShardState(this.ctx.id.name ?? "");
  progress(stamp:Stamp){return this.partition.progress(stamp);}
  append(stamp:Stamp,after:number,rows:PageRow[],last:boolean){return this.partition.append(stamp,after,rows,last);}
  search(ticket:Ticket){return this.partition.search(ticket);}
}

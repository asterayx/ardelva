// Node side of src/platform/objects.ts. No mutation of global Request/Response.
export const runtime = "node";
export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
export function forward(url, init) {
  return new Request(url, {...init, duplex:"half"});
}

// Authentication runs before ws.handleUpgrade. A private response marker
// carries the accepted connection back through the shared fetch chain.
const upgrades = new WeakMap();
export function upgrade(client) {
  const response = new Response(null,{status:204});
  upgrades.set(response,client);
  return response;
}
export function accepted(response) { return upgrades.get(response); }

class Endpoint extends EventTarget {
  #wire;
  #queue = [];
  #attachment;
  #closed = false;
  get readyState() { return this.#closed ? 3 : this.#wire?.readyState ?? 1; }
  serializeAttachment(value) { this.#attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.#attachment); }
  accept() {}
  send(data) {
    if (this.#closed) return;
    if (!this.#wire) { this.#queue.push(data); return; }
    if (this.#wire.bufferedAmount > 8 * 1024 * 1024) return this.close(1013,"Slow consumer");
    this.#wire.send(data);
  }
  close(code=1000, reason="") {
    if (this.#wire) this.#wire.close(code,reason);
    else this.finish();
  }
  finish() {
    if (this.#closed) return;
    this.#closed = true;
    this.dispatchEvent(new Event("close"));
  }
  attach(wire) {
    this.#wire = wire;
    wire.binaryType = "arraybuffer";
    wire.on("message",(data,binary) => this.dispatchEvent(new MessageEvent("message",{
      data: binary ? data : data.toString()
    })));
    wire.on("error",() => this.dispatchEvent(new Event("error")));
    wire.on("close",() => this.finish());
    if (this.#closed) return wire.close();
    for (const msg of this.#queue) this.send(msg);
    this.#queue.length = 0;
  }
}
export function socketPair() {
  const endpoint = new Endpoint();
  return [endpoint,endpoint];
}

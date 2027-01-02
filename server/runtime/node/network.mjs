import { lookup } from "node:dns";
import { connect as tcp, isIP } from "node:net";
import { connect as tls } from "node:tls";
import { Duplex } from "node:stream";
import { Agent, buildConnector, setGlobalDispatcher } from "undici";
import { WebSocket } from "ws";
import { assertPublicHost, assertPublicURL, configureNetGuard, isPrivateHostAllowed } from "../../src/netguard.ts";

// Re-check the addresses supplied to the actual socket, not just the
// preflight DNS result. Keep Host and TLS verification on the original name.
function guardedLookup(host,options,callback) {
  lookup(host,{...options,all:true},(err,rows)=>{
    if (err) return callback(err);
    try {
      if (!isPrivateHostAllowed(host)) for (const row of rows) assertPublicHost(row.address);
      if (!rows.length) throw Error("Host not found");
    } catch (error) { return callback(error); }
    if (options.all) callback(null,rows);
    else callback(null,rows[0].address,rows[0].family);
  });
}
export function installNetwork(env) {
  configureNetGuard(env,host=>new Promise((resolve,reject)=>{
    guardedLookup(host,{all:true},(err,rows)=>err?reject(err):resolve(rows.map(r=>r.address)));
  }));
  // Offer HTTP/2 in the TLS handshake: APNs accepts nothing else, and
  // undici only offers HTTP/1.1 unless both the connector and the Agent ask.
  const dial = buildConnector({lookup:guardedLookup,allowH2:true});
  setGlobalDispatcher(new Agent({allowH2:true,connect(options,cb){
    try { assertPublicHost(options.hostname); }
    catch (err) { cb(err); return; }
    return dial(options,cb);
  }}));
}

export function connect({hostname,port},{secureTransport}) {
  assertPublicHost(hostname);
  const opts = {host:hostname,port,lookup:guardedLookup,servername:isIP(hostname)?undefined:hostname};
  function wrap(socket,plain) {
    socket.setTimeout(120_000,()=>socket.destroy(new Error("Mail connection timed out")));
    const streams = Duplex.toWeb(socket);
    return {...streams,close:()=>socket.destroy(),startTls:plain ? ()=>{
      // Neither reader nor writer is locked at the STARTTLS transition.
      socket.pause();
      socket.removeAllListeners("data");
      return wrap(tls({socket,servername:opts.servername,host:hostname}),false);
    } : undefined};
  }
  if (secureTransport==="on") return wrap(tls(opts),false);
  if (secureTransport==="starttls") return wrap(tcp(opts),true);
  throw Error("Mail requires TLS");
}

export async function speechFetch(input,{headers}) {
  const url = assertPublicURL(input);
  url.protocol = url.protocol==="https:"?"wss:":"ws:";
  headers.delete("upgrade");
  return new Promise((resolve,reject)=>{
    const socket = new WebSocket(url,{headers:Object.fromEntries(headers),lookup:guardedLookup,
      handshakeTimeout:15000,followRedirects:false});
    socket.binaryType="arraybuffer";
    socket.on("error",reject);
    socket.once("open",()=>{
      // A provider may append session.created to its HTTP 101 packet.
      // ws reads that packet on nextTick, before the async relay has a
      // chance to subscribe. Resume only after it accepts and subscribes.
      socket.pause();
      socket.accept=()=>setImmediate(()=>socket.resume());
      resolve({webSocket:socket});
    });
  });
}

import http from 'node:http';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

export function createTelemetry({TELEMETRY_SOCKET:socketPath, TELEMETRY_LAYOUT:layout}) {
  if (!socketPath) return () => new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
  if (!socketPath.startsWith('/')) throw Error('Invalid TELEMETRY_SOCKET');
  const groups = layout ? JSON.parse(layout) : [];
  if (!Array.isArray(groups) || groups.some(g => !g || typeof g.title !== 'string' ||
      !Array.isArray(g.metrics) || !g.metrics.every(m => typeof m.key === 'string') ||
      (g.health != null && !Array.isArray(g.health)))) throw Error('Invalid TELEMETRY_LAYOUT');
  const page = readFileSync(new URL('./dashboard.html',import.meta.url),'utf8')
    .replace('/*GROUPS*/[]', () => JSON.stringify(groups).replaceAll('<','\\u003c'));
  const hash = s => "'sha256-"+createHash('sha256').update(s).digest('base64')+"'";
  const script = hash(page.match(/<script>([\s\S]*?)<\/script>/)[1]);
  const style = hash(page.match(/<style>([\s\S]*?)<\/style>/)[1]);
  const policy = "default-src 'none'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src "+script+"; style-src "+style;
  const html = 'text/html; charset=utf-8';
  function reply(status, body, type='text/plain; charset=utf-8', extra={}) {
    return new Response(body,{status,headers:{
      'Content-Type':type,'Cache-Control':'private, no-store, max-age=0, no-transform',
      'CDN-Cache-Control':'no-store','Cloudflare-CDN-Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','Vary':'*','Content-Security-Policy':policy,'X-Frame-Options':'DENY',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin', ...extra
    }});
  }
  function history(seconds,signal) {
    return new Promise((resolve,reject)=>{
      // A fixed Unix socket and a fixed path. No incoming headers or cookies cross this boundary.
      const r=http.get({socketPath,path:'/history?'+seconds,
        headers:{host:'127.0.0.1'},agent:false,signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])},res=>{
        if(res.statusCode!==200 || !res.headers['content-type']?.startsWith('application/json')){
          res.destroy();reject(Error('monitor'));return;
        }
        let size=0;
        const chunks=[];
        res.on('error',reject);
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>4*1024*1024){res.destroy(Error('limit'));return;}
          chunks.push(chunk);
        });
        res.on('end',()=>resolve(Buffer.concat(chunks)));
      });
      r.on('error',reject);
    });
  }
  return async function telemetry(request,env,gateway){
    const u=new URL(request.url);
    const isPage=u.pathname==='/telemetry/' || u.pathname==='/telemetry';
    const denied=status=>isPage ?
      reply(status,'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Ardelva</title><p>'+(status===401?'请先登录 Ardelva，再返回此页。':'此页面仅供服务器管理员访问。')+'</p><a href="/">返回 Ardelva</a>',html):
      reply(status,'{"error":"access denied"}','application/json');
    if(!isPage && u.pathname!=='/telemetry/history')return reply(404,'Not Found');
    if(!['GET','HEAD'].includes(request.method))return reply(405,'Method Not Allowed',undefined,{Allow:'GET, HEAD'});
    if(request.headers.get('origin') && request.headers.get('origin')!==u.origin)return denied(403);
    const range=u.search.match(/^\?(?:seconds=)?(900|3600|21600|86400|604800)$/);
    if(u.search && (isPage || !range))return reply(400,'Invalid query');
    const h=new Headers();
    for(const k of ['cookie','authorization','origin','x-ardelva-user','cf-connecting-ip','x-forwarded-for','x-real-ip']){
      const v=request.headers.get(k);
      if(v)h.set(k,v);
    }
    if(!h.has('cookie')&&!h.has('authorization'))return denied(401);
    if(h.has('authorization')&&!/^Bearer [^\s]+$/.test(h.get('authorization')))return denied(401);
    try {
      const check = new Request(new URL('/api/me',u),{headers:h,signal:request.signal});
      const auth=await gateway.fetch(check,env);
      if(auth.status===401 || auth.status===403)return denied(auth.status);
      if(auth.status!==200) return reply(503,'Authentication unavailable');
      if((await auth.json()).serverAdmin!==true)return denied(403);
      if(u.pathname==='/telemetry')return reply(307,null,html,{Location:'/telemetry/'});
      if(isPage)return reply(200,page,html);
      const rows=JSON.parse(await history(range?.[1]??'900',request.signal));
      if (!Array.isArray(rows) || rows.length>4096 || rows.some(row=>
        !Array.isArray(row) || row.length!==2 || !Number.isFinite(row[0]) ||
        !row[1] || typeof row[1]!=='object' || Array.isArray(row[1]) ||
        Object.entries(row[1]).some(([key,v])=> !/^[a-zA-Z0-9_.:-]{1,100}$/.test(key) ||
          (v!==null && !Number.isFinite(v))))) throw Error('Invalid sample');
      return reply(200,JSON.stringify(rows),'application/json');
    } catch {
      return reply(503,'Service unavailable');
    }
  };
}

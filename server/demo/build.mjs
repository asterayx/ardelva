// Derive an isolated site from the same Vite output. No production bindings.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const base=resolve('dist/ardelva_agent');
const cfg=JSON.parse(readFileSync(base+'/wrangler.json'));
const out=resolve('dist/demo');
mkdirSync(out,{recursive:true});
const {compatibility_flags,compatibility_date,assets,main,limits,rules,no_bundle}=cfg;
const config={
  name:'ardelva-demo', compatibility_flags, compatibility_date, main:resolve(base,main), limits,rules,no_bundle,
  workers_dev:false, preview_urls:false,
  observability:{enabled:false},
  routes:[{pattern:'demo.ardelva.com',custom_domain:true}],
  assets:{...assets,directory:resolve(base,assets.directory)},
  vars:{
    DEMO_REVISION:process.env.GITHUB_SHA,
    DEMO_PERSONAL_SYNC_DOMAINS:'asterfusion.com,asteraix.com,ardelva.com,asternos.com,cloudssit.ch',
    DEMO_SSO:'on', OIDC_ISSUER:cfg.vars.OIDC_ISSUER, OIDC_CLIENT_ID:cfg.vars.OIDC_CLIENT_ID,
    SESSION_IDLE_DAYS:'1', ORG_SINGLE:'on', PERSONAL_STORAGE:'sync', ORG_CREATE:'allowlist', ORG_CREATORS:'demo-owner', ORG_SERVICE_MODE:'separate',
    DEFAULT_SEARCH_MCP:'on',ALLOW_PUBLIC_LINKS:'1',DEFAULT_LLM_BASE_URL:'https://tg.ardelva.ai/v1',X_POST_API:cfg.vars.X_POST_API,
  },
  durable_objects:{bindings:['USER','DIRECTORY','ORG','SANDBOX','ORG_HUB','IM_ROOM'].map(name=>cfg.durable_objects.bindings.find(b=>b.name===name))},
  migrations:[{tag:'demo-v1',new_sqlite_classes:['UserAgent','Directory','Org']},{tag:'demo-v2',new_sqlite_classes:['Sandbox']},{tag:'demo-v3',new_sqlite_classes:['OrgHub','ImRoom']}],
  containers:(cfg.containers??[]).filter(c=>c.class_name==='Sandbox'),
  r2_buckets:[{binding:'FILES',bucket_name:'ardelva-demo-files'}],
};
for(const c of config.containers) {
  c.name='ardelva-demo-sandbox';
  for(const image of Object.values(c.images??{}))image.dockerfile=resolve(base,image.dockerfile);
}
assert.deepEqual(config.durable_objects.bindings.map(b=>b.class_name),['UserAgent','Directory','Org','Sandbox','OrgHub','ImRoom']);
assert.ok(config.durable_objects.bindings.every(b=>!b.script_name));
assert.equal(config.no_bundle,true);
assert.equal(config.vars.OIDC_ISSUER,"https://auth.asteraix.com/oidc");
assert.ok(config.vars.OIDC_CLIENT_ID);
assert.ok(!("OIDC_CLIENT_SECRET" in config.vars));
writeFileSync(out+'/wrangler.json',JSON.stringify(config,null,2));

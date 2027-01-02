import assert from "node:assert/strict";
import test from "node:test";
import { capabilities } from "../src/platform/capabilities";
import type { Env } from "../src/types";

const none = { serverAdmin:false, telemetry:false, dynamicSSO:false, offlineKnowledge:false, localInference:false };
const node = {
  SELFHOSTED:"1", SERVER_ADMIN:{}, TELEMETRY_SOCKET:"/private/metrics.sock", ANALYTICS:{},
  INFERENCE_GATEWAY_URL:"http://gateway.private/v1", SERVER_DEFAULTS:'{"chat":{"model":"test"}}',
} as Env;

test("runtime features come from bindings, not a hostname or the presence of a login", () => {
  assert.deepEqual(capabilities({} as Env, "workerd", true), none);
  assert.deepEqual(capabilities({} as Env, "node", true), none);
  const local = { ...none, offlineKnowledge:true, localInference:true };
  assert.deepEqual(capabilities(node, "node", false), local);
  assert.deepEqual(capabilities(node, "node", true), {...local, serverAdmin:true, telemetry:true, dynamicSSO:true});
  assert.deepEqual(capabilities({...node, DEMO_SSO:"on"}, "node", true), local);
  assert.deepEqual(capabilities({...node, TELEMETRY_SOCKET:undefined}, "node", true),
    {...local, serverAdmin:true, dynamicSSO:true});
  assert.deepEqual(capabilities(node, "workerd", true), {...none, offlineKnowledge:true});
});

test("self-hosted workerd can offer local models without a Node administration endpoint", () => {
  const env = { SELFHOSTED:"1", DEFAULT_LLM_BASE_URL:"http://localhost:8000/v1",
    LOCAL_CHAT_MODELS: JSON.stringify([{id:"local",name:"Local"}]) } as Env;
  assert.deepEqual(capabilities(env, "workerd", false), {...none,localInference:true});
  assert.deepEqual(capabilities({...env,LOCAL_CHAT_MODELS:"invalid"}, "workerd", false), none);
});

import test from "node:test";
import assert from "node:assert/strict";
import { localAI, localChat } from "../../../src/localModels.ts";

const chat = [{name:"Chat A",id:"a",aliases:["old"]},{name:"Chat B",id:"b"}];
const env = { SELFHOSTED:"1", DEFAULT_LLM_BASE_URL:"http://127.0.0.2:8000/v1/", LOCAL_CHAT_MODELS:JSON.stringify(chat) };

test("local catalog is opt-in and does not send deployment secrets to the client", () => {
  assert.equal(localAI({...env,SELFHOSTED:undefined}), undefined);
  assert.equal(localAI({...env,LOCAL_CHAT_MODELS:undefined}), undefined);
  assert.equal(localAI({...env,DEFAULT_LLM_BASE_URL:"http://admin:secret@example.test/v1"}), undefined);
  assert.equal(localAI({...env,DEFAULT_LLM_BASE_URL:"https://example.test/v1?token=s"}), undefined);
  for (const bad of ["not-json","[]",JSON.stringify([...chat,{name:"dup",id:"old"}]),'[{"name":"bad","id":" "}]'])
    assert.equal(localAI({...env,LOCAL_CHAT_MODELS:bad}), undefined);
  assert.deepEqual(localAI({...env,LOCAL_CHAT_MODELS:'[{"name":"A","id":"a","secret":"hide"}]'}).chat,
    [{name:"A",id:"a",aliases:[]}]);
});

test("a local chat alias identifies only one model and only on the exact server gateway", () => {
  const ai=localAI(env);
  const p={format:"openai",baseURL:env.DEFAULT_LLM_BASE_URL,model:"old"};
  assert.equal(localChat(ai,p),ai.chat[0]);
  assert.equal(localChat(ai,{...p,model:"a"}),ai.chat[0]);
  assert.equal(localChat(ai,{...p,model:"b"}),ai.chat[1]);
  assert.equal(localChat(ai,{...p,model:"embedding"}),undefined);
  assert.equal(localChat(ai,{...p,baseURL:"https://example.test/v1"}),undefined);
  assert.equal(localChat(ai,{...p,format:"anthropic"}),undefined);
});

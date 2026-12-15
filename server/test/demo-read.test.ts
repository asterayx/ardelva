import assert from "node:assert/strict";
import {test} from "node:test";
import {sha256} from "../src/oidc";
import {isDemoVisitor,demoAIRequest,demoAIPreparation,demoReadAllowed} from "../src/org/demoRead";
import type {Env} from "../src/types";

test("demo visitor identity matches OIDC and never promotes ordinary accounts",async()=>{
  const env={DEMO_SSO:"on",ORG_SINGLE:"on"} as Env;
  assert.equal(isDemoVisitor(env,"visit-"+await sha256("old-owner")),true);
  for(const id of ["tester","lt-owner","visit-owner",""])assert.equal(isDemoVisitor(env,id),false);
  assert.equal(isDemoVisitor({...env,DEMO_SSO:undefined},"visit-"+await sha256("old-owner")),false);
});

test("demo AI allows public queries separately from server-only preparation",()=>{
  for(const op of ["knowledge"]){
    assert.equal(demoAIRequest("POST","/spaces/abcd/"+op+"/abcd"),true);
    assert.equal(demoReadAllowed("POST","/spaces/abcd/"+op+"/abcd"),false);
  }
  for(const op of ["retrieve/abcd","verify/abcd","history-access"]){
    assert.equal(demoAIRequest("POST","/spaces/abcd/"+op),false);
    assert.equal(demoAIPreparation("POST","/spaces/abcd/"+op),true);
  }
  for(const path of ["/spaces/abcd/ask/abcd","/spaces/abcd/analyze/abcd","/config/ops","/spaces/abcd/save/abcd","/spaces/abcd/create","/spaces/abcd/../config"]){
    assert.equal(demoAIRequest("POST",path),false);
    assert.equal(demoAIPreparation("POST",path),false);
    assert.equal(demoReadAllowed("POST",path),false);
  }
});

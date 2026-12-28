import assert from "node:assert/strict";
import {test} from "node:test";
import {sha256} from "../src/oidc";
import {demoPersonalSync,isDemoVisitor,demoAIRequest,demoAIPreparation,demoReadAllowed,demoMemberAllowed} from "../src/org/demoRead";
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

test("demo sync requires an exact verified domain and keeps the visitor identity", async () => {
  const domains = ["asterfusion.com","asteraix.com","ardelva.com","asternos.com","cloudssit.ch"];
  const env = {DEMO_SSO:"on", ORG_SINGLE:"on", PERSONAL_STORAGE:"sync", DEMO_PERSONAL_SYNC_DOMAINS:domains.join(",")} as Env;
  const id = "visit-" + await sha256("member");
  for (const domain of domains) {
    const email = "user@" + domain.toUpperCase();
    assert.equal(demoPersonalSync(env, id, {email, emailVerified:true}), true);
    assert.equal(demoPersonalSync(env, id, {email}), false);
    assert.equal(demoPersonalSync(env, id, {email, emailVerified:false}), false);
  }
  for (const domain of ["sub.ardelva.com","ardelva.com.example","otherardelva.com","a@ardelva.com",""]) {
    assert.equal(demoPersonalSync(env, id, {email:"user@"+domain,emailVerified:true}), false);
  }
  const member = {email:"user@ardelva.com", emailVerified:true};
  assert.equal(demoPersonalSync({...env,DEMO_PERSONAL_SYNC_DOMAINS:undefined}, id, member), false);
  assert.equal(demoPersonalSync({...env,PERSONAL_STORAGE:"local"}, id, member), false);
  assert.equal(demoPersonalSync(env, "tester", member), false);
  assert.equal(isDemoVisitor(env, id), true);
});

test("Demo brand allowlist permits only metadata and exact hashed logo GETs", () => {
  assert.equal(demoReadAllowed("GET","/brand"),true);
  assert.equal(demoReadAllowed("GET","/brand/logo/"+"a".repeat(64)),true);
  for (const path of ["/brand","/brand/logo/"+"a".repeat(64)]) {
    for (const method of ["POST","PUT","PATCH","DELETE"]) assert.equal(demoReadAllowed(method,path),false);
  }
  for (const path of ["/brand/","/brand/logo","/brand/logo/light","/brand/logo/abc","/brand/logo/%61","/brand/../config"])
    assert.equal(demoReadAllowed("GET",path),false);
});

test("demoMemberAllowed permits standard member + read-only library endpoints and denies admin & library writes", () => {
  for (const [m, p] of [
    ["GET", "/"], ["GET", "/members"], ["GET", "/groups"], ["GET", "/brand"],
    ["GET", "/assistants"], ["PUT", "/assistants/me"],
    ["GET", "/spaces"], ["GET", "/spaces/abcd"], ["POST", "/spaces/search"],
    ["POST", "/spaces/abcd/renderView/ef01"],
  ]) {
    assert.equal(demoMemberAllowed(m, p), true, `${m} ${p} should be allowed`);
  }
  for (const [m, p] of [
    ["GET", "/dashboard"], ["GET", "/usage"], ["GET", "/index-status"],
    ["GET", "/config"], ["GET", "/audit"], ["GET", "/invite-links"],
    ["PATCH", "/"], ["DELETE", "/members/tester"], ["PUT", "/brand"],
    ["POST", "/spaces"], ["POST", "/spaces/abcd/create"], ["POST", "/spaces/abcd/save/ef01"],
    ["POST", "/spaces/abcd/delete/ef01"], ["POST", "/spaces/directory"], ["POST", "/assistants/bots"],
  ]) {
    assert.equal(demoMemberAllowed(m, p), false, `${m} ${p} should be denied`);
  }
});

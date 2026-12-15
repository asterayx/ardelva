import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {readAnswer} from "./stream.mjs";

const expected = "青杉-789";
const other = "OTHER-123";
const headers = {"content-type":"application/x-ndjson; charset=utf-8"};
const frame = event => JSON.stringify(event) + "\n";
const delta = frame({delta:expected});
const done = frame({done:true,text:expected});
const bytes = text => new TextEncoder().encode(text);
const reject = (response,answer=expected) =>
  assert.rejects(readAnswer(response,answer), {message:"Invalid streamed answer"});
const invalid = (body,answer) => reject(new Response(body,{headers}),answer);

test("times the first visible delta and waits for EOF, across fragmented UTF-8 and grouped frames",async () => {
  let writer;
  const stream = new ReadableStream({start(c){writer=c;}});
  const result = readAnswer(new Response(stream,{headers}),expected);
  writer.enqueue(bytes(frame({progress:[0,1]})+frame({delta:" \n"})+frame({delta:""})));
  const first = bytes(frame({delta:"青杉"}).replace("\n","\r\n"));
  for (const b of first.slice(0,-1)) writer.enqueue(Uint8Array.of(b));
  await tick();
  const before = performance.now();
  writer.enqueue(first.slice(-1));
  await tick();
  const after = performance.now();
  writer.enqueue(bytes(frame({delta:"-789 "}) + done));
  await tick();
  const finish = performance.now();
  writer.close();
  const {firstAt,doneAt} = await result;
  assert.ok(before <= firstAt && firstAt <= after);
  assert.ok(finish <= doneAt && doneAt <= performance.now());
});

test("coalesced delivery of all frames is allowed, but only for streamed NDJSON",async () => {
  const {firstAt,doneAt} = await readAnswer(new Response(delta+done,{headers}),expected);
  assert.ok(Number.isFinite(firstAt) && doneAt >= firstAt);
  await reject(new Response(delta+done));
  await reject(new Response(delta+done,{headers,status:502}));
  await reject(new Response(null,{headers}));
});

test("no inferred first token, missing termination, late frames or partial lines",async () => {
  for (const body of ["",done,frame({delta:" "})+done,delta,delta+done.trimEnd(),
    delta+done+done,delta+done+delta,delta+done+"{",delta+done+frame({error:other})]) {
    await invalid(body);
  }
});

test("wrong visible or final answer, duplicate keys and mixed events never pass",async () => {
  for (const body of [frame({delta:other})+done,delta+frame({done:true,text:other}),
    frame({delta:other})+delta+done,frame({delta:expected,error:other})+done,
    '{"delta":"OTHER-123","delta":"青杉-789"}\n'+done,frame({progress:[1]})+delta+done,
    frame({error:other})+delta+done,delta+frame({done:true,text:expected,error:other}),
    frame({meta:other})+delta+done,other+"\n"+done]) {
    await invalid(body);
  }
  await invalid(delta+done," ");
});

test("invalid encoding, excessive size and errors after done fail without exposing input",async () => {
  await invalid(new Uint8Array([...bytes(delta+done),0xe4]));
  await invalid(new Uint8Array([0xff,...bytes(delta+done)]));
  let cancelled = false;
  await reject(new Response(new ReadableStream({
    start(c){ c.enqueue(bytes(frame({delta:" ".repeat(16384)})+delta+done)); },
    cancel(){cancelled=true;}
  }),{headers}));
  assert.ok(cancelled);
  let writer;
  const result = reject(new Response(new ReadableStream({start(c){writer=c;}}),{headers}));
  writer.enqueue(bytes(delta+done));
  await tick();
  writer.error(Error(other));
  await result;
});

test("only the diagnostic run accepts a bounded gateway sample on the final frame",async()=>{
  const call={kind:"llm",ttfbMs:412,originMs:210,colo:"TST",ok:true};
  const input=c=>new Response(delta+frame({done:true,text:expected,gateway:[c]}),{headers});
  await reject(input(call));
  assert.deepEqual((await readAnswer(input(call),expected,true)).gateway,[call]);
  for(const bad of [{kind:"rerank"},{colo:"TST1"},{originMs:-1},{ok:1},{extra:"sensitive"},{ttfbMs:"500"}])
    await assert.rejects(readAnswer(input({...call,...bad}),expected,true),{message:"Invalid streamed answer"});
});

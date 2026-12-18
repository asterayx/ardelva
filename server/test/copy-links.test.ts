import {test} from "node:test";
import assert from "node:assert/strict";
import {copyLinks} from "../src/notes/copyLinks";

const files=[
  {id:"1",title:"A/logo 1.svg",owned:true},
  {id:"2",title:"B/logo 1.svg",owned:false},
  {id:"3",title:"manual.pdf",owned:false},
];

test("only explicitly owned links are rewritten, once per file",async()=>{
  const rest="\n![[B/logo 1.svg]] [[logo 1.svg]] [[manual.pdf]] [[other]] [ref](https://example.org/logo) ![img](//example.org/logo)\n`[[A/logo 1.svg]]`\n~~~\n![[A/logo 1.svg]]\n~~~";
  const text="![[A/logo 1.svg#frag|200]]\n[original name](./A/logo%201.svg#page)"+rest;
  const ids:string[]=[];
  const result=await copyLinks(text,files,async f=>{ids.push(f.id);return "D/logo (2).svg"});
  assert.deepEqual(ids,["1"]);
  assert.equal(result,"![[D/logo (2).svg#frag|200]]\n[original name](D/logo%20%282%29.svg#page)"+rest);
});
test("unowned and ambiguous references do not fetch bytes",async()=>{
  const text="[[manual.pdf]] [[logo 1.svg]] ![[B/logo 1.svg]]";
  assert.equal(await copyLinks(text,files,async()=>assert.fail()),text);
});

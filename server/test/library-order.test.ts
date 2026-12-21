import assert from "node:assert/strict";
import {test} from "node:test";
import {compareTreeNodes} from "../web/lib/libraryOrder";

test("README.md precedes naturally sorted folders, then naturally sorted files", () => {
  const nodes = ["10.md","2.md","1.md","readme.MD","10","1","2"].map(name=>({name, dir:!name.includes(".")}));
  assert.deepEqual(nodes.sort(compareTreeNodes).map(n=>n.name),["readme.MD","1","2","10","1.md","2.md","10.md"]);
});

test("Equivalent numeric names keep the same order across refreshes", () => {
  const nodes = ["版本02.md","版本2.md","版本10.md"].map(name=>({name,dir:false}));
  assert.deepEqual([...nodes].sort(compareTreeNodes),[...nodes].reverse().sort(compareTreeNodes));
});

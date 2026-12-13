import assert from "node:assert/strict";
import { test } from "node:test";
import { limitedBody } from "../src/requestLimit";

test("请求限制检查实际字节数，包括不带长度的流", async () => {
  const post = (body: string) => new Request("https://example.test/", {method:"POST",body});
  assert.equal((await limitedBody(post("测试"),6))?.byteLength,6);
  assert.equal(await limitedBody(post("测试"),5),null);
  const r = post("");
  r.headers.set("content-length","42");
  assert.equal(await limitedBody(r,10),null);
});

// End-to-end nearest-rank P95 limits for the tiers-v2 load protocol.
// A recovery batch uses the normal ten-user budget without any grace period.
import assert from "node:assert/strict";

const limits=Object.freeze({
  1:Object.freeze({personal:150,org:500}),
  10:Object.freeze({personal:150,org:500}),
  20:Object.freeze({personal:300,org:800}),
  50:Object.freeze({personal:1000,org:2000}),
});

export function targetMs(domain,level) {
  assert.ok(Number.isInteger(level) && Object.hasOwn(limits,level),"unknown concurrency level");
  assert.ok(domain==="personal" || domain==="org","unknown retrieval domain");
  return limits[level][domain];
}

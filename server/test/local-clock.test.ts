import { test } from "node:test";
import assert from "node:assert/strict";
import { localClock } from "../src/localClock";

test("本地时间按时区复用，非法值回退到上海且不污染其他时区", () => {
  const shanghai = localClock("Asia/Shanghai");
  const utc = localClock("UTC");
  assert.equal(localClock(null).zone, "Asia/Shanghai");
  assert.equal(localClock("Invalid/Zone").formatter, shanghai.formatter);
  assert.equal(localClock("UTC").formatter, utc.formatter);
  assert.notEqual(utc.formatter.format(0), shanghai.formatter.format(0));
  assert.equal(utc.zone, "UTC");
});

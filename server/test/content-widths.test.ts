import { test } from "node:test";
import assert from "node:assert/strict";
import { fitContentWidths } from "../web/ui/contentWidths";

test("columns keep their content width when the whole table fits", () => {
  assert.deepEqual(fitContentWidths({ name: 80, email: 310, team: 140 }, {}, 900),
    { name: 80, email: 310, team: 140 });
});

test("long columns share constrained space without expanding short columns", () => {
  const widths = fitContentWidths({ name: 80, email: 400, team: 300 }, {}, 600);
  assert.equal(widths.name, 80);
  assert.ok(widths.email >= 259 && widths.email <= 260);
  assert.ok(Object.values(widths).reduce((a, b) => a + b, 0) <= 600);
});

test("manual widths survive fitting and narrow screens retain scrollable columns", () => {
  assert.deepEqual(fitContentWidths({ name: 80, email: 400 }, { email: 350 }, 200),
    { name: 80, email: 350 });
  assert.deepEqual(fitContentWidths({ name: 80, email: 400 }, {}, 100),
    { name: 80, email: 120 });
});

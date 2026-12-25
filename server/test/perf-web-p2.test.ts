import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitBlocks, splitBlocksIncremental, type IncrementalSplitState } from "../web/markdown/split";
import { preprocessMath } from "../web/markdown/math";
import { useStore } from "../web/lib/store";
import type { ConversationSummary, RunRecord } from "../web/lib/api";

describe("Phase 2 Web rendering & state optimizations (PERF-10 / PERF-14)", () => {
  it("splitBlocksIncremental matches full splitBlocks across streaming appends and falls back on definitions", () => {
    const p1 = "第一段很长的文字。".repeat(25);
    const p2 = "第二段继续输出内容，包含一些公式 $a+b=c$。".repeat(20);
    const p3 = "第三段流式末尾正在输入中";
    const full = `${p1}\n\n${p2}\n\n${p3}`;

    let state: IncrementalSplitState | null = null;
    for (let len = 50; len <= full.length; len += 47) {
      const slice = full.slice(0, len);
      state = splitBlocksIncremental(state, slice, preprocessMath);
      assert.deepEqual(state.blocks, splitBlocks(preprocessMath(slice)));
    }
    state = splitBlocksIncremental(state, full, preprocessMath);
    assert.deepEqual(state.blocks, splitBlocks(preprocessMath(full)));
    assert.ok(state.stableCount >= 1, "should advance stable prefix boundary");
    assert.equal(state.hasMath, true);

    // Appending a reference link definition must fall back to a single full block
    const withDef = `${full}\n\n[ref]: https://example.com`;
    state = splitBlocksIncremental(state, withDef, preprocessMath);
    assert.deepEqual(state.blocks, splitBlocks(preprocessMath(withDef)));
    assert.equal(state.blocks.length, 1);
  });

  it("store.setRun keeps conversations array reference stable during active run updates", () => {
    const conv: ConversationSummary = {
      id: "c1",
      title: "Test",
      createdAt: 1,
      updatedAt: 1,
      preview: "",
      run: null,
    };
    const mkRun = (step: number): RunRecord => ({
      convId: "c1",
      logId: "l1",
      step,
      status: "running",
      startedAt: 1,
      pending: [],
      queued: [],
    } as unknown as RunRecord);

    useStore.setState({ conversations: [conv], runs: {} });

    // idle -> running: syncs conversation.run
    useStore.getState().setRun("c1", mkRun(1));
    const afterStart = useStore.getState().conversations;
    assert.ok(afterStart[0].run);

    // running -> running (step 2, step 3): must NOT clone conversations array
    useStore.getState().setRun("c1", mkRun(2));
    assert.equal(useStore.getState().conversations, afterStart);
    assert.equal(useStore.getState().runs.c1?.step, 2);

    useStore.getState().setRun("c1", mkRun(3));
    assert.equal(useStore.getState().conversations, afterStart);
    assert.equal(useStore.getState().runs.c1?.step, 3);

    // running -> idle: syncs conversation.run back to null
    useStore.getState().setRun("c1", null);
    assert.notEqual(useStore.getState().conversations, afterStart);
    assert.equal(useStore.getState().conversations[0].run, null);
  });
});

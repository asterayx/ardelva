import { readPages } from "./pages";
import type { CompleteOptions, LLMClient, LLMResult } from "./core";
import { newMessage } from "../types";

// Only explicit, unambiguous formatting requests from the current user. Never
// parse retrieved passages, system prompts, history or model output as requests.
export function endingMarker(request: string): string | undefined {
  const matches = [...request.matchAll(/(?:^|[。！!？?；;，,\n.]\s*)(?:请|please\s+)?(?:务必|必须|严格|最后)?(?:以\s*(【[^【】\r\n]{1,64}】|\[[\w.:-]{1,64}\]|<[/\w.:-]{1,64}>)\s*(?:结尾|收尾|结束)|end (?:your (?:answer|response) )?with\s+(\[[\w.:-]{1,64}\]|<[/\w.:-]{1,64}>))(?=\s*(?:$|[。.!！；;]))/gi)];
  if (matches.length === 1) return matches[0][1] || matches[0][2];
}

// Ask the model to verify completion once. Never manufacture a success
// sentinel on a truncated answer, an interrupted stream, or a tool step.
export async function completeAnswer(client: LLMClient, opts: CompleteOptions, request = ""): Promise<LLMResult> {
  const prepared = await readPages(client, opts, opts.onPages);
  const result = await answer(client, prepared, request);
  if ("pageUsage" in prepared && prepared.pageUsage) {
    result.usage = { ...result.usage,
      input:(result.usage?.input??0)+prepared.pageUsage.input,
      output:(result.usage?.output??0)+prepared.pageUsage.output };
  }
  return result;
}

async function answer(client: LLMClient, opts: CompleteOptions, request: string): Promise<LLMResult> {
  const marker = endingMarker(request);
  if (!marker) return client.complete(opts);
  const r = await client.complete({ ...opts, system: opts.system +
    "\n用户指定了末尾标记。完成全部正文后，最后一行原样输出用户指定的标记，之后不要再写任何字符。" });
  if (r.notice || r.toolCalls.length || !r.text.trim() || r.text.trimEnd().endsWith(marker)
    || !["stop", "end_turn"].includes(r.stopReason ?? "") || opts.signal?.aborted) return r;
  const missing = () => ({ ...r, notice: "模型未按要求输出结束标记，请检查正文是否完整。" });
  let min = 0;
  for (const m of request.matchAll(/(?:至少|不少于)\s*(\d{1,7})\s*个?汉字/g)) min = Math.max(min, Number(m[1]));
  if (min && (r.text.match(/\p{Script=Han}/gu) ?? []).length < min) return missing();
  if (r.text.includes(marker)) return missing();
  try {
    const check = await client.complete({ ...opts, tools: [], noStream: true, onDelta: undefined,
      messages: [...opts.messages, newMessage("assistant", { text: r.text }),
        newMessage("user", { text: "核对上面的回答是否已完整满足原问题（含篇幅和章节），仅缺末尾标记。如果是，只输出原问题要求的末尾标记。内容缺失、拒答或不能确定时只输出 INCOMPLETE。" })] });
    if (check.usage) {
      r.usage = {
        input: (r.usage?.input ?? 0) + check.usage.input, output: (r.usage?.output ?? 0) + check.usage.output,
        cacheRead: (r.usage?.cacheRead ?? 0) + (check.usage.cacheRead ?? 0),
        cacheWrite: (r.usage?.cacheWrite ?? 0) + (check.usage.cacheWrite ?? 0),
      };
    }
    opts.signal?.throwIfAborted();
    if (check.notice || check.toolCalls.length || !["stop", "end_turn"].includes(check.stopReason ?? "") || check.text.trim() !== marker) return missing();
    const suffix = "\n" + marker;
    opts.onDelta?.({ kind: "text", text: suffix });
    return { ...r, text: r.text + suffix, rawAnthropicContent: undefined };
  } catch {
    opts.signal?.throwIfAborted();
    return missing();
  }
}

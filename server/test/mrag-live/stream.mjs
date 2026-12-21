// Only the streaming /api/ask protocol in src/assist.ts. The caller keeps
// its request deadline active until EOF, even after the done frame arrives.
import {gatewayCalls} from "./gateway.mjs";
const limit = 16 * 1024; // Short synthetic answers, including all frame overhead.
function check(ok) {
  if (!ok) throw Error();
}

export async function readAnswer(response, expected, diagnostic=false) {
  let reader;
  try {
    reader = response.body.getReader();
    check(response.status === 200 && !response.redirected);
    check(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/x-ndjson");
    check(typeof expected === "string" && expected.trim().length > 0);

    const decoder = new TextDecoder("utf-8", {fatal:true});
    let bytes = 0, pending = "", visible = "", finished = false, firstAt, gateway;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      const arrived = performance.now();
      bytes += value.byteLength;
      check(bytes <= limit);
      pending += decoder.decode(value, {stream:true});
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        check(!finished);
        const line = pending.slice(0, end).replace(/\r$/, "");
        pending = pending.slice(end + 1);
        const event = JSON.parse(line);
        // The Worker writes JSON.stringify(event). Reject duplicate keys,
        // ambiguous frames and events from unrelated streaming endpoints.
        check(JSON.stringify(event) === line);
        const keys = Object.keys(event).length;
        if (keys === 1 && typeof event.delta === "string") {
          visible += event.delta;
          if (event.delta.trim()) firstAt ??= arrived;
        } else if (keys === 1 && Array.isArray(event.progress)) {
          const [n,total] = event.progress;
          check(event.progress.length === 2 && Number.isSafeInteger(n) && Number.isSafeInteger(total) &&
            n >= 0 && total > 0 && n <= total);
        } else {
          if (diagnostic) gateway = gatewayCalls(event.gateway, ["llm"]);
          check(keys === (diagnostic ? 3 : 2) && event.done === true && typeof event.text === "string");
          check(firstAt !== undefined && visible.trim() === expected.trim() && event.text.trim() === expected.trim());
          finished = true;
        }
      }
    }
    check(pending + decoder.decode() === "" && finished);
    return {firstAt,doneAt:performance.now(),...(diagnostic ? {gateway} : {})};
  } catch {
    // Parse, abort and transport exceptions can all contain response text.
    // Cancellation must not wait on an unresponsive producer.
    if (reader) void reader.cancel().catch(() => {});
    throw Error("Invalid streamed answer");
  } finally {
    reader?.releaseLock();
  }
}

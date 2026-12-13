// Verify before releasing the first text and each subsequent batch. No
// unverified model output is written to the client, including on cancellation.
export function checkedAnswer(signal: AbortSignal, verify: () => Promise<void>, send: (text: string) => void) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, {once:true});
  let pending = "", closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let last: number | undefined;

  const flush = () => {
    timer = undefined;
    if (closed || controller.signal.aborted || running || !pending) return;
    running = verify().then(() => {
      if (closed || controller.signal.aborted) return;
      send(pending);
      pending = "";
      last = Date.now();
    }).catch(err => controller.abort(err)).finally(() => {running = undefined;});
  };
  return {
    signal: controller.signal,
    push(text: string) {
      if (closed || controller.signal.aborted || !text) return;
      pending += text;
      if (!running && !timer) {
        const delay = last === undefined ? 0 : 200 - (Date.now() - last);
        if (delay <= 0) flush();
        else timer = setTimeout(flush, delay);
      }
    },
    async finish() {
      if(timer!==undefined)clearTimeout(timer);
      await running;
      controller.signal.throwIfAborted();
      // The final response carries the exact, fully post-processed answer.
      await verify();
      controller.signal.throwIfAborted();
    },
    close() {
      closed = true;
      if(timer!==undefined)clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      pending = "";
    },
  };
}

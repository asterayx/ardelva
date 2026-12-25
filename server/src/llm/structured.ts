import type { ResponseFormat } from "./core";
import { extractJson, extractJsonCandidates, parseJsonValue } from "./json-extract";

export { extractJson, extractJsonCandidates, parseJsonValue };

/**
 * Distinct error class for structured JSON extraction / schema validation failures,
 * so callers can reliably map only structured-output failures to 400/422 while preserving
 * upstream HTTP statuses (e.g. 409 model_required, 400/429/5xx model transport errors).
 */
export class StructuredValidationError extends Error {
  constructor(
    message: string,
    readonly kind: "parse" | "validate",
    readonly causeError?: unknown,
  ) {
    super(message);
    this.name = "StructuredValidationError";
  }
}

/**
 * Unified Structured Output foundation for single-step JSON generation:
 * 1. Quote- and escape-aware balanced JSON extraction (`extractJson` / `parseJsonValue`).
 * 2. Injectable async-context propagation (`noStream: true`, optional `responseFormat`, attempt index)
 *    installed by server-only `llm/index.ts` so browser / WebEmbed bundles never pull `node:async_hooks`.
 * 3. Bounded validation-error repair loop (default: 1 repair attempt) + hard unified timeout.
 * 4. Privacy-safe per-label structured outcome metrics (`ok` / `repaired` / `failed`, no content retained).
 */

export interface StructuredContext {
  label: string;
  attempt: number;
  noStream: true;
  responseFormat?: ResponseFormat;
}

export interface StructuredContextRunner {
  get(): StructuredContext | undefined;
  run<R>(ctx: StructuredContext, fn: () => R): R;
}

let contextRunner: StructuredContextRunner = {
  get: () => undefined,
  run: (_ctx, fn) => fn(),
};

export function installStructuredContextRunner(runner: StructuredContextRunner) {
  contextRunner = runner;
}

export const currentStructuredContext = (): StructuredContext | undefined => contextRunner.get();

export interface StructuredMetric {
  ok: number;
  repaired: number;
  failed: number;
}

const metrics = new Map<string, StructuredMetric>();

function recordMetric(label: string, outcome: keyof StructuredMetric) {
  const cur = metrics.get(label) ?? { ok: 0, repaired: 0, failed: 0 };
  cur[outcome] += 1;
  metrics.set(label, cur);
  if (metrics.size > 100) {
    const oldest = metrics.keys().next().value;
    if (oldest) metrics.delete(oldest);
  }
}

export function getStructuredMetrics(): Record<string, StructuredMetric> {
  return Object.fromEntries([...metrics.entries()].map(([k, v]) => [k, { ...v }]));
}

export function resetStructuredMetrics() {
  metrics.clear();
}

export const DEFAULT_STRUCTURED_TIMEOUT_MS = 0;

export interface CompleteStructuredOptions<T> {
  label: string;
  system: string;
  user: string;
  expected?: "object" | "array";
  responseFormat?: ResponseFormat;
  /** Bound model call; receives the active signal (including timeout). */
  call: (system: string, user: string, signal: AbortSignal) => Promise<string>;
  /** Validates & normalizes parsed JSON. Throw an Error with a concise reason to trigger repair. */
  validate: (parsed: unknown, rawText: string) => T;
  /** Number of validation/parse repair retries after the initial attempt (default: 1). */
  maxRepairs?: number;
  /** Optional overall timeout across attempts in ms (default: 0 = no internal timer, rely on caller signal / transport timeout). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** If returns false for a thrown validation error, stop retrying immediately (e.g. semantic 422). */
  shouldRepair?: (error: unknown) => boolean;
}

export interface CompleteStructuredResult<T> {
  value: T;
  raw: string;
  repaired: boolean;
  attempts: number;
}

function raceWithAbort<R>(promise: Promise<R>, signal: AbortSignal): Promise<R> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<R>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function completeStructured<T>(opts: CompleteStructuredOptions<T>): Promise<CompleteStructuredResult<T>> {
  const expected = opts.expected ?? "object";
  const maxRepairs = Math.max(0, Math.min(2, opts.maxRepairs ?? 1));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STRUCTURED_TIMEOUT_MS;
  const deadlineController = timeoutMs > 0 ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (deadlineController && timeoutMs > 0) {
    timer = setTimeout(() => deadlineController.abort(new DOMException("Structured generation timeout", "TimeoutError")), timeoutMs);
  }
  const activeSignal =
    opts.signal && deadlineController
      ? AbortSignal.any([opts.signal, deadlineController.signal])
      : (opts.signal ?? deadlineController?.signal ?? new AbortController().signal);

  let currentUser = opts.user;
  let lastValidationError: StructuredValidationError | undefined;

  try {
    for (let attempt = 0; attempt <= maxRepairs; attempt++) {
      activeSignal.throwIfAborted();
      const rawText = await raceWithAbort(
        contextRunner.run(
          {
            label: opts.label,
            attempt,
            noStream: true,
            responseFormat: opts.responseFormat,
          },
          () => opts.call(opts.system, currentUser, activeSignal),
        ),
        activeSignal,
      );
      activeSignal.throwIfAborted();

      const extracted = extractJsonCandidates(rawText, expected);
      if (extracted.ok) {
        const validMatches: { value: T; raw: string }[] = [];
        let firstErr: unknown;
        for (const cand of extracted.candidates) {
          try {
            validMatches.push({ value: opts.validate(cand.value, rawText), raw: cand.raw });
          } catch (err) {
            if (firstErr === undefined) firstErr = err;
          }
        }
        if (validMatches.length === 1) {
          recordMetric(opts.label, attempt > 0 ? "repaired" : "ok");
          return { value: validMatches[0].value, raw: validMatches[0].raw, repaired: attempt > 0, attempts: attempt + 1 };
        }
        const err = validMatches.length > 1
          ? new Error("返回包含多个 JSON 候选，无法唯一识别，请只输出一个合法 JSON")
          : firstErr;
        const reason = err instanceof Error ? err.message : String(err);
        lastValidationError = new StructuredValidationError(reason, "validate", err);
        if (attempt >= maxRepairs || (validMatches.length === 0 && opts.shouldRepair && !opts.shouldRepair(err))) {
          recordMetric(opts.label, "failed");
          throw lastValidationError;
        }
        currentUser = `${opts.user}\n\n上次输出：${rawText.trim().slice(0, 2000)}\n问题：${reason}。请修正，只输出严格合法的 JSON，不要附加解释。`;
        continue;
      }

      lastValidationError = new StructuredValidationError(extracted.error, "parse");
      if (attempt >= maxRepairs) {
        recordMetric(opts.label, "failed");
        throw lastValidationError;
      }
      currentUser = `${opts.user}\n\n上次输出无法解析：${rawText.trim().slice(0, 1500)}\n问题：${extracted.error}。请只输出严格合法的 JSON，不要代码块外说明。`;
    }
    recordMetric(opts.label, "failed");
    throw lastValidationError ?? new StructuredValidationError("结构化输出失败", "validate");
  } catch (err) {
    if (err !== lastValidationError) recordMetric(opts.label, "failed");
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

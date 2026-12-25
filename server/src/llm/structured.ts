import { AsyncLocalStorage } from "node:async_hooks";
import type { ResponseFormat } from "./core";
import { extractJson, parseJsonValue } from "./json-extract";

export { extractJson, parseJsonValue };

/**
 * Unified Structured Output foundation for single-step JSON generation:
 * 1. Quote- and escape-aware balanced JSON extraction (`extractJson` / `parseJsonValue`).
 * 2. AsyncLocalStorage context propagating `noStream: true`, optional `responseFormat`,
 *    and structured attempt labels transparently through existing `complete(system, user, signal)` callbacks.
 * 3. Bounded validation-error repair loop (default: 1 repair attempt) + unified timeout.
 * 4. Privacy-safe per-label structured outcome metrics (`ok` / `repaired` / `failed`, no content retained).
 */

export interface StructuredContext {
  label: string;
  attempt: number;
  noStream: true;
  responseFormat?: ResponseFormat;
}

const structuredStorage = new AsyncLocalStorage<StructuredContext>();

export const currentStructuredContext = (): StructuredContext | undefined => structuredStorage.getStore();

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

export const DEFAULT_STRUCTURED_TIMEOUT_MS = 45_000;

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
  /** Overall timeout across attempts in ms (default: 45_000; 0 disables internal timer). */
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
  let lastValidationError: unknown;

  try {
    for (let attempt = 0; attempt <= maxRepairs; attempt++) {
      activeSignal.throwIfAborted();
      const rawText = await structuredStorage.run(
        {
          label: opts.label,
          attempt,
          noStream: true,
          responseFormat: opts.responseFormat,
        },
        () => opts.call(opts.system, currentUser, activeSignal),
      );
      activeSignal.throwIfAborted();

      const parsed = parseJsonValue(rawText, expected);
      if (parsed.ok) {
        try {
          const value = opts.validate(parsed.value, rawText);
          recordMetric(opts.label, attempt > 0 ? "repaired" : "ok");
          return { value, raw: parsed.raw, repaired: attempt > 0, attempts: attempt + 1 };
        } catch (err) {
          lastValidationError = err;
          if (attempt >= maxRepairs || (opts.shouldRepair && !opts.shouldRepair(err))) {
            recordMetric(opts.label, "failed");
            throw err;
          }
          const reason = err instanceof Error ? err.message : String(err);
          currentUser = `${opts.user}\n\n上次输出：${rawText.trim().slice(0, 2000)}\n问题：${reason}。请修正，只输出严格合法的 JSON，不要附加解释。`;
          continue;
        }
      }

      lastValidationError = new SyntaxError(parsed.error);
      if (attempt >= maxRepairs) {
        recordMetric(opts.label, "failed");
        throw lastValidationError;
      }
      currentUser = `${opts.user}\n\n上次输出无法解析：${rawText.trim().slice(0, 1500)}\n问题：${parsed.error}。请只输出严格合法的 JSON，不要代码块外说明。`;
    }
    recordMetric(opts.label, "failed");
    throw lastValidationError ?? new Error("结构化输出失败");
  } catch (err) {
    if (err !== lastValidationError) recordMetric(opts.label, "failed");
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

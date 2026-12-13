export class SpaceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra?: object,
  ) {
    super(message);
  }
}
export function check(ok: unknown, message = "没有操作权限", code = 403): asserts ok {
  if (!ok) throw new SpaceError(message, code);
}
export function short(v: unknown, max = 100) {
  check(typeof v === "string" && !!v.trim() && v.length <= max, "内容为空或过长", 400);
  return v.trim();
}
export type Form = Record<string, unknown>;

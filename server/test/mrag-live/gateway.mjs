// Strict allowlist at the CI logging boundary. Never serialize an upstream object.
export function gatewayCalls(calls, kinds) {
  const ms = n => Number.isSafeInteger(n) && n >= 0 && n <= 60000;
  if (!Array.isArray(calls) || calls.length > 24) throw Error("invalid gateway list");
  return calls.map(call => {
    const {kind,ttfbMs,originMs,colo,ok} = call;
    if (Object.keys(call).length !== 5 || !kinds.includes(kind) || !ms(ttfbMs) ||
        !(originMs === null || ms(originMs)) || typeof ok !== "boolean" ||
        !(colo === null || (typeof colo === "string" && /^[A-Z]{3}$/.test(colo)))) throw Error("invalid gateway sample");
    return {kind,ttfbMs,originMs,colo,ok};
  });
}

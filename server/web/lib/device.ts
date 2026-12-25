import { clock } from "./clock";
import {
  browserStore,
  commitLocal,
  configureSqlEngine,
  evictWarmSession,
  executeLocalCore,
  localRequestCore,
  prepare,
  readReplica,
  sqlAdapter,
  syncNativeTables,
  warmSessionGeneration,
  withLibrary,
  type Store,
} from "./deviceCore";
import { runInDeviceWorker } from "./deviceWorkerClient";
import { sqlite, type deviceRequest } from "./deviceService";

export const engine = configureSqlEngine(sqlite());

export {
  browserStore,
  commitLocal,
  evictWarmSession,
  prepare,
  readReplica,
  sqlAdapter,
  syncNativeTables,
  warmSessionGeneration,
  withLibrary,
  type Store,
};

function emitEvents(events: [string, string | null][]) {
  if (typeof window === "undefined") return;
  for (const [kind, id] of events) {
    window.dispatchEvent(new CustomEvent("device-library", { detail: { kind, id } }));
  }
}

export async function executeLocal(
  store: Store,
  path: string,
  init: RequestInit,
  apps?: Parameters<typeof deviceRequest>[6],
) {
  const { response, events } = await executeLocalCore(store, path, init, clock().main, apps);
  emitEvents(events);
  return response;
}

export async function localRequest(user: string, path: string, init: RequestInit) {
  const timeZone = clock().main;
  if (runInDeviceWorker) {
    const offloaded = await runInDeviceWorker(user, path, init, timeZone);
    if (offloaded) {
      emitEvents(offloaded.events);
      return offloaded.response;
    }
  }
  const { response, events } = await localRequestCore(user, path, init, timeZone);
  emitEvents(events);
  return response;
}

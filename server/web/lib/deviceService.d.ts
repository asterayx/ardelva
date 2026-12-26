export { default as sqlite } from "sql.js";
export type PendingOpMeta = { opId: string; baseSeq: number; itemHashes: Record<string, string>; submittedItems?: Record<string, unknown> };
export type SyncTablesOptions = { pendingOp?: PendingOpMeta | null; persistPendingOp?: (op: PendingOpMeta) => Promise<boolean | void> | boolean | void };
export function deviceRequest(req:Request,sql:object,bucket:object,changed:(kind:string,id?:string|null)=>void,zone:string,nativePages?:()=>Promise<{pages:import("../../src/notes/pages").PageEntry[];exclude:string[]}>,apps?:import("../../src/apps/deviceBridge").DeviceApps):Promise<Response>;
export function syncTables(sql:object, send:(input:unknown)=>Promise<unknown>,audit?:boolean,opts?:SyncTablesOptions):Promise<{changed:boolean;touched:string[];conflicts:unknown[];aborted?:boolean}>;
export function derivedFields(content:string):object;

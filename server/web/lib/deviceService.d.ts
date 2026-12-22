export { default as sqlite } from "sql.js";
export function deviceRequest(req:Request,sql:object,bucket:object,changed:(kind:string,id?:string|null)=>void,zone:string,nativePages?:()=>Promise<{pages:import("../../src/notes/pages").PageEntry[];exclude:string[]}>,apps?:import("../../src/apps/deviceBridge").DeviceApps):Promise<Response>;
export function syncTables(sql:object, send:(input:unknown)=>Promise<unknown>,audit?:boolean):Promise<{changed:boolean;touched:string[];conflicts:unknown[]}>;
export function derivedFields(content:string):object;

export { default as sqlite } from "sql.js";
export function deviceRequest(req:Request,sql:object,bucket:object,changed:(kind:string,id?:string|null)=>void,zone:string):Promise<Response>;

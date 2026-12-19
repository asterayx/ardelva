export type Mark = { id:string; page:number; quote:string; comment:string };
export type Reading = {page:number; marks:Mark[]};
export type ReadingChange = {page:number} | {add:Mark} | {remove:string};

export type Mark = { previous?:string; id:string; page:number; quote:string; comment:string };
export type Reading = {page:number; marks:Mark[]};
export type ReadingChange = {page:number} | {add:Mark;version?:string} | {remove:string;version?:string};

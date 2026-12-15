export type CompanySkill = { id:string; org:string; company:string; space:string; name:string; description:string; brand:boolean };
export type SkillFile = {path:string; text?:string; bytes?:string};
export type CompanySkillContent = {skill:CompanySkill; revision:string; text:string; files:SkillFile[]; brandLink?:string};

export type CompanyBrandPage = {org:string;company:string;space:string;id:string|null;canCreate:boolean};

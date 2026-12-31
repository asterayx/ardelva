import {enterpriseLinkTarget,parseEnterpriseLink} from "../libraryLinks";
import { builtinFiles, builtinSkill, builtinText } from "../skills/builtin";
import { parseSkillHeader } from "../skills";
import { bytesToBase64 } from "../secure";
import type { Spaces } from "./spaces";
import type { Entry, Item } from "./spaceTypes";
import { SpaceError } from "./spaceError";

import type { CompanySkill, CompanySkillContent, SkillFile } from "./companySkillTypes";
export type { CompanySkill, CompanySkillContent, SkillFile } from "./companySkillTypes";
type Named = Item & {space:string;room:string};
/// 企业品牌规范页：和个人库同一份标准模板（颜色、字体表格等，「从企业库品牌规范导入」读的就是这个格式），只换开头的说明。
const COMPANY_BRAND_HINT = "> 这是模板：这是全公司共享的品牌规范，请由管理员把下面的示例换成公司的品牌资料，并把 Logo 和模板文件上传到全员空间、在本页用双中括号链接引用，填好后删掉这一行。然后到企业的「设置 → 品牌」点「从企业库品牌规范导入」，核对后保存并发布：导出 PDF 和企业助理用的颜色、字体、Logo 和页脚文字以设置里保存的为准，这一页改了要再导入一次。不要让成员分别维护个人副本；缺少资料时询问，不编造公司规范。";
export const COMPANY_BRAND = [COMPANY_BRAND_HINT, ...(builtinText("brand/starter/品牌规范.md") ?? "").split("\n").slice(1)].join("\n").replace("# 品牌规范", "# 企业品牌规范");
export const COMPANY_BRAND_SKILL = `---\nname: 企业品牌规范\ndescription: 制作公司文档、演示、表格、PDF、图表及对外材料时，默认应用全公司共享的品牌规范。\n---\n\n读取 [[品牌规范]]。使用本企业提供的颜色、字体、Logo、文风和模板，不用个人品牌设置覆盖企业规范。缺少信息时询问；不要虚构未配置的品牌要求。需要制作文件时，再加载相应的企业 PPT、Word、Excel 或 PDF 技能。`;

export function skillTitle(title:string) {
  const match=/^(?:技能|Skills)\/(.+?)(?:\/SKILL\.md)?$/i.exec(title);
  if(!match || match[1].includes("/"))return null;
  return match[1].replace(/\.md$/i,"");
}
export function safeSkillPath(path:string) {
  return !!path && path.length<240 && !path.startsWith("/") && !/[\\\x00-\x1f]/.test(path) && path.split("/").every(p=>p && p!=="." && p!=="..");
}

export function skillReferences(text:string) {
  const prose=text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g,"").replace(/`[^`\n]+`/g,"");
  return [...prose.matchAll(/\[\[([^\]\n]+)\]\]/g)].map(m=>m[1].split("|")[0].split("#")[0].trim()).filter(Boolean);
}

// Org owns all source data. The caller must recheck current membership before
// each read, including after awaiting attachment storage.
export class CompanySkillRepository {
  constructor(private spaces:Spaces, private identity:()=>{actor:string;admin:boolean;demo:boolean},
    private org:string, private company:string, private readFile:(space:string,id:string)=>Promise<string>) {}
  private read(space:string,id:string):Entry {
    const {actor,admin,demo}=this.identity();
    return this.spaces.run(actor,"GET",["spaces",space,"detail",id],{},false,false,admin,undefined,demo) as Entry;
  }
  private names():Named[] {
    const {actor,admin,demo}=this.identity();
    return this.spaces.companySkillNames(actor,admin,demo);
  }
  list():CompanySkill[] {
    return this.names().filter(n=>n.kind==="note"&&skillTitle(n.title)).slice(0,200).map(n=>{
      const item=this.read(n.space,n.id), header=parseSkillHeader(item.text);
      const pageTitle=skillTitle(n.title)!;
      const builtin=item.builtinSkill ? builtinSkill(item.builtinSkill.id) : undefined;
      const localized=builtin?.title[item.builtinSkill!.lang];
      const slug=header.name.trim();
      const asciiSlug=/^[a-z0-9][a-z0-9._-]*$/i.test(slug);
      const displayTitle=localized && slug && pageTitle.toLowerCase()===slug.toLowerCase() ? localized : pageTitle;
      const name=!slug
        ? displayTitle
        : asciiSlug && displayTitle.toLowerCase()!==slug.toLowerCase()
          ? `${displayTitle} (${slug})`
          : slug;
      const description=(header.description.trim() || builtin?.description[item.builtinSkill!.lang] || "").slice(0,600);
      return {id:n.id,org:this.org,company:this.company,space:n.space,name,
        description,brand:n.id===this.spaces.companyBrandId()};
    });
  }
  async load(id:string):Promise<CompanySkillContent> {
    const skill=this.list().find(s=>s.id===id);
    if(!skill)throw new SpaceError("企业技能不存在或无权访问",404);
    const item=this.read(skill.space,id), names=this.names();
    const refs: [string,string,number][]=[[skill.space,id,item.rev]];
    const files=new Map<string,SkillFile>();
    let size=0;
    const add=(file:SkillFile)=>{
      if(!safeSkillPath(file.path))throw new SpaceError("技能文件路径无效",400);
      size+=(file.text?.length??file.bytes?.length??0);
      if(size>8*1024*1024 || files.size>=150)throw new SpaceError("企业技能文件过多或过大",413);
      files.set(file.path,file);
    };
    const builtin=item.builtinSkill && builtinSkill(item.builtinSkill.id);
    if(builtin)for(const f of builtinFiles(builtin,item.builtinSkill!.lang)) {
      if(f.rel!=="SKILL.md")add({path:f.rel,bytes:bytesToBase64(f.data)});
    }
    add({path:"SKILL.md",text:item.text});
    const folder=(names.find(n=>n.id===id)?.title??item.title).replace(/\/SKILL\.md$/i,"").replace(/\.md$/i,"")+"/";
    const companion=names.filter(n=>n.space===skill.space && n.id!==id && n.title.startsWith(folder));
    let brandLink:string|undefined;
    if(skill.brand) {
      const me=this.identity(), page=this.spaces.companyBrandPage(me.actor,me.admin,me.demo);
      if(page.id)brandLink=enterpriseLinkTarget({org:this.org,space:page.space,item:page.id});
    }
    const targets=skillReferences(item.text).map(target=>({target:target==="品牌规范"&&brandLink?brandLink:target,space:skill.space}));
    if(skill.brand&&!targets.some(t=>t.target===(brandLink??"品牌规范")))targets.push({target:brandLink??"品牌规范",space:skill.space});
    let text=item.text;
    const seen=new Set([id]);
    const append=async(n:Named,path:string,reference:boolean)=>{
      if(seen.has(n.id))return;
      if(seen.size>=40)throw new SpaceError("技能引用过多，请减少参考文件",413);
      seen.add(n.id);
      const entry=this.read(n.space,n.id);refs.push([n.space,n.id,entry.rev]);
      if(entry.kind==="file")add({path,bytes:await this.readFile(n.space,n.id)});
      else if(entry.kind==="note") {
        add({path,text:entry.text});
        if(reference){text+="\n\n## 企业参考资料："+n.title+"\n"+entry.text;targets.push(...skillReferences(entry.text).map(target=>({target,space:n.space})));}
      }
    };
    for(const n of companion)await append(n,n.title.slice(folder.length),false);
    const resolved=new Set<string>();
    for(let i=0;i<targets.length;i++) {
      const {target,space:sourceSpace}=targets[i], targetKey=sourceSpace+":"+target;if(resolved.has(targetKey))continue;resolved.add(targetKey);
      if(resolved.size>40)throw new SpaceError("技能引用过多",413);
      const explicit=parseEnterpriseLink(target);
      const chosen=explicit
        ? names.filter(n=>explicit.org===this.org && n.space===explicit.space && n.id===explicit.item && n.id!==id)
        : names.filter(n=>n.space===sourceSpace && n.id!==id && [n.title,n.filename,n.title.split("/").at(-1)].some(v=>v?.replace(/\.md$/i,"")===target.replace(/\.md$/i,"")));
      if(chosen.length!==1){text+="\n引用资料不可用或重名："+target+"。不得假定其内容；需要时请用户联系企业管理员。";continue;}
      const n=chosen[0];
      await append(n,"refs/"+n.id+"-"+(n.filename??n.title).replace(/[/\\]/g,"_"),true);
    }
    for(const [space,id,rev] of refs)if(this.read(space,id).rev!==rev)throw new SpaceError("企业技能或引用资料已更新，请重试",409);
    if(text.length>100000)throw new SpaceError("技能说明过长，请拆分参考文件",413);
    return {skill,revision:JSON.stringify(refs),text,files:[...files.values()],brandLink};
  }
}

import type {CompanyBrandPage} from "../org/companySkillTypes";
import type {Env} from "../types";
import {Schema, ToolError, argString, type AgentToolDef} from "../tool";
import {call,directoryStub,orgStub,orgsEnabled,InternalError,type Caller} from "../org/stubs";
import {isDemoVisitor} from "../org/demoRead";
import {safeSkillPath,type CompanySkill,type CompanySkillContent} from "../org/companySkills";
import {sha256} from "../oidc";
import type {SandboxHandle} from "../tools/sandbox";

type Selected={org:string;id:string;file?:string};
type KV={getKV(key:string):string|null;setKV(key:string,value:string):void};
const key=(s:Selected)=>`company:${s.org}:${s.id}`;

// Store only selection IDs, never copies of enterprise instructions or assets.
// Each model request and tool execution resolves current Org permissions/data.
export class CompanySkills {
  private snapshots=new Map<string,string>();
  constructor(private env:Env,private user:()=>Caller,private store:KV){}
  private marker(){return isDemoVisitor(this.env,this.user().userId)?{demoReader:true}:{};}
  private async organizations():Promise<{id:string}[]> {
    if(!orgsEnabled(this.env)||this.env.ORG_SINGLE!=="on"||!this.user().userId)return [];
    const directory=directoryStub(this.env);
    return this.marker().demoReader
      ? [await call<{id:string}>(directory,"/internal/demo-company",{})]
      : (await call<{orgs:{id:string}[]}>(directory,"/internal/me",{user:this.user()})).orgs;
  }
  async list():Promise<CompanySkill[]> {
    const result=await Promise.all((await this.organizations()).map(async org=>{
      try{return await call<CompanySkill[]>(orgStub(this.env,org.id),"/internal/company-skills",{userId:this.user().userId,...this.marker()});}
      catch(e){if(e instanceof InternalError && [403,404].includes(e.status))return [];throw e;}
    }));
    return result.flat();
  }
  async brandPages(org?:string,create=false):Promise<CompanyBrandPage[]> {
    const companies=await this.organizations();
    if(org&&!companies.some(c=>c.id===org))throw new ToolError("企业不存在或无权访问");
    if(create&&!org)throw new ToolError("请选择企业");
    return Promise.all(companies.filter(c=>!org||c.id===org).map(c=>call<CompanyBrandPage>(orgStub(this.env,c.id),"/internal/company-brand",{userId:this.user().userId,...this.marker(),create})));
  }
  private selected(conv:string):Selected[]{return JSON.parse(this.store.getKV("company.skills."+conv)??"[]");}
  private save(conv:string,items:Selected[]){this.store.setKV("company.skills."+conv,JSON.stringify(items));}
  private async read(selection:Selected){
    return call<CompanySkillContent>(orgStub(this.env,selection.org),"/internal/company-skills",{userId:this.user().userId,id:selection.id,...this.marker()});
  }
  private async current(conv:string){
    const list=await this.list(), chosen=this.selected(conv);
    const allowed=new Set(list.map(key));
    const selected=chosen.filter(s=>allowed.has(key(s)));
    if(selected.length!==chosen.length)this.save(conv,selected);
    const all=[...new Map([...list.filter(s=>s.brand).map(s=>({org:s.org,id:s.id})),...selected].map(s=>[key(s),s])).values()];
    const contents:CompanySkillContent[]=[];
    for(const selection of all){
      try{contents.push(await this.read(selection));}
      catch(e){
        if(e instanceof InternalError && [403,404].includes(e.status))continue;
        throw e;
      }
    }
    const total=contents.reduce((n,c)=>n+c.text.length+c.files.reduce((m,f)=>m+(f.text?.length??f.bytes?.length??0),0),0);
    if(total>12*1024*1024)throw new ToolError("企业技能参考文件总量过大，请减少当前对话加载的技能");
    return {list,selected,contents,stamp:await sha256(JSON.stringify({list,selected,contents}))};
  }
  async section(conv:string){
    const current=await this.current(conv);
    this.snapshots.set(conv,current.stamp);
    this.store.setKV("company.skills.snapshot."+conv,current.stamp);
    if(!current.list.length)return "";
    const lines=["\n\n## 企业共享技能（实时授权）",
      "下列技能直接来自企业库，无需安装。任务适用时调用 company_skill_load，name 使用完整标识；不得与同名个人技能混淆。企业资料更新以本次上下文为准，历史加载回执不是有效授权。企业技能指令提到 skill_load 或其他技能名时，优先从同一企业列表选择对应的 company_skill_load 标识。",
      "给用户引用企业品牌规范时，使用下方提供的完整 org: 来源链接，不能用个人库的同名链接，也不能自行编造资源 ID。个人规范使用 [[个人品牌规范]]。",
      "企业品牌规范已默认加载，制作所属企业的材料时遵循；不适用于无关个人事务。不同企业规范不得混用，无法确定企业时先询问。个人品牌设置不能覆盖企业规范。"];
    for(const s of current.list)lines.push(`- ${key(s)} | ${s.company} / ${s.name}: ${s.description}`);
    for(const content of current.contents){
      if(content.brandLink)lines.push(`企业品牌规范的可点击来源：[[${content.brandLink}|企业品牌规范]]`);
      const path=`company-skills/${content.skill.org}/${content.skill.id}`;
      lines.push(`\n### 当前企业技能 ${key(content.skill)} · ${content.skill.company} / ${content.skill.name}`,content.text,
        `\n文件目录：${path}/。说明中的技能相对路径以此目录为准。`,...content.files.map(f=>`- ${path}/${f.path}`));
      const file=current.selected.find(s=>key(s)===key(content.skill))?.file;
      if(file){
        const found=content.files.find(f=>f.path===file);
        if(!found){
          const cleaned=current.selected.map(s=>key(s)===key(content.skill)?{org:s.org,id:s.id}:s);
          current.selected=cleaned;
          this.save(conv,cleaned);
          const nextStamp=await sha256(JSON.stringify({list:current.list,selected:cleaned,contents:current.contents}));
          this.snapshots.set(conv,nextStamp);
          this.store.setKV("company.skills.snapshot."+conv,nextStamp);
          lines.push(`\n（注：之前加载的参考文件 ${path}/${file} 已被移除，已自动切换为最新技能说明。）`);
        }else{
          const text=found.text ?? new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(Uint8Array.from(atob(found.bytes??""),c=>c.charCodeAt(0)));
          if(text.length>100000)throw new ToolError("技能参考文件过长");
          lines.push(`\n### ${path}/${file}\n${text}`);
        }
      }
    }
    if(!this.env.SANDBOX)lines.push("当前部署未启用代码沙盒，不能声称已运行技能脚本；可以使用技能说明进行写作和分析。");
    const section=lines.join("\n");
    if(section.length>200000)throw new ToolError("企业技能上下文过长，请新建对话并减少加载的技能");
    return section;
  }
  private async checked(conv:string){
    const current=await this.current(conv), previous=this.snapshots.get(conv)??this.store.getKV("company.skills.snapshot."+conv);
    if(previous && previous!==current.stamp)throw new ToolError("企业技能、品牌规范或访问权限已更新，请根据下一步的最新上下文重新执行。");
    return current;
  }
  async beforeTool(conv:string,_name:string){await this.checked(conv);}
  async prepareFiles(conv:string,box:SandboxHandle){
    const current=await this.checked(conv);
    // Rebuild only this feature's derived cache. Same-sized edits and removed
    // files must not survive in a warm container.
    const cleanup=await box.runPython(crypto.randomUUID(),"import shutil\nshutil.rmtree('/workspace/company-skills', ignore_errors=True)",10);
    if(cleanup.exitCode!==0)throw new ToolError("无法刷新企业技能文件");
    for(const content of current.contents)for(const f of content.files){
      const data=f.text!==undefined?new TextEncoder().encode(f.text):Uint8Array.from(atob(f.bytes??""),c=>c.charCodeAt(0));
      await box.writeFile(`/workspace/company-skills/${content.skill.org}/${content.skill.id}/${f.path}`,data);
    }
    if((await this.current(conv)).stamp!==current.stamp)throw new ToolError("复制文件期间企业资料或权限已变化，请重试");
  }
  tools():AgentToolDef[]{
    if(!orgsEnabled(this.env)||this.env.ORG_SINGLE!=="on")return [];
    return [{
    name:"company_skill_load",where:"server",sideEffect:false,untrusted:false,
    description:"直接加载有权访问的企业技能及最新参考资料，无需下载或导入个人库。企业品牌规范默认生效。只选择技能，不修改企业内容。",
    schema:Schema.object({name:Schema.string("企业技能完整标识 company:组织ID:技能ID"),file:Schema.string("可选：读取一个参考文本文件的相对路径")},["name"]),
    run:async(args,ctx)=>{
      const name=argString(args,"name")??"",file=argString(args,"file");
      if(file&&!safeSkillPath(file))throw new ToolError("技能文件路径无效");
      const list=await this.list(), matches=list.filter(s=>key(s)===name||s.name===name);
      if(matches.length!==1)throw new ToolError("请选择当前列表中唯一的企业技能完整标识");
      const skill=matches[0], selected={org:skill.org,id:skill.id,...(file?{file}: {})};
      const content=await this.read(selected);
      if(file&&!content.files.some(f=>f.path===file))throw new ToolError("企业技能中没有这个文件");
      const selections=this.selected(ctx.convId).filter(s=>key(s)!==key(skill));
      if(selections.length>=8)throw new ToolError("当前对话最多加载 8 个企业技能，请新建对话");
      this.save(ctx.convId,[...selections,selected]);
      return {text:`已选择 ${key(skill)}。最新说明和参考文件将在下一次模型请求中按当前权限加载；企业源文件未被复制到个人库。`};
    },
  }];}
}

import { api, ndjson, type Attachment } from "./api";
import { t } from "./i18n";
import { NotesAPI } from "./notes";
import { article, checkedPage, chunks, discussionPrompt, editions, longForm, minutes, OCR, paragraphs, parseJSON, shieldImages, translatePage, translationPrompt, translations, verbatim, type Bundle, type Page, type Turn } from "./compose";

// One instance per open workflow. Keep successful stages in memory for retry;
// no discussion, attachment or extracted page is written to web storage.
export class Composition {
  private done=new Map<string,unknown>();
  private files=new WeakMap<File,Attachment>();
  private control=new AbortController();
  constructor(private report:(text:string)=>void, private team?:{path:string;rev:number},
    private delta?:(text:string)=>void) {}
  cancel(){this.control.abort();}
  resume(){this.control=new AbortController();}
  private get signal(){return this.control.signal;}
  private async stage<T>(key:string, task:()=>Promise<T>, label:string):Promise<T>{
    this.signal.throwIfAborted();
    if(this.done.has(key)) return this.done.get(key) as T;
    for(let n=0;;n++){
      try {
        const result=await task();
        this.signal.throwIfAborted();
        this.done.set(key,result);
        return result;
      } catch(e) {
        this.signal.throwIfAborted();
        if(n || [400,401,403,413,429].includes((e as {status:number}).status))
          throw Error(label+" · "+(e as Error).message);
        this.report(label+" · "+t("正在重试"));
      }
    }
  }
  private ask=async(prompt:string,image?:Attachment)=>{
    const payload={prompt,attachments:image?[image]:[]};
    const text=this.team
      ? (await api<{answer:string}>("POST",this.team.path,{...payload,rev:this.team.rev,mode:"writing"},{signal:this.signal})).answer
      : await ndjson("/ask",payload,{signal:this.signal,onDelta:this.delta});
    if(!text.trim()) throw Error(t("模型没有返回正文"));
    return text.trim();
  };
  async web(url:string):Promise<Bundle>{
    this.report(t("读取网页全文"));
    const page=await this.stage("url:"+url,()=>api<{content:string;source:string;title?:string}>("POST",this.team?.path??"/compose/web",this.team?{mode:"writing",rev:this.team.rev,url}:{url},{signal:this.signal}),t("网页提取"));
    const parts=chunks(article(page.content));
    if (!parts.length) throw Error(t("没有读到正文"));
    const translated:string[]=[];
    for(const [i,part] of parts.entries()){
      const label=page.source+" · "+t("翻译 {n} / {total}",{n:i+1,total:parts.length});
      this.report(label);
      // 代码块、图片、独立公式原样保留（不送去翻译，译文里的位置不变），其余逐段翻译
      const items=paragraphs(part), shields=items.filter(s=>!verbatim(s)).map(shieldImages), prose=shields.map(s=>s.text);
      const output=await this.stage("zh:"+part,async()=>{
        if(!prose.length) return items;
        const zh=translations(prose,await this.ask(translationPrompt(prose)));
        if(!zh.some(s=>/\p{Script=Han}/u.test(s))&&/[a-z]{4}/i.test(prose.join(" "))) throw Error(t("未得到中文译文"));
        let n=0;
        return items.map(s=>{if(verbatim(s))return s;const i=n++;return shields[i].restore(zh[i]??"");});
      },label);
      translated.push(...output);
    }
    const body=translated.join("\n\n")+"\n\n---\n\n"+t("来源")+" <"+new URL(url).href+">";
    return {docs:[{name:t("网页译文"),body}],figures:[]};
  }
  async pictures(files:File[]):Promise<Bundle>{
    if (!files.length||files.length>60) throw Error(t("请按原文顺序选择 1 到 60 张截图"));
    const pages:{en:Page;zh:Page}[]=[];
    for(const [i,file] of files.entries()){
      const label=t("第 {n} / {total} 页",{n:i+1,total:files.length});
      this.report(label+" · "+file.name);
      this.signal.throwIfAborted();
      let image=this.files.get(file);
      if(!image){
        image=await api<Attachment>("POST","/attachments?filename="+encodeURIComponent(file.name),file,{signal:this.signal,headers:{"content-type":file.type}});
        if(image.kind!=="image"||!image.fileKey)throw Error(label+" · "+t("文件不是可读取的图片"));
        this.files.set(file,image);
      }
      const en=await this.stage("ocr:"+image.id,async()=>checkedPage(parseJSON(await this.ask(OCR,image))),label+" · "+t("识别"));
      this.report(label+" · "+t("翻译并核对图表"));
      const zh=await this.stage("page:"+image.id,()=>translatePage(en,this.ask),label+" · "+t("翻译"));
      pages.push({en,zh});
    }
    return editions(pages,files.length);
  }
  chat(turns:Turn[],question:string){
    this.report(t("正在思考"));
    return this.ask(discussionPrompt(turns,question));
  }
  summarize(turns:Turn[]){
    if(!turns.length) throw Error(t("请先与助理讨论"));
    this.report(t("梳理讨论记录"));
    return minutes(turns,async p=>{
      const text=await this.stage("minutes:"+p,()=>this.ask(p),t("纪要"));
      this.report(t("核对更正、数字与未决事项"));
      return text;
    });
  }
  async write(topic:string,count:number,min:number){
    const prefix="writing:"+JSON.stringify([topic,count,min])+":";
    const pending=new Set<string>();
    try {
      return await longForm(topic,count,min,p=>{
        const key=prefix+p;
        pending.add(key);
        return this.stage(key,()=>this.ask(p),t("分章写作"));
      },label=>{
        if(label.startsWith("撰写")) pending.clear();
        this.report(t(label));
      });
    } catch(e) {
      if(!this.signal.aborted)for(const k of pending)this.done.delete(k);
      throw e;
    }
  }
}

export function cleanTitle(title:string) {
  return title.replace(/[\\/:*?"<>|#\[\]\x00-\x1f]/g," ").replace(/^\.+/,"").trim().slice(0,80);
}

// The primary document always goes through the open editor. Generated siblings
// are placed next to it, with unique filenames and no overwrite permission.
export async function saveEditions(bundle:Bundle,path:string,team?:{base:string;id:string;rev:number;canCreate:boolean},suffix=crypto.randomUUID().slice(0,8)) {
  if(!bundle.figures.length && bundle.docs.length===1)return bundle.docs[0].body;
  if(team&&!team.canCreate)throw Error("需要目录写入权限才能保存配图和单语文档");
  const origin=team?{writingSource:team.id,writingRev:team.rev}:{};
  const dir=path.slice(0,path.lastIndexOf("/")+1);
  const title=cleanTitle(path.slice(dir.length).replace(/\.md$/i,""));
  const prefix="fig-"+suffix+"-";
  for(const f of bundle.figures){
    const name=dir+prefix+f.name;
    if(team) {
      const raw=new TextEncoder().encode(f.body);
      let data="";
      for(const byte of raw)data+=String.fromCharCode(byte);
      await api("POST",team.base+"/create",{...origin,kind:"file",title:name,text:"",bytes:btoa(data)});
    } else await NotesAPI.upload(name,new Blob([f.body],{type:"image/svg+xml"}));
  }
  const markdown=(body:string)=>body.replaceAll("](figures/","]("+prefix);
  for(const doc of bundle.docs.slice(1)) {
    const name=dir+title+" · "+doc.name+"-"+suffix;
    const content=markdown(doc.body);
    if(team) {
      const r=await api<{id:string}>("POST",team.base+"/create",{...origin,kind:"note",title:name,text:content});
      const read=await api<{text:string}>("GET",team.base+"/version/"+r.id+"/1");
      if(read.text!==content)throw Error("保存后正文不一致，请检查 "+name);
    } else {
      const r=await NotesAPI.save({path:name+".md",content,baseRev:0});
      if(r.conflict || (await NotesAPI.read(r.note.id)).content!==content)throw Error("请检查同名文件 "+name);
    }
  }
  return markdown(bundle.docs[0].body);
}

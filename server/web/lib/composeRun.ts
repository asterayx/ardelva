import { api, ndjson, type Attachment } from "./api";
import { NotesAPI } from "./notes";
import { article, checkedPage, chunks, discussionPrompt, editions, longForm, minutes, OCR, parseJSON, translatePage, translationPrompt, translations, type Bundle, type Page, type Turn } from "./compose";

// One instance per open workflow. Keep successful stages in memory for retry;
// no discussion, attachment or extracted page is written to web storage.
export class Composition {
  private done=new Map<string,unknown>();
  private files=new WeakMap<File,Attachment>();
  private control=new AbortController();
  constructor(private report:(text:string)=>void) {}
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
        this.report(label+" · 正在重试");
      }
    }
  }
  private ask=async(prompt:string,image?:Attachment)=>{
    const text=await ndjson("/ask",{prompt,attachments:image?[image]:[]},{signal:this.signal});
    if(!text.trim()) throw Error("模型没有返回正文");
    return text.trim();
  };
  async web(url:string):Promise<Bundle>{
    this.report("读取网页全文");
    const page=await this.stage("url:"+url,()=>api<{content:string;source:string;title?:string}>("POST","/compose/web",{url},{signal:this.signal}),"网页提取");
    const parts=chunks(article(page.content));
    if (!parts.length) throw Error("没有读到正文");
    const translated:string[]=[];
    for(const [i,part] of parts.entries()){
      const label=page.source+" · 翻译 "+(i+1)+" / "+parts.length;
      this.report(label);
      const items=part.split(/\n\n/);
      const output=await this.stage("zh:"+part,async()=>{
        const zh=translations(items,await this.ask(translationPrompt(items)));
        if(!zh.some(s=>/\p{Script=Han}/u.test(s))&&/[a-z]{4}/i.test(part)) throw Error("未得到中文译文");
        return zh;
      },label);
      translated.push(...output);
    }
    const body=translated.join("\n\n")+"\n\n---\n\n来源 <"+new URL(url).href+">";
    return {docs:[{name:"网页译文",body}],figures:[]};
  }
  async pictures(files:File[]):Promise<Bundle>{
    if (!files.length||files.length>60) throw Error("请按原文顺序选择 1 到 60 张截图");
    const pages:{en:Page;zh:Page}[]=[];
    for(const [i,file] of files.entries()){
      const label="第 "+(i+1)+" / "+files.length+" 页";
      this.report(label+" · "+file.name);
      this.signal.throwIfAborted();
      let image=this.files.get(file);
      if(!image){
        image=await api<Attachment>("POST","/attachments?filename="+encodeURIComponent(file.name),file,{signal:this.signal,headers:{"content-type":file.type}});
        if(image.kind!=="image"||!image.fileKey)throw Error(label+" · 文件不是可读取的图片");
        this.files.set(file,image);
      }
      const en=await this.stage("ocr:"+image.id,async()=>checkedPage(parseJSON(await this.ask(OCR,image))),label+" · 识别");
      this.report(label+" · 翻译并核对图表");
      const zh=await this.stage("page:"+image.id,()=>translatePage(en,this.ask),label+" · 翻译");
      pages.push({en,zh});
    }
    return editions(pages,files.length);
  }
  chat(turns:Turn[],question:string){
    this.report("正在思考");
    return this.ask(discussionPrompt(turns,question));
  }
  summarize(turns:Turn[]){
    if(!turns.length) throw Error("请先与助理讨论");
    this.report("梳理讨论记录");
    return minutes(turns,async p=>{
      const text=await this.stage("minutes:"+p,()=>this.ask(p),"纪要");
      this.report("核对更正、数字与未决事项");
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
        return this.stage(key,()=>this.ask(p),"分章写作");
      },label=>{
        if(label.startsWith("撰写")) pending.clear();
        this.report(label);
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

export async function archive(bundle:Bundle,title:string,folder:string,step:(s:string)=>void) {
  const saved=[];
  for(const [i,f] of bundle.figures.entries()){
    step("保存插图 "+(i+1)+" / "+bundle.figures.length);
    await NotesAPI.upload(folder+"/figures/"+f.name,new Blob([f.body],{type:"image/svg+xml"}));
  }
  for(const doc of bundle.docs){
    step("保存并读回 · "+doc.name);
    const path=folder+"/"+title+(bundle.docs.length>1?" · "+doc.name:"")+".md";
    const result=await NotesAPI.save({path,content:doc.body,baseRev:0});
    if(result.conflict) throw Error("存在同名文件，未覆盖");
    const {content}=await NotesAPI.read(result.note.id);
    if(content!==doc.body) throw Error("保存后正文不一致，请检查 "+path);
    saved.push({name:doc.name,id:result.note.id});
  }
  return saved;
}

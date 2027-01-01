import { legacyPages } from "../../src/notes/documentBrief";
import type { NoteMeta } from "./notes";
import { APIError, apiResponse } from "./api";

export interface Reader {
  count: number;
  draw(index: number, canvas: HTMLCanvasElement, host: HTMLElement, signal?: AbortSignal): Promise<void>;
  text(index: number): Promise<string>;
  close(): void;
}

export async function openReader(note: NoteMeta, controller = new AbortController()): Promise<Reader> {
  const fetchBytes=async(begin?:number,end?:number)=>{
    const path="/notes/raw?"+new URLSearchParams({id:note.id,hash:note.hash});
    const r=await apiResponse("GET",path,undefined,{signal:controller.signal,
      headers:begin===undefined ? {} : {Range:"bytes="+begin+"-"+(end!-1)}});
    if(begin!==undefined && r.status!==206) throw Error("Range unavailable");
    const data=await r.arrayBuffer();
    if(begin!==undefined && data.byteLength!==end!-begin) throw Error("Incomplete range");
    return data;
  };
  return openDocumentReader({ filename: note.path, size: note.size, fetchBytes, supportsRange: true }, controller);
}

export async function openBlobReader(
  filename: string,
  load: (signal: AbortSignal) => Promise<ArrayBuffer>,
  controller = new AbortController(),
): Promise<Reader> {
  return openDocumentReader({ filename, size: 0, fetchBytes: () => load(controller.signal), supportsRange: false }, controller);
}

async function openDocumentReader(
  { filename, size, fetchBytes, supportsRange }: {
    filename: string;
    size: number;
    fetchBytes: (begin?: number, end?: number) => Promise<ArrayBuffer>;
    supportsRange: boolean;
  },
  controller: AbortController,
): Promise<Reader> {
  const mobile = matchMedia("(max-width:820px), (pointer:coarse)").matches;
  const width=mobile ? Math.min(1200,Math.max(720,Math.ceil(innerWidth*Math.min(devicePixelRatio,2)))) : 1800;
  if (/\.pdf$/i.test(filename)) {
    const [pdf, worker] = await Promise.all([import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")]);
    pdf.GlobalWorkerOptions.workerSrc = worker.default;
    const read=async(begin?:number,end?:number)=>{
      for(let attempt=0;;attempt++){
        controller.signal.throwIfAborted();
        try { return await fetchBytes(begin,end); }
        catch(e) {
          if(begin===undefined || controller.signal.aborted || attempt>=2 ||
             (e instanceof APIError && e.status<500 && e.status!==408)) throw e;
          await new Promise(resolve=>setTimeout(resolve,250*(attempt+1)));
        }
      }
    };
    const chunk=256*1024;
    const range=supportsRange && size>2*1024*1024
      ? new pdf.PDFDataRangeTransport(size,new Uint8Array(await read(0,chunk))) : undefined;
    const loading = pdf.getDocument({
      ...(range ? {range,rangeChunkSize:chunk,disableStream:true,disableAutoFetch:true} : {data:await read()}),
      useSystemFonts:true, maxImageSize:24000000, canvasMaxAreaInBytes:mobile?8*1024*1024:32*1024*1024
    });
    if(range) {
      range.abort=()=>controller.abort();
      range.requestDataRange=(start,end)=>{
        void read(start,end).then(bytes=>{
          if(!controller.signal.aborted) range.onDataRange(start,new Uint8Array(bytes));
        }).catch(()=>{if(!controller.signal.aborted)void loading.destroy();});
      };
    }
    const texts=new Map<number,string>();
    let remaining=4*1024*1024;
    const doc = await loading.promise.catch(e => { void loading.destroy(); throw e; });
    return {
      count: doc.numPages,
      async draw(i, canvas, _host, signal) {
        const page = await doc.getPage(i + 1);
        if(signal?.aborted) return;
        const unit = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(width / unit.width, (mobile ? 1600 : 3000) / unit.height) });
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const task = page.render({canvas, viewport});
        const cancel = () => task.cancel();
        signal?.addEventListener("abort",cancel);
        try { await task.promise; } finally {
          signal?.removeEventListener("abort",cancel);
          page.cleanup();
        }
      },
      async text(i) {
        const saved=texts.get(i);
        if(saved!==undefined)return saved;
        const page = await doc.getPage(i + 1);
        const text=(await page.getTextContent()).items.map(t => "str" in t ? t.str : "").join(" ");
        if(text.length<=remaining){texts.set(i,text);remaining-=text.length;}
        return text;
      },
      close() { controller.abort(); void loading.destroy(); }
    };
  }
  const data=await fetchBytes();
  if (/\.ppt$/i.test(filename)) {
    const {createPptViewer} = await import("@file-viewer/ppt");
    const runtime = await createPptViewer({ worker:false });
    const doc = await runtime.open(data).catch(async e => { await runtime.close(); throw e; });
    const pages = legacyPages(doc.model.slides);
    return {
      count:doc.slideCount,
      async draw(i,canvas,_host,signal) {
        if(signal?.aborted)return;
        // releaseSlide clears the renderer-owned buffer. Keep a detached copy for display.
        const buffer = document.createElement("canvas");
        try {
          await doc.renderSlide(i,buffer,{scale:Math.min(width,1600)/Math.max(doc.width,doc.height),pixelRatio:1});
          if(signal?.aborted)return;
          canvas.width=buffer.width;
          canvas.height=buffer.height;
          canvas.getContext("2d")!.drawImage(buffer,0,0);
        } finally {
          buffer.width=buffer.height=0;
          await doc.releaseSlide(i);
        }
      },
      async text(i) { return pages[i]; },
      close() { void runtime.close(); }
    };
  }
  const [{PptxDocument,PptxViewer},worker,styles] = await Promise.all([
    import("@file-viewer/pptx"), import("@file-viewer/pptx/worker/pptx.worker.js?url"), import("@file-viewer/pptx/styles.css?inline")
  ]);
  await import("@file-viewer/capability-pptx-charts");
  const doc = await PptxDocument.open(data.slice(0),{workerUrl:worker.default});
  let viewer: Awaited<ReturnType<typeof PptxViewer.open>> | undefined;
  let pages: Promise<string[]> | undefined;
  let released=false;
  const extract=async()=>{
    const {officeToMarkdown}=await import("../../src/attach/office");
    let texts:string[]=[];
    await officeToMarkdown(new Uint8Array(data),"pptx",{capture:d=>{if(d.kind==="pptx")texts=d.parts;}});
    return texts;
  };
  return {
    count:doc.slideCount,
    async draw(i,_,host) {
      host.style.aspectRatio=doc.slideDimensions.width+"/"+doc.slideDimensions.height;
      const root=host.attachShadow({mode:"open"});
      const style=document.createElement("style");
      style.textContent=styles.default;
      const target=document.createElement("div");
      target.style.cssText="width:100%;height:100%;color:#000;background:#fff";
      root.append(style,target);
      viewer?.destroy();
      const current=await PptxViewer.open(doc,target,{styleRoot:root,mode:"single",slides:[i+1],initialSlide:i+1,
        mediaProcess:false,interactive:false,externalLinkPolicy:"block",fitMode:"contain"});
      if(released || !host.isConnected) current.destroy();
      else viewer=current;
    },
    async text(i){return (await (pages??=extract()))[i]??"";},
    close(){released=true;viewer?.destroy();doc.destroy();}
  };
}

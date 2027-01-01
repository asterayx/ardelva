// 个人笔记的附件在浏览器里的上传和下载：
// - 超过上限的附件和导入文件，选完就说明上限，不发上传请求（#148、#111）
// - 传到一半切到别的笔记或者刷新，不悄悄丢掉（#147）
// - 下载要等的时候有提示（#146）
// PERSONAL_STORAGE=server：个人库直接读写服务器，上传请求能在网络上看到。
import assert from "node:assert/strict";
import {closeSync,ftruncateSync,mkdtempSync,openSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startDevServer,launchBrowser} from "./embed/host.mjs";

const MiB=1024*1024;
const dir=mkdtempSync(join(tmpdir(),"ardelva-note-attachments-"));
// 稀疏文件：只占文件名那么点磁盘
const sparse=(name,size)=>{const path=join(dir,name),fd=openSync(path,"w");ftruncateSync(fd,size);closeSync(fd);return path};
const dev=await startDevServer(19210,"note-attachments",{},"PERSONAL_STORAGE=server\n");
let browser;
try {
  const {note}=await dev.api("PUT","/notes/file",{path:"上传.md",baseRev:0,content:"# 上传\n\n"});
  const {note:other}=await dev.api("PUT","/notes/file",{path:"另一篇.md",baseRev:0,content:"# 另一篇\n\n"});
  browser=await launchBrowser();
  const p=await browser.newPage({locale:"zh-CN",viewport:{width:1280,height:900}});
  p.setDefaultTimeout(15000);
  const errors=[],uploads=[];
  p.on("pageerror",e=>errors.push(e.message));
  p.on("request",r=>{if(/\/api\/notes\/(blob|import)/.test(r.url()))uploads.push(r.url())});
  await p.goto(dev.base+"/notes/"+note.id);
  await p.getByPlaceholder("访问令牌").fill(dev.token);
  await p.getByRole("button",{name:"进入",exact:true}).click();
  await p.locator(".note-editor .cm-content").waitFor();
  const drop=(name,size)=>p.locator(".note-editor").evaluate((el,[name,size])=>{
    const dataTransfer=new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array(size)],name,{type:"application/octet-stream"}));
    const rect=el.getBoundingClientRect();
    el.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer,clientX:rect.left+20,clientY:rect.bottom-5}));
  },[name,size]);

  // 附件：50 MiB 以内照常上传，超过的当场提示，占位去掉
  await drop("firmware.bin",50*MiB+1);
  await p.getByText("「firmware.bin」有 50.0 MB，超过单个附件的上限（50 MB），没有上传").waitFor();
  assert.equal(await p.locator(".cm-uploading").count(),0);
  assert.deepEqual(uploads,[]);
  await drop("small.bin",2048);
  await p.locator(".cm-content").getByText("small.bin").waitFor();
  assert.equal(uploads.length,1);
  console.log("PASS oversized attachment is refused before upload with the limit in the message");

  // 导入：单个文档 50 MiB，.zip 100 MiB
  uploads.length=0;
  const dialog=p.locator(".modal").filter({hasText:"导入文档"});
  const files=[sparse("market.zip",100*MiB+1),sparse("manual.pdf",50*MiB+1),sparse("long.md",MiB+1)];
  const choose=async()=>{
    const chooser=p.waitForEvent("filechooser");
    await p.locator(".sidebar-main .nav-actions button").first().click();
    await p.getByText("导入文档…").click();
    return chooser;
  };
  await (await choose()).setFiles(files);
  await dialog.getByText("market.zip：文件有 100.0 MB，超过上限（单个文档最多 50 MB，.zip 最多 100 MB）").waitFor();
  await dialog.getByText("manual.pdf：文件有 50.0 MB，超过上限（单个文档最多 50 MB，.zip 最多 100 MB）").waitFor();
  // Markdown 导入就是一篇笔记：超过单篇笔记的 1 MB 也不上传
  await dialog.getByText("long.md：文件有 1.0 MB，超过单篇笔记的上限（1 MB），请拆成几篇再导入").waitFor();
  assert.deepEqual(uploads,[]);
  assert.deepEqual(errors,[]);
  console.log("PASS oversized import is refused before upload with both limits in the message");

  await dialog.getByRole("button",{name:"关闭"}).click();
  // 连续三次分别选择同一文件，每次都必须完成一次独立导入。
  const cancelled=await choose();
  await cancelled.element().evaluate(el=>el.dispatchEvent(new Event("cancel")));
  assert.equal(await cancelled.element().evaluate(el=>el.isConnected),false);
  const doc={name:"repeat.md",mimeType:"text/markdown",buffer:Buffer.from("# repeat")};
  for(let i=1;i<=3;i++){
    await (await choose()).setFiles(doc);
    await dialog.getByText(/导入了 1 篇笔记/).waitFor();
    await dialog.getByRole("button",{name:"关闭"}).click();
    assert.equal(uploads.length,i);
  }
  // 多选时第二个文件读不了，仍应显示结果，下一批也能正常导入。
  await p.evaluate(()=>{
    const slice=File.prototype.slice;
    File.prototype.slice=function(...args){
      const part=slice.apply(this,args);
      if(this.name==="broken.md"){
        File.prototype.slice=slice;
        part.arrayBuffer=()=>Promise.reject(new Error("模拟文件读取失败"));
      }
      return part;
    };
  });
  await (await choose()).setFiles([doc,{...doc,name:"broken.md",buffer:Buffer.alloc(MiB+1)}]);
  await dialog.getByText(/broken.md：模拟文件读取失败/).waitFor();
  await dialog.getByRole("button",{name:"关闭"}).click();
  await (await choose()).setFiles(doc);
  await dialog.getByText(/导入了 1 篇笔记/).waitFor();
  await dialog.getByRole("button",{name:"关闭"}).click();
  assert.equal(uploads.length,5);
  assert.deepEqual(errors,[]);
  console.log("PASS repeated imports and recovery from file read failure");

  await p.route("**/api/notes/blob*",async route=>{await new Promise(done=>setTimeout(done,1500));await route.continue().catch(()=>{})});
  await drop("slow.bin",1024);
  await p.locator(".cm-uploading").waitFor();
  await p.locator(`.tree-row[data-tree-key="${other.id}"]`).click();
  await p.waitForURL("**/notes/"+other.id);
  await p.locator(".float-tip").getByText("「slow.bin」传完了，但那篇笔记已经关掉，没有插进正文。在笔记里输入 [[slow.bin]] 就能引用它").waitFor();
  assert.ok((await dev.api("GET","/notes")).changes.some(n=>n.path.endsWith("/slow.bin")&&!n.deleted));
  await p.locator(".note-editor .cm-content").waitFor();
  await drop("lost.bin",1024);
  await p.locator(".cm-uploading").waitFor();
  const asked=[];
  p.on("dialog",d=>{asked.push(d.type());void d.accept()});
  await p.reload();
  assert.deepEqual(asked,["beforeunload"]);
  await p.locator(".note-editor .cm-content").waitFor();
  await p.unroute("**/api/notes/blob*");
  // 没有在传的文件时刷新不问
  await p.reload();
  assert.deepEqual(asked,["beforeunload"]);
  // 刷新后编辑器装好了才能拖进文件，否则拖放没人接、不会开始上传（CI 机器慢时会漏）
  await p.locator(".note-editor .cm-content").waitFor();
  // 传到一半离开知识库（切到对话），上传失败：照样有带文件名的提示
  await p.route("**/api/notes/blob*",async route=>{await new Promise(done=>setTimeout(done,1500));await route.fulfill({status:500,contentType:"application/json",body:JSON.stringify({error:"磁盘满了"})}).catch(()=>{})});
  await drop("broken.bin",1024);
  await p.locator(".cm-uploading").waitFor();
  await p.evaluate(()=>{history.pushState(null,"","/chat");dispatchEvent(new PopStateEvent("popstate"))});
  await p.locator(".composer textarea").first().waitFor();
  await p.locator(".float-tip").getByText(/上传「broken\.bin」失败：.*磁盘满了/).waitFor();
  await p.unroute("**/api/notes/blob*");
  await p.evaluate(id=>{history.pushState(null,"","/notes/"+id);dispatchEvent(new PopStateEvent("popstate"))},note.id);
  await p.locator(".note-editor .cm-content").waitFor();
  console.log("PASS leaving a note or reloading during an upload is not silent");

  // 下载要等：点正文里的附件链接、附件页的「下载」，等的时候页面底部有提示，下载开始后撤掉
  await p.route("**/api/notes/raw*",async route=>{await new Promise(done=>setTimeout(done,1500));await route.continue().catch(()=>{})});
  await p.locator(`.tree-row[data-tree-key="${note.id}"]`).click();
  for(const start of [
    ()=>p.locator(".note-editor .cm-content").getByText("small.bin").click(),
    async()=>{
      const file=(await dev.api("GET","/notes")).changes.find(n=>n.path.endsWith("/small.bin"));
      await p.goto(dev.base+"/notes/"+file.id);
      await p.locator(".file-actions").getByRole("button",{name:"下载"}).click();
    },
  ]){
    const download=p.waitForEvent("download");
    await start();
    await p.locator(".float-tip").getByText("正在下载「small.bin」…").waitFor();
    assert.equal((await download).suggestedFilename(),"small.bin");
    await p.locator(".float-tip").waitFor({state:"detached"});
  }
  assert.deepEqual(errors,[]);
  console.log("PASS a slow attachment download shows a hint until it starts");
} finally {await browser?.close();dev.stop();rmSync(dir,{recursive:true,force:true})}

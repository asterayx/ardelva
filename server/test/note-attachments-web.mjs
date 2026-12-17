// 超过上限的附件和导入文件：浏览器里选完就说明上限，不发上传请求（#148、#111）。
// PERSONAL_STORAGE=server：个人库直接读写服务器，上传请求能在网络上看到。
import assert from "node:assert/strict";
import {closeSync,ftruncateSync,mkdtempSync,openSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startDevServer,launchBrowser} from "./embed/host.mjs";

const MiB=1024*1024;
const dir=mkdtempSync(join(tmpdir(),"ardelva-upload-limits-"));
// 稀疏文件：只占文件名那么点磁盘
const sparse=(name,size)=>{const path=join(dir,name),fd=openSync(path,"w");ftruncateSync(fd,size);closeSync(fd);return path};
const dev=await startDevServer(19210,"upload-limits",{},"PERSONAL_STORAGE=server\n");
let browser;
try {
  const {note}=await dev.api("PUT","/notes/file",{path:"上传.md",baseRev:0,content:"# 上传\n\n"});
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
  const files=[sparse("market.zip",100*MiB+1),sparse("manual.pdf",50*MiB+1)];
  const chooser=p.waitForEvent("filechooser");
  await p.locator(".sidebar-main .nav-actions button").first().click();
  await p.getByText("导入文档…").click();
  await (await chooser).setFiles(files);
  await dialog.getByText("market.zip：文件有 100.0 MB，超过上限（单个文档最多 50 MB，.zip 最多 100 MB）").waitFor();
  await dialog.getByText("manual.pdf：文件有 50.0 MB，超过上限（单个文档最多 50 MB，.zip 最多 100 MB）").waitFor();
  assert.deepEqual(uploads,[]);
  assert.deepEqual(errors,[]);
  console.log("PASS oversized import is refused before upload with both limits in the message");
} finally {await browser?.close();dev.stop();rmSync(dir,{recursive:true,force:true})}

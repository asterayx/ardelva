// Runs the built Apple screen, actual shared local note engine and host bridge.
// No network model calls. Payloads use deterministic synthetic server replies.
import {strict as assert} from "node:assert";
import {openEmbed,launchBrowser,startEmbedServer,localApp} from "./embed/host.mjs";
const browser=await launchBrowser(), server=await startEmbedServer();
try{
  for (const width of [390,1440]) {
    const local=await localApp(Object.fromEntries(["web","images","minutes","long"].map(mode=>[
      "文章/"+mode+".md","---\nwriting: "+mode+"\n---\n# "+mode+"\n"
    ])));
    let index=0, askCount=0;
    const api=async(method,path,body,bytes,mime,msg)=>{
      if (path==="/compose/web") return {body:{title:"Transit",source:"Reader",content:"Ticket fares"}};
      if (path.startsWith("/attachments?")) return {body:{id:String(++index),kind:"image",fileKey:"image"+index}};
      if (path.startsWith("/notes/blob?")){
        const file=new URL("https://local"+path).searchParams.get("path");
        assert.match(file,/^文章\/fig-[\da-f]{8}-(en|zh|parallel)-\d\d\.svg$/);
        assert.equal(mime,"image/svg+xml");
        const svg=Buffer.from(bytes,"base64").toString();
        assert.ok(svg.startsWith("<svg ")&&svg.endsWith("</svg>"));
        local.write(file,svg);
        return {body:{note:{id:file,path:file,kind:"file"}}};
      }
      if(path==="/ask"){
        assert(msg.stream);
        askCount++;
        const q=body.prompt;
        let text="周五开放，仍待审批";
        if(body.attachments.length)text=JSON.stringify({title:"Wait "+index,before:["One"],after:["Two"],figure:{title:"Bus",unit:"minutes",rows:[["Pier","6"]]}});
        else if(q.includes("JSON 数组逐项"))text=JSON.stringify(JSON.parse(q.split("\n").at(-1)).map(x=>x==="6"?x:"译文"+x.replace("Wait","等待")));
        else if(q.startsWith("为主题规划"))text='["概览","方案"]';
        else if(q.startsWith("按提纲"))text="实践".repeat(120);
        return {chunks:[JSON.stringify({done:true,text})+"\n"],gap:0};
      }
      return local.api(method,path,body);
    };
    const e=await openEmbed(browser,server.origin,"screen",{api,viewport:{width,height:850}});
    try{
      const open=async mode=>e.call("go","/note-writing?path="+encodeURIComponent("文章/"+mode+".md"));
      await open("web");
      const p=e.page;
      p.setDefaultTimeout(7000);
      p.on("dialog",d=>d.accept());
      const click=name=>p.getByRole("button",{name,exact:true}).first().click();
      const save=async()=>{
        await click("追加到当前文档");
        await p.getByText("已写入当前文档",{exact:false}).first().waitFor();
        assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      };
      await p.getByLabel("文章网址").fill("https://example.org");
      await click("读取并翻译");await save();
      await open("images");
      await p.getByLabel("文章截图").setInputFiles(Array.from({length:12},(_,i)=>({name:i+".png",mimeType:"image/png",buffer:Buffer.from("fake")})));
      await click("识别并翻译");
      await p.locator(".writing-log img").first().waitFor();
      assert.equal(await p.locator(".writing-log img").count(),12);
      await save();
      assert.equal(index,12);
      assert.equal([...local.files.keys()].filter(s=>s.endsWith(".svg")).length,36);
      await open("minutes");
      for(const q of ["周四开放","改到周五"]){
        await p.getByLabel("写作内容").fill(q);
        await click("发送");
        await p.waitForFunction(()=>!document.querySelector("[aria-label=写作内容]").value);
      }
      await click("生成并复核纪要");await save();
      await open("long");
      await p.getByLabel("写作内容").fill("调研方法");
      await p.getByLabel("章节数").fill("2");
      await p.getByLabel("每节最少汉字").fill("200");
      await click("开始写作");await save();
      assert.equal([...local.files.keys()].filter(s=>s.endsWith(".md")).length,6);
      const localDocs=await local.api("GET","/notes/_evidence?q=Wait");
      assert.equal(localDocs.status,200);
      assert.equal(localDocs.body.length,2);
      const en=localDocs.body.find(d=>d.path.includes("English-"));
      assert.ok(en?.text.includes("Wait 12"));
      const exclude=await local.api("GET","/notes/_evidence?q=Wait&exclude="+encodeURIComponent(en.path));
      assert.equal(exclude.body.length,1);
      assert.deepEqual(e.errors,[]);
      console.log(width,askCount,"calls, 6 documents read back, 36 SVG, navigation OK");
    } catch(err) { console.log((await e.page.locator("body").innerText()).slice(-320),e.errors); throw err; }
    finally{await e.close();}
  }
} finally{await browser.close();await server.close();}

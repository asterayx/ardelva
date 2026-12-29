import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(19259, "grid-tester", {}, "PERSONAL_STORAGE=local\n");
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "zh-CN" });
  page.setDefaultTimeout(12000);
  await page.goto(dev.base + "/tables");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  const button = name => page.getByRole("button", { name, exact: true });
  await button("进入").click();
  await page.locator(".main").waitFor();
  const id = await page.evaluate(async () => {
    const { api } = await import("/web/lib/api.ts");
    const table = await api("POST", "/tables", {
      name: "迭代计划",
      columns: [{ name: "需求", type: "text" }, { name: "费用", type: "number" },
        {name:"阶段",type:"select",choices:[{name:"开发中"},{name:"开发"}]},
        ...Array.from({ length: 9 }, (_, i) => ({ name: "说明" + i, type: "text" }))],
    });
    await api("POST", "/tables/" + table.id + "/rows", {
      rows: Array.from({ length: 86 }, (_, i) => ({ 需求: "记录 " + (i+1), 费用: (i+1) * 1234 })),
    });
    return table.id;
  });
  await page.goto(dev.base + "/tables/" + id);
  const grid = page.locator(".dt-wrap");
  const first = grid.locator("td.dt-first").first();
  const checkHeight = async height => {
    await first.waitFor();
    assert.equal((await first.boundingBox()).height, height);
  };
  await checkHeight(32);
  assert.equal((await first.boundingBox()).width,156);
  assert.equal((await grid.locator("td.t-number").first().boundingBox()).width,100);
  const checkFont=async(cellPx="13px")=>{
    assert.equal(await grid.locator(".dt-th").first().evaluate(el=>getComputedStyle(el).fontSize),"12px");
    for(const cell of [first,grid.locator(".t-number").first()])
      assert.equal(await cell.evaluate(el=>getComputedStyle(el).fontSize),cellPx);
  };
  await checkFont();
  const controls=page.locator(".dt-controls");
  assert.ok((await controls.boundingBox()).height<56);
  const format=async(action,close=false)=>{
    await button("格式").click();
    await page.locator(".dt-pop").getByRole("button",{name:action,exact:true}).click();
    if(close)await page.keyboard.press("Escape");
  };
  const tint=async(scope,kind,color)=>{
    await format("颜色与对齐");
    await first.click();
    const dialog=page.getByRole("dialog");
    await dialog.getByRole("button",{name:scope,exact:true}).click();
    await dialog.getByRole("button",{name:kind+" "+color,exact:true}).click();
    if(scope==="单元格")await dialog.getByRole("button",{name:"右对齐",exact:true}).click();
    await dialog.getByRole("button",{name:"保存",exact:true}).click();
  };
  await grid.locator(".dt-th").nth(1).click();
  await page.getByRole("menuitem",{name:"编辑列"}).click();
  const editColumn=page.getByRole("dialog");
  await editColumn.locator(".switch").first().click();
  assert.ok(await editColumn.getByLabel("千分位分隔符").isChecked());
  await editColumn.getByRole("button",{name:"保存",exact:true}).click();
  await grid.locator("td.t-number").first().getByText("1,234",{exact:true}).waitFor();
  await tint("整列","背景色","#bfdbfe");
  await tint("整行","背景色","#bbf7d0");
  await tint("单元格","文字颜色","#b91c1c");
  const checkPaint=async()=>{
    await first.waitFor();
    assert.equal(await first.evaluate(el=>getComputedStyle(el).textAlign),"right");
    assert.equal(await grid.locator("td.t-number").first().textContent(),"1,234");
    assert.deepEqual(await first.evaluate(el=>[el.style.backgroundColor,el.style.color]),["rgb(187, 247, 208)","rgb(185, 28, 28)"]);
    assert.equal(await grid.locator("td.dt-first").nth(1).evaluate(el=>el.style.backgroundColor),"rgb(191, 219, 254)");
  };
  await checkPaint();
  await page.evaluate(async id=>{
    const { api }=await import("/web/lib/api.ts");
    for(let i=0;i<30;i++){
      const table=await api("GET","/tables/"+id);
      if(Object.keys(table.views[0].paint??{}).length===3)return;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    throw Error("Colors were not saved");
  },id);
  await page.reload();
  await checkPaint();
  await grid.evaluate(el=>el.scrollTop=640);
  await format("宽松",true);
  await page.waitForFunction(()=>Math.abs(document.querySelector(".dt-wrap").scrollTop-800)<2);
  await format("紧凑",true);
  await grid.evaluate(el=>el.scrollTop=0);
  await checkHeight(28);
  await checkFont("12px");
  await format("标准",true);
  await checkHeight(32);
  await checkFont("13px");
  await grid.getByText("记录 1",{exact:true}).waitFor();
  assert.ok(await grid.locator("tbody tr").count() < 55);
  await first.focus();
  const at=async(row,col)=>{
    await grid.locator(`[data-grid-row="${row-1}"] ~ td:nth-child(${col+1}):focus`).waitFor();
    assert.equal(await grid.locator('.dt-cell[tabindex="0"]').count(),1);
  };
  await page.keyboard.press("Tab");
  await at(1,2);
  await page.keyboard.press("Shift+Tab");
  await at(1,1);
  await page.keyboard.press("End");
  await at(1,12);
  await page.keyboard.press("Tab");
  await at(2,1);
  await page.keyboard.press("Shift+Tab");
  await at(1,12);
  await page.keyboard.press("Control+End");
  await at(86,12);
  await page.keyboard.press("Home");
  await at(86,1);
  await page.keyboard.press("PageUp");
  assert.ok(Number(await grid.locator("tr:has(td:focus) .dt-num").textContent())<86);
  await page.keyboard.press("PageDown");
  await at(86,1);
  await page.keyboard.press("Meta+Home");
  await at(1,1);
  await page.keyboard.press("ArrowDown");
  await at(2,1);
  await page.keyboard.press("ArrowUp");
  await at(1,1);
  await page.keyboard.press("Control+f");
  assert.equal(await page.locator(".dt-search input:focus").count(),1);
  await first.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("td.t-number:focus").count(), 1);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("F2");
  const input = grid.locator(".dt-input");
  await input.fill("abc\ndef");
  await input.evaluate(el=>el.setSelectionRange(5,5));
  for(const [key,pos] of [["ArrowLeft",4],["ArrowRight",5],["ArrowUp",1],["ArrowDown",5]]){
    await input.press(key);
    assert.equal(await first.locator(".dt-input:focus").evaluate(el=>el.selectionStart),pos);
  }
  await input.fill("拼音");
  await input.dispatchEvent("keydown", { key: "Tab", isComposing: true });
  assert.equal(await first.locator(".dt-input:focus").count(),1);
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await input.count(), 1);
  await input.press("Escape");
  assert.equal(await first.textContent(), "记录 1");
  await at(1,1);
  const clip=await first.evaluate(cell=>{
    const clipboardData=new DataTransfer();
    cell.dispatchEvent(new ClipboardEvent("copy",{clipboardData,bubbles:true,cancelable:true}));
    const copied=clipboardData.getData("text/plain");
    clipboardData.setData("text/plain","粘贴测试");
    cell.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
    return copied;
  });
  assert.equal(clip,"记录 1");
  await first.getByText("粘贴测试").waitFor();
  await page.keyboard.press("Delete");
  await page.waitForFunction(()=>document.querySelector("td.dt-first")?.textContent==="");
  await first.click();
  await input.fill("改名");
  await input.press("Tab");
  assert.equal(await grid.locator(".t-number .dt-input:focus").count(),1);
  await input.press("Tab");
  assert.equal(await grid.locator(".editing").evaluate(el=>el.cellIndex),4);
  await input.press("Shift+Tab");
  assert.equal(await grid.locator(".t-number .dt-input:focus").count(),1);
  await input.press("Enter");
  await grid.getByText("改名", { exact: true }).waitFor();
  // 用 Tab 横着填过来的：回车回到下一行开始的那一列，接着输入
  const editingAt=()=>grid.locator(".dt-cell.editing").evaluate(el=>[Number(el.parentElement.firstElementChild.dataset.gridRow),Number(el.dataset.gridCol)]);
  assert.deepEqual(await editingAt(),[1,0]);
  assert.equal(await grid.locator(".dt-input:focus").inputValue(),"记录 2");
  await input.press("Escape");
  // 直接打字开始编辑：第一个字不能跑到后面去
  const gridCell=(y,x)=>grid.locator(`[data-grid-row="${y}"] ~ [data-grid-col="${x}"]`);
  await gridCell(3,0).focus();
  await page.keyboard.type("hello world");
  assert.equal(await input.inputValue(),"hello world");
  // 保存慢（App 里要读写整个本机库再同步）：新值马上显示，回车直接到下一行同一列
  let release;
  const held=new Promise(resolve=>{release=resolve});
  const slow=async route=>{ if(route.request().method()==="PATCH")await held; await route.continue(); };
  await page.route("**/api/tables/*/rows",slow);
  await input.press("Enter");
  assert.deepEqual(await editingAt(),[4,0]);
  assert.equal(await gridCell(3,0).textContent(),"hello world");
  await page.keyboard.type("第二格");
  await input.press("Enter");
  assert.deepEqual(await editingAt(),[5,0]);
  await input.press("Escape");
  assert.equal(await gridCell(4,0).textContent(),"第二格");
  release();
  await page.unroute("**/api/tables/*/rows",slow);
  await page.reload();
  await gridCell(4,0).getByText("第二格",{exact:true}).waitFor();
  assert.equal(await gridCell(3,0).textContent(),"hello world");
  // 回车跳进下一格后直接按撤销：输入框里还没改过字，撤销的是刚写的那一格，不用先按 Esc；不弹「已撤销」
  await gridCell(6,0).focus();
  await page.keyboard.type("undo me");
  await input.press("Enter");
  assert.deepEqual(await editingAt(),[7,0]);
  await page.keyboard.press("Control+z");
  await gridCell(6,0).getByText("记录 7",{exact:true}).waitFor();
  assert.equal(await input.count(),0);
  assert.equal(await page.locator("td.dt-cell:focus").evaluate(el=>Number(el.dataset.gridCol)),0);
  assert.equal(await page.locator(".toast").count(),0);
  await page.keyboard.press("Control+Shift+z");
  await gridCell(6,0).getByText("undo me",{exact:true}).waitFor();
  await page.keyboard.press("Control+z");
  await gridCell(6,0).getByText("记录 7",{exact:true}).waitFor();
  // 保存还没回来就按撤销：等它回来再撤销
  let freed;
  const stuck=new Promise(resolve=>{freed=resolve});
  const stall=async route=>{ if(route.request().method()==="PATCH")await stuck; await route.continue(); };
  await page.route("**/api/tables/*/rows",stall);
  await gridCell(6,0).focus();
  await page.keyboard.type("early undo");
  await input.press("Enter");
  await page.keyboard.press("Control+z");
  assert.equal(await gridCell(6,0).textContent(),"early undo");
  freed();
  await gridCell(6,0).getByText("记录 7",{exact:true}).waitFor();
  await page.unroute("**/api/tables/*/rows",stall);
  // 在输入框里改过字：撤销的是输入框里的字
  await gridCell(7,0).focus();
  await page.keyboard.press("F2");
  await page.keyboard.type("x");
  await page.keyboard.press("Control+z");
  assert.equal(await input.count(),1);
  await input.press("Escape");
  assert.equal(await gridCell(6,0).textContent(),"记录 7");
  await first.click();
  await input.press("Shift+Tab");
  assert.equal(await input.count(),0);
  await grid.getByText("记录 2",{exact:true}).click();
  await input.press("Shift+Tab");
  assert.equal(await grid.locator("tbody tr").first().locator(".dt-cell.editing").count(),1);
  await input.press("Tab");
  assert.equal(await input.inputValue(),"记录 2");
  await input.press("Escape");

  await grid.locator("td.t-select").first().click();
  const picker=page.getByPlaceholder("搜索或新建选项");
  await picker.press("ArrowDown");
  assert.equal(await page.locator(".dt-picker-item:focus").textContent(),"开发中");
  await page.keyboard.press("Escape");
  await at(1,3);
  await page.keyboard.press("Enter");
  await picker.fill("开发");
  await picker.dispatchEvent("keydown",{key:"Enter",isComposing:true});
  assert.ok(await picker.isVisible());
  await picker.press("Enter");
  await grid.locator("td.t-select").first().getByText("开发",{exact:true}).waitFor();
  await grid.getByText("记录 3",{exact:true}).click();
  await input.fill("第一行");
  await input.press("Shift+Enter");
  await input.pressSequentially("Line 2");
  await input.press("Enter");
  const multi=grid.locator("td.dt-first").nth(2);
  await multi.getByText(/Line 2/).waitFor();
  await multi.click();
  assert.equal(await input.inputValue(),"第一行\nLine 2");
  await input.press("Escape");
  const resize = grid.getByRole("separator").first();
  const width = async () => Number(await resize.getAttribute("aria-valuenow"));
  const old = await width();
  await resize.press("ArrowRight");
  assert.equal(await width(), old + 10);
  const { x, y } = await resize.boundingBox();
  await page.mouse.move(x + 4, y + 8);
  await page.mouse.down();
  await page.mouse.move(x + 34, y + 8, { steps: 8 });
  await page.mouse.up();
  assert.equal(await width(), old + 40);
  await format("宽松", true);
  await checkHeight(40);
  await page.setViewportSize({ width: 390, height: 844 });
  await button("选择行").click();
  await first.waitFor();
  await checkHeight(50);
  await checkFont("13px");
  const trace = page.context().tracing;
  await trace.start({ screenshots: true, snapshots: true });
  try {
    await grid.locator(".dt-check").first().check();
    await page.waitForFunction(() => document.querySelector(".dt-wrap .dt-check")?.checked &&
      document.querySelector(".dt-wrap thead input")?.indeterminate, undefined, { timeout: 3000 });
    await trace.stop();
  } catch (error) {
    console.error(await grid.evaluate(el => ({ row: el.querySelector(".dt-check")?.checked,
      header: el.querySelector("thead input")?.indeterminate, time: performance.now() })));
    await trace.stop({ path: "grid-selection-trace.zip" });
    throw error;
  }
  await page.locator(".dt-search input").fill("不存在的值");
  await grid.getByText("没有匹配的记录").waitFor();
  assert.equal(await button("删除 1 行").count(), 0);
  await page.locator(".dt-search input").fill("");
  await checkHeight(50);
  await page.reload();
  await checkHeight(50);
  assert.equal(await width(), old + 40);
  await format("紧凑", true);
  await checkHeight(38);
  await checkFont("12px");
  await grid.evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = 80; });
  await grid.getByText("记录 86", { exact: true }).waitFor();
  assert.ok(Math.abs((await grid.locator("th.dt-first").boundingBox()).y - (await grid.boundingBox()).y) < 2);
  assert.ok(await grid.evaluate(el => el.scrollLeft > 0 && el.scrollTop > 0));
  // The table menu removes a whole book. A tab menu only removes that sheet.
  await page.setViewportSize({width:1366,height:768});
  // Hold the insert until the editor has already been closed. The early
  // edit must still be sent to the real ID, with no second dialog.
  await page.evaluate(async()=>{
    const {Tables}=await import("/web/lib/tables.ts");
    const insert=Tables.insert;
    const gate=new Promise(resolve=>{window.finishInsert=resolve});
    Tables.insert=async(...args)=>{
      Tables.insert=insert;
      await gate;
      return insert(...args);
    };
  });
  await page.locator(".dt-add-row").click();
  const editor=page.getByRole("dialog");
  await editor.locator(".dt-form-text").first().fill("新增期间输入");
  await editor.getByRole("button",{name:"关闭",exact:true}).click();
  await editor.waitFor({state:"hidden"});
  await page.evaluate(()=>window.finishInsert());
  // Switching from the mobile to the desktop density changes the virtual window.
  await page.locator(".dt-foot").getByText("共 87 行",{exact:true}).waitFor();
  await grid.evaluate(el=>{el.scrollTop=el.scrollHeight});
  await grid.getByText("新增期间输入",{exact:true}).waitFor();
  assert.equal(await editor.count(),0);
  const remove=async label=>{
    await button("更多").last().click();
    await page.getByRole("menuitem",{name:label,exact:true}).click();
    const dialog=page.getByRole("dialog");
    await dialog.getByRole("button",{name:label==="删除表格"?"删除":label,exact:true}).click();
    await page.locator(".dt-trash").waitFor();
  };
  const entry=page.locator(".dt-home-row").filter({hasText:"迭代计划"});
  const restore=async()=>{
    await page.locator(".dt-trash .side-group-toggle").click();
    await page.locator(".dt-trash").getByRole("button",{name:"恢复",exact:true}).click();
    await entry.waitFor();
  };
  await remove("删除表格");
  assert.equal(await entry.count(),0);
  await restore();
  await page.evaluate(async id=>{
    const {api}=await import("/web/lib/api.ts");
    await api("POST","/tables/"+id+"/sheets",{name:"费用明细"});
  },id);
  await page.goto(dev.base+"/tables/"+id);
  await page.locator(".sheet-strip").getByText("费用明细").waitFor();
  await remove("删除整个工作簿");
  await page.reload();
  await page.locator(".dt-trash").getByText("最近删除（1）").waitFor();
  assert.equal(await entry.count(),0);
  await restore();
  await entry.getByText("2 张工作表").waitFor();
  // A separate sheet keeps the keyboard/IME and deletion fixtures independent.
  {
    const id=await page.evaluate(async()=>{
      const {api}=await import("/web/lib/api.ts");
      const meta=await api("POST","/tables",{name:"区域",columns:["名称","数量","字段","备注"].map((name,i)=>({name,type:i===1?"number":"text"}))});
      await api("POST","/tables/"+meta.id+"/rows",{rows:Array.from({length:8},(_,i)=>({名称:"记录"+i,数量:(i+1)*1234}))});
      return meta.id;
    });
    await page.goto(dev.base+"/tables/"+id);
    const cell=(y,x)=>grid.locator(`[data-grid-row="${y}"] ~ [data-grid-col="${x}"]`);
    const rowMenu=i=>grid.locator(".dt-num").nth(i).click();
    const item=name=>page.getByRole("menuitem",{name,exact:true}).click();
    const merge=()=>format("合并或拆分单元格");
    await cell(0,0).waitFor();
    await merge();await cell(0,0).click();await cell(1,1).click();
    await grid.locator('td[rowspan="2"][colspan="2"]').waitFor();
    await cell(0,0).focus();await page.keyboard.press("ArrowRight");
    assert.equal(await cell(0,2).evaluate(el=>el===document.activeElement),true);
    await page.reload();
    await grid.locator('td[rowspan="2"][colspan="2"]').waitFor();
    await merge();await cell(0,0).click();
    await cell(1,1).getByText("2468").waitFor();
    await rowMenu(1);await item("在上方插入行");
    const edit=cell(1,0).locator(".dt-input");
    await edit.fill("插入测试");await edit.press("Enter");
    await cell(1,0).getByText("插入测试").waitFor();
    await rowMenu(1);await item("上移一行");
    await cell(0,0).getByText("插入测试").waitFor();
    await rowMenu(0);await item("移动到指定位置");
    await page.getByRole("spinbutton").fill("4");await button("确定").click();
    await cell(3,0).getByText("插入测试").waitFor();
    const head=i=>grid.locator(".dt-th").nth(i);
    await head(0).click();await item("在左边插入列");
    await page.getByLabel("列名",{exact:true}).fill("新字段");await button("保存").click();
    await head(0).getByText("新字段").waitFor();
    await head(0).click();await item("右移一列");
    await head(1).getByText("新字段").waitFor();
    const drag=async(a,b)=>{
      const start=await a.boundingBox(),end=await b.boundingBox();
      await page.mouse.move(start.x+start.width*.7,start.y+start.height*.6);
      await page.mouse.down();await page.mouse.move(end.x+end.width*.8,end.y+end.height*.8,{steps:10});
      await page.mouse.up();
    };
    await drag(head(1),head(3));await head(3).getByText("新字段").waitFor();
    await drag(grid.locator(".dt-num").nth(3),grid.locator(".dt-num").nth(5));
    await cell(5,0).getByText("插入测试").waitFor();
    console.log("insert, move, drag, merge and split OK");
  }
  console.log("✓ grid window, row metrics, IME, navigation, resize, mobile selection and sticky header");
} finally {
  await browser.close();
  dev.stop();
}

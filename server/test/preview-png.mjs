// Exercise the real preview response (including CSP) and the chat iframe.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const html = `<!doctype html><meta name="viewport" content="width=device-width">
<div hidden><svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080"><rect width="1080" height="1080" fill="#248baa"/></svg></div>
<button onclick="make('blob')">Blob PNG</button>
<button onclick="make('data')">Data PNG</button>
<button onclick="invalid()">Invalid PNG</button>
<script>
// The sandbox must not download on load, even via a detached anchor.
function invalid() {
  const a = document.createElement('a');
  a.download = 'bad.png';
  a.href = 'data:image/png;base64,SGVsbG8=';
  a.click();
}
make('auto').then(() => { document.body.dataset.ready = 'yes'; });
async function make(mode) {
  const svg = new XMLSerializer().serializeToString(document.querySelector('svg'));
  const image = new Image();
  image.src = URL.createObjectURL(new Blob([svg], {type:'image/svg+xml'}));
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext('2d').drawImage(image, 0, 0);
  URL.revokeObjectURL(image.src);
  const a = document.createElement('a');
  a.download = '九宫格-' + mode + '.png';
  if (mode === 'blob') {
    const file = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    a.href = URL.createObjectURL(file);
  } else {
    a.href = canvas.toDataURL('image/png');
    document.body.appendChild(a);
  }
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}
</script>`;

const dev = await startDevServer(18964);
const browser = await launchBrowser();
try {
  const page = await browser.newPage({locale:"zh-CN", viewport:{width:390,height:844}, hasTouch:true});
  page.setDefaultTimeout(15000);
  const names = [], errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("download", download => names.push(download.suggestedFilename()));
  const id = crypto.randomUUID().toUpperCase();
  const messages = [{id:crypto.randomUUID().toUpperCase(),role:"assistant",text:"~~~html\n"+html+"\n~~~",toolCalls:[],createdAt:Date.now()}];
  await page.route(new RegExp("/api/conversations/" + id + "(\\?.*)?$"), route=>route.fulfill({json:{
    conversation:{id,title:"图卡",createdAt:Date.now(),updatedAt:Date.now()}, messages, run:null,
  }}));
  await page.goto(dev.base+"/chat");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button",{name:"进入",exact:true}).click();
  await page.locator(".composer textarea").waitFor();
  await page.goto(dev.base+"/c/"+id);
  await page.locator(".md-code-tabs").getByText("预览",{exact:true}).click();
  for (const mode of ["blob","data"]) {
    if(mode==="data")await page.getByRole("button",{name:"全屏预览"}).click();
    const frame = page.frameLocator(mode==="blob"?".md-code .html-frame":".html-viewer .html-frame");
    const button = frame.getByText(mode==="blob"?"Blob PNG":"Data PNG");
    await frame.locator('body[data-ready="yes"]').waitFor();
    assert.equal(await button.evaluate(() => self.origin), "null");
    assert.equal(names.length, mode === "blob" ? 0 : 1);
    const [download] = await Promise.all([page.waitForEvent("download",{timeout:5000}),button.tap()]);
    assert.equal(download.suggestedFilename(),"九宫格-"+mode+".png");
    const bytes = readFileSync(await download.path());
    assert.equal(bytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
    assert.equal(bytes.readUInt32BE(16),1080);
    assert.equal(bytes.readUInt32BE(20),1080);
    const pixel = await page.evaluate(async data => {
      const img = new Image();
      img.src = "data:image/png;base64," + data;
      await img.decode();
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(img, 0, 0);
      return [...ctx.getImageData(25, 25, 1, 1).data];
    }, bytes.toString("base64"));
    assert.deepEqual(pixel,[36,139,170,255]);
    console.log("✓",mode,download.suggestedFilename(),bytes.length);
  }
  await page.frameLocator(".html-viewer .html-frame").getByText("Invalid PNG").click();
  await page.getByRole("alert").filter({ hasText:"有效的 PNG" }).waitFor();
  assert.deepEqual(names, ["九宫格-blob.png", "九宫格-data.png"]);
  assert.deepEqual(errors, []);
} finally { await browser.close(); dev.stop(); }

// 网页预览外壳页的内容：服务器的 /api/preview 返回它；iOS App 内置的网页渲染（web/embed）也带一份
/// 网页预览的外壳页：网页把助理生成的 HTML 用 postMessage 发进来，这里 document.write 显示。
/// 它自己的 CSP 带 sandbox：页面处在独立的空白来源里，读不到本站的 cookie、localStorage 和接口；
/// 同时放开脚本、外部库、图片、字体（不受主页面 CSP 的限制，模型生成的图表页才能跑）。不需要登录。
/// snapshot: true 时（存到笔记要预览截图）在页面后面加上截图脚本（本站静态文件 /vendor/html-to-image.js，不用 iframe，沙盒里能用），
/// 等页面画好后截成 PNG，postMessage { type: "ardelva-snapshot", png } 发回去。
const SNAPSHOT_SCRIPT = `<script src="/vendor/html-to-image.js"><\/script><script>(function () {
  function done(m) { parent.postMessage(Object.assign({ type: "ardelva-snapshot" }, m), "*"); }
  // 等页面画完：加载后先等 1.2 秒，再每 0.4 秒看一次页面和画布有没有变化，连续两次没变（最多 8 秒）就截
  function sig() {
    var s = document.body ? document.body.innerHTML.length : 0;
    var cs = document.querySelectorAll("canvas");
    for (var i = 0; i < cs.length && i < 6; i++) { try { s += ":" + cs[i].toDataURL().length; } catch (e) { s += ":x"; } }
    return String(s);
  }
  function go() {
    var t0 = Date.now(), last = null, same = 0;
    setTimeout(function poll() {
      var cur = sig();
      same = cur === last ? same + 1 : 0;
      last = cur;
      if (same >= 2 || Date.now() - t0 > 8000) shot(); else setTimeout(poll, 400);
    }, 1200);
  }
  function shot() {
    var el = document.documentElement, b = document.body;
    // 按内容实际高度截（页面内容比窗口矮时不留大片空白）
    var bottom = 0; if (b) for (var i = 0; i < b.children.length; i++) { var r = b.children[i].getBoundingClientRect(); if (r.height) bottom = Math.max(bottom, r.bottom + scrollY); }
    var h = Math.min(Math.max(bottom ? Math.ceil(bottom + 16) : el.scrollHeight, 120), 1600);
    if (!window.htmlToImage) return done({ error: "截图脚本没有加载" });
    var opts = { width: innerWidth, height: h, pixelRatio: 2, backgroundColor: getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)" ? getComputedStyle(el).backgroundColor : "#ffffff", skipFonts: true };
    // Safari 第一次画时嵌进去的图片（包括 three.js、图表这些画布转成的图片）常常还没解码，画出来是空白：先空跑一次
    htmlToImage.toCanvas(b || el, opts).catch(function () {})
      .then(function () { return htmlToImage.toPng(b || el, opts); })
      .then(function (png) { done({ png: png }); }, function (e) { done({ error: String(e && e.message || e) }); });
  }
  if (document.readyState === "complete") go(); else addEventListener("load", go);
})();<\/script>`;
// 沙盒页面是空白来源，读 localStorage / sessionStorage 会直接报错，生成的页面常常因此整段脚本跑不起来：
// 换成只在内存里的版本（关掉就没了）。document.open 不会换掉 window，所以在写入页面前装好就行
const STORAGE_SHIM = `(function(){function S(){var d=Object.create(null);return{getItem:function(k){k=String(k);return k in d?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d=Object.create(null)},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:S(),configurable:true})}catch(_){}}})})();`;
export const PREVIEW_SHELL = `<!doctype html><meta charset="utf-8"><script>
${STORAGE_SHIM}
// 截图时 WebGL 画布要保留画好的内容（默认画完一帧就清空，截出来是空白）
function keepWebGL() {
  var get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, o) {
    if (/^(webgl2?|experimental-webgl)$/.test(t)) o = Object.assign({}, o, { preserveDrawingBuffer: true });
    return get.call(this, t, o);
  };
}
// 保持两层 sandbox 禁止直接下载。仅在预览里真实点击后转交本地 PNG，
// Blob URL 要在创建它的 iframe 中立即读取，生成页面常会在 click() 后马上 revoke。
function enablePngDownloads(port) {
  var post = port.postMessage.bind(port), read = window.fetch.bind(window);
  var now = performance.now.bind(performance), until = 0;
  function linkClick(event) {
    var a = event.target.closest && event.target.closest("a[download]");
    if (!a || event.defaultPrevented || (a.protocol !== "blob:" && !a.href.startsWith("data:image/png"))) return;
    event.preventDefault();
    if (now() >= until) return;
    var filename = a.download;
    read(a.href).then(function(r) { return r.blob(); }).then(function(blob) {
      post({ blob: blob, filename: filename });
    }).catch(function() { post({ error: true }); });
  }
  document.addEventListener("click", function(event) {
    if (event.isTrusted) until = now() + 5000;
    linkClick(event);
  }, true);
  // 脚本创建的临时链接常未插入文档，点击事件不会冒泡到 document。
  var click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function() {
    if (!this.isConnected) this.addEventListener("click", linkClick, { once: true });
    return click.call(this);
  };
}
var SNAP = ${JSON.stringify(SNAPSHOT_SCRIPT).replace(/<\//g, "<\\/")};
addEventListener("message", function (e) {
  if (e.source !== parent || typeof e.data !== "object" || !e.data || e.data.type !== "ardelva-preview") return;
  if (e.data.snapshot) keepWebGL();
  document.open();
  if (!e.data.snapshot && e.ports[0]) enablePngDownloads(e.ports[0]);
  document.write(String(e.data.html) + (e.data.snapshot ? SNAP : "")); document.close();
}, { once: false });
parent.postMessage({ type: "ardelva-preview-ready" }, "*");
</script>`;

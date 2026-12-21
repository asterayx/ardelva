## Service Worker 是什么，不是什么

Service Worker（下文简称 SW）是浏览器在页面之外运行的事件驱动脚本，充当“页面与网络之间的可编程代理”。它能拦截所属作用域内的请求、读写 Cache Storage、接收推送消息，但不能操作 DOM，也不能使用 `localStorage`；需要持久化状态时应使用 IndexedDB 或 Cache Storage，并通过 `postMessage` 与页面通信。

使用它有三个前提：生产环境必须启用 HTTPS（`localhost` 可用于本地调试）；脚本路径决定默认作用域，放在 `/app/sw.js` 通常只能控制 `/app/` 下的页面；SW 随时可能被浏览器终止，不能把全局变量、内存计时器当作可靠状态。

首次注册后，当前页面通常仍不受 SW 控制，刷新后才会受控。离线缓存也不是“装上 SW 就自动生效”：必须显式预缓存或在 `fetch` 事件中写入缓存，并处理版本清理。

## 生命周期：安装、等待、激活

状态流转可简化为：`installing → installed/waiting → activating → activated`，失败或被替换时进入 `redundant`。

- **安装（install）**：适合预缓存应用外壳。`event.waitUntil()` 必须等异步工作完成；`cache.addAll()` 中任一请求失败，整批预缓存和安装都会失败。
- **等待（waiting）**：检测到 `sw.js` 字节变化后，新版本会安装，但旧版本仍控制已打开页面。新版本进入 waiting，直到旧页面关闭，或显式调用 `skipWaiting()`。
- **激活（activate）**：适合删除过期缓存、执行 `clients.claim()`。清理时只删除自己命名的缓存，避免误删同源其他应用的数据。
- **运行（fetch/message）**：按请求类型分发策略。SW 被唤醒后再执行事件，不能依赖上次运行残留的内存数据。

```js
navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' });

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open('workbench-shell-v17')
      .then((cache) => cache.addAll(PRECACHE_URLS))
  );
  // 默认不 skipWaiting，由页面在用户确认后触发更新
});
```

浏览器会在导航等时机检查更新，超过 24 小时的检查会绕过 HTTP 缓存。仍建议将 `sw.js` 的响应头设为 `Cache-Control: no-cache`，否则 CDN 或浏览器缓存可能让新脚本迟迟不生效。

## 缓存策略：按资源类型选择，而不是全站一种

Cache Storage 不会自动过期，也不会自动理解业务版本；键默认是请求 URL，必须自己设计命名、清理和用户隔离。

| 策略 | 适合场景 | 主要代价 |
|---|---|---|
| Cache First | 带内容 hash 的 JS、CSS、字体 | 命中快，但错误响应也可能长期驻留，必须配合版本清理 |
| Network First | HTML、需要较新数据的 GET 接口 | 弱网等待明显，应设置超时后回退缓存 |
| Stale While Revalidate | 头像、非关键列表、可稍旧的图片 | 立即返回旧数据，后台更新，界面需接受短暂不一致 |
| Network Only | 登录、支付、表单提交、敏感查询 | 无离线能力，但避免脏数据和重复提交 |

判断标准很实用：资源名是否随内容变化、数据旧一段时间是否会造成错误、请求是否幂等。带 hash 的静态资源可以长期缓存；HTML 不适合 Cache First，否则发布新版本反而困难。POST、PUT、DELETE 不应放进普通缓存。Cache API 还不能缓存非 GET 请求、`206` 分片响应和 `Vary: *` 响应；跨域 `no-cors` 产生的不透明响应虽然可能写入，却无法可靠读取状态，错误页面也可能被缓存，应谨慎使用。

## 更新机制：新版本不会自动接管旧页面

最稳妥的默认流程是：检测到新 SW 已安装且当前页面已有控制器，就显示“有新版本”；用户确认后向 `reg.waiting` 发送消息，由 SW 执行 `skipWaiting()`；页面监听 `controllerchange` 后刷新。

```js
// 用户点击“更新”后
reg.waiting?.postMessage({ type: 'SKIP_WAITING' });

let reloading = false;
navigator.serviceWorker.addEventListener('controllerchange', () => {
  if (reloading) return;
  reloading = true; // 防止多次触发造成刷新循环
  location.reload();
});
```

直接在安装阶段调用 `skipWaiting()`、再在激活阶段 `clients.claim()`，虽然能让更新更快，却可能出现旧页面、旧 JS 与新 HTML、新接口混搭。尤其存在未提交表单或后台任务时，应先提示保存，而不是静默刷新。发布侧也要配合：不可变静态资源先上传，HTML 和 `sw.js` 后更新；旧 hash 资源保留若干版本，以便回滚。

## 离线页面与常见坑

导航请求可单独处理：网络异常时返回预缓存的 `/offline.html`。离线页应尽量内联 CSS、使用本地图标，并把自身及依赖加入预缓存，否则“离线页”自己也打不开。注意 `fetch()` 不会因 HTTP 404、500 而 reject：服务端故障应进入业务错误页，不能用离线页掩盖，否则排障时会误判为网络问题。

常见坑还有：

1. **把 SW 当可靠数据库。** 浏览器可能因存储压力回收缓存，关键业务数据仍应以服务端为准。
2. **缓存无限增长。** 图片和接口缓存要设置条数、时间或版本上限，并在激活时清理。
3. **忽略用户隔离。** 只按 URL 缓存接口，可能让同一浏览器上的不同账号看到彼此数据；退出登录时必须清理业务缓存。
4. **预缓存过大。** 安装阶段下载几十 MB，弱网下必然失败；应只放最小外壳，其余采用运行时缓存。
5. **调试误判。** 隐身窗口、旧标签页、DevTools 的缓存选项都会影响结果；应同时检查 Application 面板中的 SW 状态、Cache Storage 和网络响应头。

## 在青岚的实践

青岚的「交付工作台」目前使用原生 SW 加约 300 行自研封装，不采用一键生成全部策略的方案，原因是导航回退、按客户隔离缓存和版本提示都有定制逻辑。新增的内容型站点则优先使用成熟构建插件，避免重复维护通用代码。该约定由陈澄牵头，陆明负责网关响应头与接口白名单。

当前参数如下：

| 资源 | 策略与参数 |
|---|---|
| 页面 HTML | Network First，3 秒超时回退已缓存页面；完全无缓存时显示离线页 |
| `/assets/` 下带 hash 的 JS/CSS | Cache First；HTTP 缓存设为 1 年 `immutable`，SW 按版本清理 |
| 图片及附件缩略图 | Stale While Revalidate，最多 200 条，7 天未访问则清理 |
| 白名单 GET 接口 | Network First，2 秒超时，TTL 5 分钟，缓存键带 `workspaceId` |
| 登录、提交、支付、权限查询 | Network Only，不写入 Cache Storage |

预缓存只保留 6 个文件：最小页面外壳、离线页、本地字体和图标，总体积不得超过 500 KB。缓存名采用 `workbench-static-v17`、`workbench-api-v17` 这类形式，激活时保留当前及最近两个版本，其余删除。`sw.js` 和 HTML 禁止长缓存；发布顺序固定为“静态资源 → SW 与 HTML”，回滚时不动旧 hash 资源。

更新默认不自动接管。页面右上角出现更新提示，用户确认后才刷新；有未提交表单时先提示保存。林夏将离线范围限定为“已打开过的工单可只读浏览，离线不承诺提交”：草稿先存 IndexedDB，网络恢复后由用户手动重提，避免断网重试造成重复派单。

我们踩过四个值得记录的坑：一是 `sw.js` 曾沿用 CDN 默认 600 秒缓存，发布后近 10 分钟仍运行旧脚本，现已在 CI 检查响应头；二是曾把 18 MB 业务包加入 `addAll`，弱网安装整体失败，拆分后预缓存降到 500 KB 内；三是自动 `skipWaiting` 曾导致旧页面调用新接口而白屏，所以改为确认更新，并要求破坏性接口兼容上一版；四是早期接口缓存未隔离账号，退出后换账号可能看到残留数据，现已在退出登录时清理业务缓存，敏感接口全部改为 Network Only。

叶航已把以下项目加入交付检查：断网刷新能进入离线页；HTTP 500 显示业务错误而非离线页；弱网下 3 秒内有回退结果；更新提示和刷新均只触发一次；切换账号无缓存残留；预缓存体积与运行时缓存条数符合上述上限。

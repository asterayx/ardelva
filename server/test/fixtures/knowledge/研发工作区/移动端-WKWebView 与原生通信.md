## 通信模型与关键概念

页面里的 JS 不能直接调用 Swift 对象。WKWebView 把网页内容放在独立的 Web 内容进程，所谓“通信”本质是跨进程消息加参数序列化。因此先接受三个前提：通道默认异步、参数必须能序列化、调用方不可信。下面四种机制解决的是不同问题，不能混着用。

### 消息处理器：JS 到原生的主通道

原生在 `WKUserContentController` 上注册名字，JS 用 `window.webkit.messageHandlers.<名字>.postMessage(...)` 发送；原生在 `WKScriptMessageHandler` 里接收。消息体只支持属性列表类型，即字符串、数字、数组、字典、日期、`NSNull`，自定义对象和二进制都要先转换，二进制通常 base64。

```swift
controller.add(handler, name: "qlanBridge")
// 关闭页面时成对清理，避免控制器长期持有 handler
controller.removeScriptMessageHandler(forName: "qlanBridge")
```

```js
window.webkit.messageHandlers.qlanBridge.postMessage({
  action: "user.profile", requestId: "7d1c...", data: {}, v: 1
});
```

iOS 14 前没有返回值，原生处理完要再通过 `evaluateJavaScript` 调回 JS；iOS 14 起可用 `WKScriptMessageHandlerWithReply`，让 `postMessage` 返回 Promise。多数团队仍封装统一的 `requestId + Promise`，因为要兼容旧系统。

### 注入脚本：送配置与能力，不是通道本身

`WKUserScript` 在 `.atDocumentStart` 或 `.atDocumentEnd` 注入，可设 `forMainFrameOnly`。常见用途是在文档开始前写入只读配置、版本号和 bridge 封装，避免业务脚本先执行导致调用不到。注意两点：document start 时 `document.body` 尚不存在；`forMainFrameOnly` 只约束脚本注入范围，**不约束消息处理器的来源**，子框架里的页面一样可能触发 handler。

原生主动调用 JS 用 `evaluateJavaScript`，它适合下发结果，不适合承载高频双向流量。

### 自定义 URL Scheme：能拦截，但不等于好通道

JS 用 `location.href` 或隐藏 iframe 访问 `qlan://action?...`，原生在 `WKNavigationDelegate` 的 `decidePolicyFor` 中判断 scheme，回 `.cancel` 后处理。它胜在兼容老 WebView、不用注入对象；代价也明确：参数要编码、URL 长度受限、连续调用可能丢失、`location.href` 会污染历史记录，而且任何页面都能伪造这条 URL。

另一个容易混淆的接口是 `setURLSchemeHandler(_:forURLScheme:)`，它拦截的是**子资源加载**，适合把 `qlan-asset://` 映射到离线包文件，不适合承载业务调用。

### 安全边界：把 H5 当作不可信调用方

原生侧至少做四层校验：当前 `webView.url` 的 scheme 与 host 是否在白名单；消息名字、action 是否允许；参数类型、长度、枚举是否合法；敏感能力是否要求二次确认。host 要精确匹配或按 `.qlan.example` 这种带点后缀判断，不能用 `hasSuffix("qlan.example")` 放过 `qlan.example.evil.com`。回调 JS 时先 JSON 序列化再作为参数传入，禁止手工拼引号，否则昵称里的引号就能变成脚本注入。

## 常见问题与取舍

| 方案 | 适合 | 主要代价 | 结论 |
|---|---|---|---|
| 消息处理器 | 业务双向调用 | 需维护生命周期与 requestId | 主通道 |
| 注入脚本 + evaluateJavaScript | 配置下发、结果回调 | 注入范围难收敛，拼接易出注入 | 配合使用 |
|导航拦截自定义 scheme | 老版本降级、少量埋点 | 可伪造、易丢消息、参数受限 | 不新增业务 |
| 自定义 scheme 资源处理器 | 离线包、本地资源 | 与通信语义不同 | 仅用于资源 |

高频坑有五类。第一是循环引用：内容控制器强引用 handler，handler 又强引用控制器或 WebView，页面关闭后内存不释放；用弱代理并在销毁时移除 handler。第二是把顺序当保证：并发调用不要依赖到达顺序，用 `requestId` 关联，耗时任务切后台，回调回主线程。第三是传大数据：几兆 base64 会明显增加序列化和内存开销，桥只传文件标识或接口地址。第四是导航代理里同步调接口：`decidePolicyFor` 在主线程，先尽快返回决策，再异步处理。第五是注入敏感信息：document start 注入 token 后，用户跳到外链，脚本仍可能留在新文档上下文里被读取，登录态优先用 HttpOnly Cookie。

## 在青岚的实践

### 选型与命名

陈澄定的基线是：新业务统一走 `qlanBridge` 消息处理器，原生到 JS 统一调用 `window.QlanBridge.receive(json)`；`qlan://` 不再新增业务 action，齐舟封装的移动端桥同时兼容旧离线包，旧包过渡期才保留 scheme 降级。资源协议独立命名为 `qlan-asset://`，由叶航在交付时检查离线包清单，避免再次把业务跳转当成资源请求。

### 消息格式与参数约定

```json
{"action":"user.profile","requestId":"7d1c9f","data":{},"v":1}
```

约定如下：`requestId` 用 UUID，JS 侧超时 10 秒，只重试 1 次；消息体超过 64KB 必须改走文件或接口；未知 action 返回 `unsupported_action`，参数非法返回 `invalid_param`，都带上原 `requestId`。白名单默认只包含 `h5.qlan.example` 等精确 host，赵欣在运营后台改域名时必须同时提单给移动端，不能只改 H5 配置。

能力分三级：L1 为页面信息，L2 为用户资料，要求登录态有效；L3 为支付、导出、改绑手机号，桥只负责跳原生页面，不在 H5 内直接完成。林夏负责维护能力清单，陆明在网关再做一遍用户与权限校验，不信任桥传来的用户 ID。

### 踩过的坑与验收标准

最早 handler 直接持有视图控制器，反复进出活动页后 WebView 常驻内存，单页占用从约 38MB 涨到 120MB；改为弱代理加成对移除后才稳定。另有一版回调直接拼字符串，昵称含 `");alert(1);//` 触发了脚本注入，现已统一 JSON 序列化。还有一版在 document start 注入 token，外链跳转暴露了登录态，现改为 Cookie 承载登录态，只读用户快照仅在白名单页面注入，离开白名单立即清除。

验收按四条执行：白名单外页面调用桥必须拒绝并上报；不含业务接口的消息分发 P95 低于 50ms；Memory Graph 中关闭页面后不存在残留 WKWebView；单测覆盖非法参数、超时、重复 requestId 和子框架伪造来源。

## 原理：不可信数据越过了“数据/代码”边界

XSS（跨站脚本攻击）的本质，不是攻击者一定上传了 `<script>`，而是浏览器把本应展示的用户数据解析成了 HTML、URL 或 JavaScript 并执行。因此，防护核心是管理**上下文**：同一段内容，放在 HTML 文本、标签属性、`href`、内联 JS 中，安全要求完全不同。

排查时使用“源—汇”模型：`location.search`、请求参数、数据库字段、`postMessage` 是常见**源**；`innerHTML`、`document.write`、模板未转义输出、`href` 是常见**汇**。源本身不可信不代表有漏洞，源到达危险汇且未做对应处理，才构成问题。

XSS 成功后，脚本以当前域名和用户身份运行，可以读取页面数据、调用接口、修改内容。Cookie 的 `HttpOnly` 只能降低会话 Cookie 被窃取的风险，不能阻止 XSS。

## 三种类型与判断标准

| 类型 | 数据流转 | 判断标准 |
|---|---|---|
| 反射型 | 参数进入请求，服务端直接拼进本次响应 | 修改参数，响应中的 payload 同步变化；通常需诱导点击链接，不写入数据库 |
| 存储型 | payload 先入库，其他用户浏览时触发 | 换账号、换浏览器仍可复现；影响面跟随页面访问量扩大，评论、昵称、工单正文是高风险位置 |
| DOM 型 | 前端从浏览器源读取数据，再写入危险汇点 | 服务端响应可以完全不含 payload；需要检查前端源码和实际 DOM 变化 |

典型 DOM 型错误如下。修复时优先使用 `textContent`；如果必须渲染 HTML，应进入统一的富文本清洗流程，而不是换一个过滤正则。

```js
// 危险：location.hash 是源，innerHTML 是汇
el.innerHTML = location.hash.slice(1);

// 普通文本展示：不解析标签
el.textContent = location.hash.slice(1);
```

## 防护基线

### 1. 按输出上下文编码，而不是笼统“过滤输入”

普通字段建议**存原始值，输出时编码**。提前转义再入库，容易造成二次转义，也会让 Web、移动端和导出文件表现不一致。输入校验仍用于长度、格式和业务规则，但不能替代输出编码。

| 输出上下文 | 最低要求 |
|---|---|
| HTML 文本、带引号属性 | 使用模板引擎默认转义，统一处理 `& < > " '`；属性必须加引号 |
| `href`、`src` 等 URL | 先做协议白名单，再做 URL 处理；`encodeURIComponent` 无法阻止 `javascript:` |
| 内联 JS、JSON | 尽量禁止拼接；必须内嵌 JSON 时，将 `<` 输出为 `\u003c`，防止 `</script>` 提前闭合标签 |
| CSS | 不动态拼接选择器或表达式；确需开放样式，交给白名单清洗器 |

Vue 的 `v-html`、React 的 `dangerouslySetInnerHTML`、Thymeleaf 的 `th:utext` 都属于显式绕过默认保护，应视为高风险接口，而不是普通语法糖。

### 2. 用 CSP 做纵深防御

CSP 不能替代编码和清洗，但能在注入发生后限制脚本来源、外联和提交目标。管理后台可采用每响应随机 nonce：

```http
Content-Security-Policy: default-src 'self';
  script-src 'self' 'nonce-{随机值}';
  style-src 'self' 'unsafe-inline';
  img-src 'self' https://img.qinglan.example;
  object-src 'none'; base-uri 'self';
  frame-ancestors 'none'; form-action 'self'
```

nonce 应由服务端每次响应生成，至少使用 16 字节随机数；不要写进静态文件，不要给 `script-src` 保留 `'unsafe-inline'` 或 `'unsafe-eval'`。存量系统先用 `Content-Security-Policy-Report-Only` 收集违规，再逐步强制。`style-src` 中的内联样式可作为有期限的过渡项，但应登记改造任务。

### 3. 富文本必须白名单清洗

富文本不能靠删除 `<script>` 解决：事件属性、`javascript:` URL、SVG、浏览器容错解析和 mXSS（清洗后再次解析发生变异）都可能绕过黑名单。应使用成熟清洗器，如 Java 的 OWASP Java HTML Sanitizer、Node 的 `sanitize-html`；DOMPurify 适合前端即时预览，但**服务端清洗才是信任边界**。

白名单同时限制标签、属性和协议，并持续升级清洗器。清洗后仍应通过安全模板输出，不能把“已清洗”当成允许任意拼接 HTML 的许可。

## 常见问题与取舍

- **前端已经转义，后端还需要处理吗？** 看最终输出位置。API 同时供 Web、移动端和邮件使用时，不应返回提前转义的普通文本；富文本则应明确返回清洗后的 HTML 字段。
- **为什么不能只过滤 `<script>`？** `<img src=x onerror=...>` 不需要 script 标签；URL 还存在大小写、HTML 实体和浏览器规范化差异。协议判断应在解码、规范化后进行，优先交给清洗器。
- **CSP 报错是否直接加 `'unsafe-inline'`？** 不应。先按违规报告定位内联脚本、第三方统计或旧模板；脚本权限放宽会同时放宽攻击者的利用条件。
- **富文本开放多少功能？** 链接、图片、表格和视频 iframe 的风险不同。iframe 应要求独立域名、`sandbox` 和来源白名单；不能只因为编辑器支持，就直接透传。
- **只做前端清洗是否足够？** 不足。攻击者可禁用脚本或直接调用接口，绕过页面上的 DOMPurify。

## 在青岚的实践

### 选型与参数约定

青岚工单后端使用 Spring Boot 3，前端使用 Vue 3。陈澄将 XSS 防护列为研发基线，陆明维护服务端编码与清洗组件，林夏负责确认产品需要开放的富文本范围。

普通昵称限 32 字符、标题限 128 字符、普通评论限 2,000 字符，均按纯文本存储；超长直接拒绝，不在拼接前静默截断。工单富文本原文最大 100 KB，分 `content_raw` 和 `content_html` 存储，并记录清洗规则版本。规则变更后可离线重跑，但不覆盖原文。

当前富文本白名单如下：

| 项目 | 青岚约定 |
|---|---|
| 标签 | `p br strong em u s blockquote pre code ul ol li a img h2 h3 table thead tbody tr th td` |
| 属性 | `a` 仅 `href title target rel`；`img` 仅 `src alt width height`；`th/td` 仅 `colspan rowspan` |
| 禁止项 | 所有 `on*`、`style`、`srcdoc`，以及 `script iframe object embed form svg math` |
| 协议 | 链接仅 `http https mailto`；图片仅 `https` 且域名在白名单内，禁用 `data:` |
| 链接处理 | 外部链接统一补充 `rel="nofollow noopener noreferrer"` |

服务端使用 OWASP Java HTML Sanitizer 清洗，前端 DOMPurify 只负责提交前预览，移动端直接消费服务端清洗结果。齐舟同时约定：不可信详情页的 WebView 默认关闭 JavaScript，不通过拼接 HTML 字符串调用 `loadData`，也不增加 `addJavascriptInterface`。

CI 使用 Semgrep 检查 `v-html`、`innerHTML`、`outerHTML`、`document.write` 和 `th:utext`。例外需陆明与陈澄审批，并附上下文说明；富文本规则变更必须附至少 12 个攻击样本，包括事件属性、实体编码协议、`</script>` 逃逸和 mXSS 样例。

### CSP 发布与踩过的坑

管理后台 nonce 由网关每响应生成，CSP 先以只报告模式观察 14 天。Cookie 统一带 `HttpOnly; Secure; SameSite=Lax`，管理后台会话为 8 小时。叶航把 CSP 违规增量、危险 API 新增和富文本规则版本放入上线清单。

我们踩过四个比较典型的坑：

1. 评论曾在入库前转义、页面 Again 再转义，用户看到 `&amp;lt;`，移动端又显示不一致；后来统一改为普通字段存原始值、输出编码。
2. 旧过滤器只删除 `<script>`，被 `<svg onload=...>` 绕过；自研正则已下线，不保留“补充一个黑名单”的分支。
3. CSP 首次直接强制后，旧统计脚本和编辑器内联样式导致部分页面白屏，单日收到 1,437 条脚本违规报告；后改为 nonce 改造加 14 天只报告灰度。
4. 曾把前端 DOMPurify 的结果直接当作可信内容入库，接口绕过页面后仍能写入恶意链接；现在提交必须经过服务端清洗，`a href` 的协议检查也不再由业务正则自行实现。

## 原理与关键概念

CSP（Content-Security-Policy）是由服务端在响应头中声明、由浏览器执行的一套资源加载白名单。它不负责把 XSS 漏洞“修好”，而是在注入发生后限制脚本、请求、框架等能力，属于纵深防御；输出编码、Cookie 的 HttpOnly/SameSite 仍然必需。

策略由“指令 + 源列表”组成。未配置的 fetch 类指令通常回退到 `default-src`，但 `base-uri`、`form-action`、`frame-ancestors` 不回退，应单独配置。多个 CSP 头或头与 `<meta>` 同时存在时，浏览器取交集，而不是 later 覆盖 earlier。

| 指令 | 建议基线 | 主要防护对象 |
|---|---|---|
| `default-src 'self'` | 作为兜底 | 未显式声明的资源 |
| `script-src` | nonce/hash，必要时加 `strict-dynamic` | 脚本执行与加载 |
| `object-src 'none'` | 尽量直接禁用 | Flash、插件及旧式对象 |
| `base-uri 'self'` | 固定 | 注入 `<base>` 改写相对地址 |
| `form-action 'self'` | 按业务收窄 | 表单提交到攻击者地址 |
| `frame-ancestors` | 按嵌入需求配置 | 点击劫持，替代部分 X-Frame-Options 场景 |
| `connect-src` | 明确 API 与 WebSocket 地址 | fetch、XHR、WebSocket、beacon |

nonce 适合动态 HTML：每次响应生成至少 16 字节随机数并 Base64 编码，模板给根脚本带上相同值。它必须不可预测、逐响应变化；把带 nonce 的 HTML 放进共享缓存，会同时带来复用和脚本失效问题。hash 适合内容固定的内联脚本，浏览器计算脚本文本的摘要后匹配；空格、换行变化都会导致失效，因此应由 CI 重算，而不是手工维护。

`strict-dynamic` 会让信任沿“带 nonce/hash 的根脚本”向它动态创建的脚本传递，现代浏览器下可忽略主机白名单和 `unsafe-inline`。代价也很直接：第三方根脚本一旦获得 nonce，它继续加载的脚本同样可被信任。

```html
<script nonce="{RANDOM}" src="/assets/app.js"></script>
```

## 报告模式：先观察，再强制

`Content-Security-Policy-Report-Only` 使用相同语法，但只上报、不拦截。合理流程是：先在低风险页面观察，再覆盖核心链路，最后切为强制头；报告头和强制头可以短期并存，用于对比策略差异。

接收端应重点保留 `effective-directive`、`blocked-uri`、`document-uri` 和 `original-policy`。按“有效指令 + 来源站点”聚合，比按完整 URL 告警更可用；跨域 `blocked-uri` 常常只有 origin，不能指望它定位具体文件。`document-uri` 可能含查询参数，落库前应脱敏。过渡期可同时保留 `report-uri` 和 `report-to`，但要实测目标浏览器实际发送的格式。

报告量可能远超业务日志。一次图片域名配置错误，就可能让每个 PV 产生数十条报告，因此接收服务需要限流、抽样落库和独立告警，不能把 CSP 报告直接打到核心日志集群。

## 常见问题与取舍

第一类问题是“配置了但没防住，或防住了自己”。nonce/hash 与 `unsafe-inline` 共存时，现代浏览器和旧浏览器的回退行为可能不同；`strict-dynamic` 又会让看似完备的域名白名单失效。判断标准不是头字段看起来多严格，而是用目标浏览器实测内联脚本、外链脚本和动态脚本三种情况。

第二类问题是白名单粒度太粗。允许整个 CDN 或文件托管域名，等于允许该域名下可控内容执行；存在 JSONP、用户上传或子域接管风险时，风险更高。`unsafe-eval` 则常被模板引擎、旧版前端框架和部分图表库要求，生产构建应优先消除 eval，而不是长期放开。

第三方脚本是主要冲突点，可按下面顺序取舍：

| 情况 | 优先处理方式 |
|---|---|
| 版本固定、不依赖实时更新 | 自托管，并考虑 SRI |
| 只负责展示、不接触敏感 DOM | 沙箱 iframe 隔离 |
| 必须在主页面执行且会动态注入脚本 | 独立子域/独立页面，使用单独策略 |
| 要求 `unsafe-eval`、任意内联或无法说明数据用途 | 默认不接入核心控制台 |

SRI 只能校验地址固定、内容不变的资源，不能约束第三方随后动态加载的代码。

## 在青岚的实践

### 选型与参数

陈澄确定的基线是：核心控制台使用“逐响应 nonce + `strict-dynamic`”，营销活动页与控制台分开部署。陆明在网关后生成 nonce，HTML 使用 `Cache-Control: private, no-cache`，静态资源才允许长缓存；模板只注入一次 nonce，前端不再手工拼接内联脚本。

```text
Content-Security-Policy: default-src 'self'; script-src 'nonce-{RANDOM}' 'strict-dynamic' https://static.qinglan.example; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://static.qinglan.example; connect-src 'self' https://api.qinglan.example wss://api.qinglan.example; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests; report-to csp-endpoint
```

其中 `https://static.qinglan.example` 是旧浏览器回退项，不是现代浏览器下的主要信任依据。`style-src` 暂保留 `unsafe-inline`，因为组件库仍会写 `style` 属性；后续按 `style-src-attr` 拆分。`script-src` 不开放 `unsafe-eval`。

### 灰度与第三方登记

叶航要求每个新页面先 Report-Only 14 天。切强制的判断标准是：脚本类违规低于 0.5% PV，登录、权限和提交主流程无阻断，且连续 7 天没有新增高频来源。强制后若 5 分钟内 CSP 阻断告警超过 50 条，或影响超过 1% 会话，就回滚该页面策略。

运营赵欣提出接入的统计、客服脚本，必须先进入第三方登记表，写明用途、域名、版本、自托管可能性、收集字段、负责人和 90 天到期日。大客户经理钟言登记的嵌入需求，只修改 `frame-ancestors` 的精确域名白名单，不使用通配符兜底。

### 踩过的坑

- **nonce 被 CDN 缓存**：首次访问正常，缓存命中后控制台白屏。最终把 HTML 与静态资源的缓存策略拆开，并增加“同一 nonce 出现两次响应”的检测。
- **把标签管理器接进控制台**：根脚本获得 nonce 后，`strict-dynamic` 使其后续注入全部可信。现在控制台禁用标签管理器，营销脚本只允许在独立活动域运行。
- **内联 hash 手工维护**：一次格式化只改了换行，脚本便全部失效。固定内联脚本的 hash 已改为 CI 计算，构建产物与响应头同次发布。
- **报告接收被违规流量打满**：接收端改为告警全量、原始报告抽样 20% 落库并保留 7 天，聚合结果保留 30 天；同时按指令与来源设置独立阈值。

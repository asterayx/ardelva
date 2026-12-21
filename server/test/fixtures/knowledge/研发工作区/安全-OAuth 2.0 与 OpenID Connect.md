## 先分清：OAuth 2.0 做授权，OIDC 补身份

OAuth 2.0 解决的是“允许某个客户端以有限权限访问某个 API”，本身不负责证明“这个人是谁”。OpenID Connect（OIDC）在 OAuth 2.0 上增加了身份层：登录成功后签发 ID Token，并可选地提供 UserInfo 接口。判断一次接入是单纯授权还是登录，看 `scope` 是否包含 `openid`；只申请 `api.read` 之类的权限，通常只是 OAuth 授权。

另一个容易混淆的场景是 `client_credentials`：它代表服务或任务本身的身份，没有最终用户，因此不应为了“省事”给它签发带用户 `sub` 的 ID Token。

## 授权码模式与 PKCE

新应用统一使用授权码模式。一次登录的关键步骤如下：

1. 客户端打开系统浏览器，访问授权端点，携带 `response_type=code`、`client_id`、精确的 `redirect_uri`、`scope`、`state`、`nonce`，以及 PKCE 参数。
2. 身份提供方完成认证，重定向回客户端，返回一次性授权码 `code` 和原样 `state`。
3. 客户端到令牌端点用 `code` 换令牌；公共客户端必须同时提交原来的 `code_verifier`。
4. 客户端校验 ID Token 后建立本地会话；访问业务 API 时只携带 Access Token。

```http
GET /authorize?response_type=code&client_id=crm-web
  &redirect_uri=https%3A%2F%2Fapp.qinglan.example%2Fcallback
  &scope=openid%20profile&state=...&nonce=...
  &code_challenge=...&code_challenge_method=S256

POST /token
grant_type=authorization_code&code=...&client_id=crm-web
&redirect_uri=https%3A%2F%2Fapp.qinglan.example%2Fcallback
&code_verifier=...
```

PKCE 防止的是“授权码被拦截后仍能换令牌”。客户端先随机生成 `code_verifier`，再计算：

```text
code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))
```

验证器建议使用 43～128 个字符；不采用 `plain`，除非确实还要兼容无法计算 SHA-256 的旧设备。`state` 至少应有 128 位随机性并绑定当前登录会话，用于防登录 CSRF；`nonce` 随请求发出，并在 ID Token 校验时比对，用于防重放。`redirect_uri` 必须精确匹配，授权码还应绑定客户端和该回调地址。

## 三类令牌不能混用

| 令牌 | 主要接收方 | 用途 | 关键判断 |
|---|---|---|---|
| Access Token | 资源服务器/业务 API | 证明允许执行某些 API 权限 | 校验签名、`iss`、`aud`、`exp` 和 `scope` |
| ID Token | 发起登录的客户端 | 证明某用户在某时间通过某 Issuer 登录 | `aud` 是客户端 ID，不是业务 API；不能拿它调 API |
| Refresh Token | 客户端与令牌端点 | 换取新的 Access Token，可能同时换新 ID Token | 不透明、妥善保管、建议旋转，不发给资源服务器 |

Access Token 可以是 JWT，也可以是不透明字符串。JWT 便于网关本地验签、减少集中查询，但天然不利于即时撤销；不透明令牌需要查表或调用内省接口，增加延迟和身份服务依赖。常见折中是：普通请求使用有效期 5～15 分钟的 JWT，转账、导出全量数据、修改安全设置等高风险操作再做内省、步升认证或额外确认。

ID Token 本身是 JWT，不能只解码 payload 就使用。至少要验证签名、Issuer 精确匹配、`aud` 包含本客户端 ID、未过期，以及请求过 `nonce` 时的值一致；存在多个受众时还要检查 `azp`。UserInfo 应使用 Access Token 调用，并确认返回的 `sub` 与 ID Token 一致。

Refresh Token 建议每次使用后旋转：返回新令牌同时使旧令牌失效。若旧令牌再次出现，应视为可能泄漏，撤销这一条授权链并要求重新登录。客户端则要避免多个接口并发刷新同一份旧令牌。

## 常见误用与取舍

- **新系统仍用隐式模式或密码模式。** 隐式模式把令牌暴露在浏览器重定向中，密码模式则让应用直接接触用户密码；两者都不应作为新接入默认项。
- **把客户端密钥打进 JavaScript 或手机安装包。** SPA 和移动 App 都是公共客户端，密钥会被提取；应依赖 PKCE、系统浏览器和操作系统安全存储。
- **只验签不校验声明，或只校验 `exp`。** 缺少 `iss`、`aud` 校验，可能让甲系统的令牌在乙系统通过；`nonce` 缺失则增加重放风险。
- **把 ID Token 当 Access Token，或反过来。** 前者会让业务网关的 `aud` 校验失败，后者会把 API 权限凭证误当登录身份证明。
- **回调地址用前缀或通配匹配，登录请求不带 `state`。** 这会把授权码泄漏和登录 CSRF 从理论问题变成可利用路径。
- **Refresh Token 永久有效、存进 `localStorage`、明文写入日志。** 移动端应使用 Keychain/Keystore；Web 端若令牌直接暴露给页面 JS，XSS 后果会被放大。

SPA 直连身份服务接线简单，但令牌暴露面大；BFF（Backend for Frontend）多维护一个服务层，却可以让浏览器只持有 `HttpOnly`、`Secure`、合适 `SameSite` 的会话 Cookie，令牌留在服务端。对企业内部系统，通常值得采用 BFF。

## 在青岚的实践

### 选型与参数

陈澄定下的基线是：新系统一律授权码加 PKCE `S256`；Web 管理台走 BFF，服务端客户端使用 `private_key_jwt`，私钥放在 KMS；iOS/Android 使用系统浏览器，不用内嵌 WebView 登录。旧隐式模式接口只允许存量维护，不新增租户。

| 项目 | 内部约定 |
|---|---|
| 授权码 | 有效期 60 秒，单次使用；再次使用触发相关令牌整链撤销 |
| `state` / `nonce` | 各使用 32 个随机字节；`state` 绑定登录会话，`nonce` 必须回写并校验 |
| Access Token | JWT，有效期 15 分钟；按 API 拆分 `aud`，不使用全局通用的 `all` |
| ID Token | 有效期 10 分钟；签名、`iss`、`aud`、时间、`nonce` 全校验，允许 60 秒时钟偏差 |
| Refresh Token | 每次旋转；Web BFF 绝对有效期 30 天，移动端 90 天；复用即整链撤销 |
| 回调地址 | 精确字符串匹配，不支持通配；明文 HTTP 仅允许本机回环开发地址 |
| JWKS | 正常缓存 1 小时；遇到未知 `kid` 立即刷新一次，避免密钥轮换期间误拒 |

### 踩过的坑

早期移动端曾把 ID Token 直接放进 `Authorization` 调业务 API，网关按 API 的 `aud` 拒绝后才暴露问题。现在由齐舟维护的令牌封装明确区分两种类型：ID Token 只用于登录结果和用户展示，业务请求只取 Access Token。

刷新令牌旋转上线后，App 启动时多个接口并发刷新，旧令牌的第二次出现被误判为重放，部分用户突然登出。客户端已改为单飞刷新；服务端只对同一请求的 5 秒内重试做幂等处理，不放宽跨设备、跨会话的复用撤销规则。

交付客户 SSO 时，也曾出现用回调地址前缀匹配兼容多环境的做法。叶航现在要求逐项验收尾斜杠、大小写、多租户回调和错误场景。陆明负责的网关还补充了 `kid` 未命中刷新和时间同步监控；赵欣接入的日志脱敏只保留令牌 SHA-256 的前 12 位用于关联排查，不再记录授权码或令牌明文。

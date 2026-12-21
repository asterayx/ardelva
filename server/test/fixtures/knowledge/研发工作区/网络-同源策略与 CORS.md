## 同源到底比较什么

同源策略比较的是「源」（origin），不是域名是否像、是否属于同一家公司。两个 URL 的**协议、主机、端口**必须全部相同才同源；默认端口会归一，因此 `https://app.example.com` 与 `https://app.example.com:443` 同源。

| 前端地址 | 请求地址 | 是否同源 | 原因 |
|---|---|---|---|
| `https://app.example.com` | `https://app.example.com:443/api` | 是 | 端口归一为 443 |
| `https://app.example.com` | `http://app.example.com/api` | 否 | 协议不同 |
| `https://app.example.com` | `https://api.example.com` | 否 | 主机不同 |
| `https://app.example.com` | `https://app.example.com:8443` | 否 | 端口不同 |

一个容易误判的点是：**同源策略拦下的是 JavaScript 读取响应，不一定是请求发出**。图片、脚本、表单提交都可以跨域发起；一个满足简单请求条件的跨域 `POST`，服务器可能已经落库，只是浏览器不把响应交给前端。所以 CORS 不能替代鉴权、防重放和幂等设计。

另外要区分「同源」和「同站」。`https://a.example.com` 与 `https://b.example.com` 同站、不同源；Cookie 的域共享与 CORS 放行是两套规则，不能互相推导。

## CORS 如何放行跨域读取

CORS 由服务器声明、浏览器执行。浏览器在需要跨域读取时带上 `Origin`，服务器用 `Access-Control-Allow-*` 响应头说明允许哪些源、方法和请求头。

### 简单请求与预检

方法为 `GET`、`HEAD`、`POST`，且请求头只落在安全列表内，才属于简单请求。关键限制是：`Content-Type` 只能取 `application/x-www-form-urlencoded`、`multipart/form-data`、`text/plain`。因此，`Content-Type: application/json` 和自定义的 `Authorization` 都会触发预检，这不是可选项。

非简单请求先发 `OPTIONS`，携带：

- `Origin`：发起页面的源；
- `Access-Control-Request-Method`：接下来真正要用的业务方法；
- `Access-Control-Request-Headers`：接下来要带的非安全请求头。

服务器应返回 200 或 204，并给出 `Access-Control-Allow-Origin`、`Access-Control-Allow-Methods`、`Access-Control-Allow-Headers`；`Access-Control-Max-Age` 控制预检结果可缓存多少秒。预检本身不携带业务 Cookie，也不应被业务鉴权拦截。预检通过后，**实际业务响应仍要带允许源的响应头**，否则浏览器照样拒绝读取。

### 凭据与响应头

`fetch` 默认 `credentials: 'same-origin'`，跨域不自动带 Cookie；改为 `include` 后，服务器必须同时满足：

1. `Access-Control-Allow-Credentials: true`；
2. `Access-Control-Allow-Origin` 是具体源，不能是 `*`；
3. 预检和实际响应的配置一致，建议显式列出允许头，不依赖通配符。

即使 CORS 已放行，跨站 Cookie 还受 `SameSite` 约束：`SameSite=None` 必须搭配 `Secure`，并叠加浏览器对第三方 Cookie 的限制。能用短时 Bearer Token 就不要为了省事开启跨站凭据。

前端若要读取 `X-Request-Id`、`X-Total-Count` 这类自定义响应头，还必须配置 `Access-Control-Expose-Headers`；允许请求不等于允许读取响应。

## 常见问题与取舍

高频配置错误可以按现象直接排查：

1. **`*` 与凭据混用**：`credentials: 'include'` 配 `Allow-Origin: *`，浏览器直接报错。多个源写成逗号分隔或重复设置多个 `Allow-Origin`，同样非法，必须单值精确匹配。
2. **只配了源，没配头**：业务请求带 `Authorization`、`application/json` 或租户头，预检因 `Allow-Headers` 不全而失败。
3. **预检被中间层拦截**：网关统一鉴权返回 401/403，或给 `OPTIONS` 配了 301/302。抓包若只有 `OPTIONS`、没有业务请求，优先查这一层。
4. **动态回写漏了 `Vary: Origin`**：CDN 或共享缓存可能把 A 源的响应头发给 B 源，表现为间歇性、按客户出现的 CORS 失败。
5. **把 CORS 当安全边界**：`curl` 和服务端调用不受它约束；它也不能撤销已经执行的简单请求副作用。
6. **分页总数拿不到**：接口返回了 `X-Total-Count`，却没配置 `Expose-Headers`。

选型上，内部控制台优先让前端与 `/api` 同源反代，跨域问题最少；多个独立前端访问生产 API 时，用网关统一维护精确源白名单。`*` 只适合无凭据、公开、只读的接口。预检缓存可从 600 秒起步，稳定生产环境可到 3600 秒；浏览器会对超长值截断，配置变更后也可能受旧缓存影响，别把超大 `Max-Age` 当成一劳永逸。

## 在青岚的实践

青岚的 `console.qinglan.io` 与 `api.qinglan.io` 不同源。陈澄定的规范是：**CORS 只在 API 网关处理，业务服务不得再追加相关响应头**；生产白名单固定为控制台、管理后台、客户门户三个源。叶航要求的客户交付环境则尽量收敛到同一域，前端通过 `/api/` 反代，减少每套环境单独维护白名单的成本。

网关当前参数如下：

| 项目 | 约定 |
|---|---|
| `Allow-Methods` | `GET,POST,PUT,PATCH,DELETE` |
| `Allow-Headers` | `Authorization,Content-Type,X-Request-Id,X-Tenant-Id` |
| `Expose-Headers` | `X-Request-Id,X-Total-Count` |
| `Max-Age` | 生产 3600 秒；联调环境 300 秒 |
| `Allow-Credentials` | 跨域接口默认关闭；确有历史会话接口才单独评估 |
| 缓存 | 动态匹配源时必须带 `Vary: Origin` |

踩过的坑有三类。第一次是陆明在网关增加统一鉴权后，连 `OPTIONS` 一并拦成 401；齐舟联调内嵌 H5 时只看到预检失败，业务请求根本没发出。现在预检单独放行，但仍校验源和方法。第二次是钟言协调的大客户要把报表嵌进自有 OA，临时配置反射任意 `Origin` 又开启凭据，等于允许任何页面带着用户会话读数据；整改后改为白名单加一次性下载 Token，并补上 `Vary: Origin`，此前 CDN 串缓存导致的间歇报错也一并消失。第三次是林夏要求的分页总数前端读不到，原因是漏了 `Expose-Headers`；同时补充了「JSON  POST 也会预检」的联调检查项。

上线前用下面的命令模拟预检，不用只依赖浏览器控制台：

```bash
curl -i -X OPTIONS 'https://api.qinglan.io/v1/orders' \
  -H 'Origin: https://console.qinglan.io' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type,x-tenant-id'
```

验收标准是：状态为 200/204；`Allow-Origin` 与请求源逐字一致；允许头完整覆盖；随后发送实际 `POST`，响应仍带正确源头；启用凭据的接口额外检查 `Allow-Credentials: true` 且没有使用 `*`。

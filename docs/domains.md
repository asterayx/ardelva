# Ardelva 域名切换

以下是发布目标。代码合并、DNS 生效、身份提供方登记回调和生产部署各自独立。

| 用途 | 新地址 | 兼容方式 |
| --- | --- | --- |
| 产品介绍 | `https://ardelva.com/`，英文 `/en/` | 独立静态站，保留 `ardelva.ai` 原有内容和推演台 |
| 个人和团队应用 | `https://app.ardelva.com` | `https://agent.ardelva.ai` 继续绑定同一个 ardelva-agent Worker |
| 个人模型、语音、向量、重排 | `https://tg.ardelva.ai/v1` | `https://tg.asteraix.com/v1` 继续绑定原 t-reasoning-gw |
| 身份提供方 | `https://auth.asteraix.com/oidc` | 继续使用同一个 Logto 应用、用户 ID 及别名 |

| 产品页预览 | 桌面 | 手机 |
| --- | --- | --- |
| 中文 `/` | [中文桌面版](images/product-desktop.png) | [中文手机版](images/product-mobile.png) |
| English `/en/` | [Desktop](images/product-desktop-en.png) | [Mobile](images/product-mobile-en.png) |

应用与模型网关都直接响应新旧域名。不要用 HTTP 跳转转发 API、WebSocket、带令牌的请求或登录回调。两个应用入口共用原有用户对象、组织对象及文件桶。浏览器会话和本地草稿仍按域名隔离。切换前先同步未保存内容，在新入口重新登录。不会复制旧域名下的 Cookie、设备令牌或本地缓存。

已保存的服务器、模型地址和私有化环境文件保持原值。新个人账号和新选用的内置预设使用新网关。组织自配服务、个人自定义 API 和 Exa、Parallel 搜索不变。私有化安装仅在显式选择 `--personal-defaults` 时写入预置模型。原分享、邀请及日历订阅链接仍从原地址进入。

## 切换顺序

1. 备份现有 DNS、重定向规则、Worker 版本及绑定。核实两个区域所属的 Cloudflare 账号、证书和权限。检查是否有 `*.ardelva.com` 匹配的跳转会拦截应用。不要覆盖其他服务的记录。完成[统一部署检查](unified-deployment.md#生产入口切换)。
2. 在 [模型网关](https://github.com/asterayx/ardelva-gateway) 的原 Worker 上添加自定义域名 `tg.ardelva.ai`。该仓库的域名由 Cloudflare 控制台维护。保留旧绑定，不动 dg 线路。待证书生效后在本仓库 `server/` 运行 `npm run check:domains -- --gateways`。使用测试账号分别验证流式对话、语音转写、实时语音、向量和重排。
3. 在原 Logto 应用和已启用的 Google OAuth 客户端分别保留旧回调并登记新回调。使用下面的完整地址，不使用通配符。云端 Worker 不设置 `PUBLIC_URL`，私有服务器继续使用自己的值。
4. 两个应用域名均在 `server/wrangler.jsonc` 声明。按统一部署流程从 master 手动发布。生产发布会先检查新旧网关的模型列表。应用证书生效后在 `server/` 运行 `npm run check:domains`，验证两套网关、健康响应和登录跳转。此检查不提交账号、不跟随跳转，也不能代替真实登录。
5. 用同一测试用户从两个入口分别登录 Web、iOS 和 Mac，核对用户 ID、历史笔记、附件及权限。核验旧分享和邀请、Google 授权和退出登录。确认私有地址没有改变，再分发新增默认地址的客户端。
6. 最后切换产品站。先核对并备份 `ardelva.com` 现有指向 `ardelva.ai` 的 301 规则。只移除影响根域产品页的旧跳转，保留现有邮件等其他记录。部署下面的独立静态资源，验证 HTTPS、两种语言、登录按钮和旧站。已缓存的 301 可能使部分浏览器继续访问旧站。

| 应用 | Logto | Google Workspace |
| --- | --- | --- |
| 新入口 | `https://app.ardelva.com/auth/callback` | `https://app.ardelva.com/auth/google/callback` |
| 原入口 | `https://agent.ardelva.ai/auth/callback` | `https://agent.ardelva.ai/auth/google/callback` |

## 产品站

访客可用右上角的 English 或中文链接切换语言。两种语言分别生成静态 HTML。访谈笔记、验证看板和团队评审使用同一组本地示例。访客可以展开原文，核对 AI 助理提出假设的依据。勾选待办会更新看板，切换语言时链接会携带当前视图和示例待办的勾选状态。示例不读取账号，不调用模型，也不会修改实际工作空间。

编辑 `website/index.html` 时，用 `⟦中文¦English⟧` 成对维护文案。以下命令从仓库根目录开始执行。浏览器测试使用 server 的 Playwright 依赖，覆盖 Chromium、Firefox、WebKit 的 320、390、820、1440 像素宽度。

```sh
node website/build.mjs
cd server
node test/product-site.mjs
npx wrangler deploy --config ../website/wrangler.json --dry-run
```

产品站 Worker 为 `ardelva-product`。根域已有经 Cloudflare 代理的 DNS 记录，使用 Worker 路由 `ardelva.com/*`。保留根域的代理记录及邮件记录。不要将路由扩展到子域名，也不要用 Custom Domain 覆盖既有 DNS 记录（Cloudflare 100117）。

产品站与应用独立发布。核对产物和目标账号后，从 master 手动运行 GitHub Actions 的 `product` 工作流。默认只读检查应用绑定。选中 `publish` 时会检查新旧网关、应用及登录跳转，验证通过后才部署官网。部署后核对根域的 `/`、`/en/` 以及样式、脚本和插画。

## 回退

产品页异常时恢复上一个静态版本或原根域跳转。应用或网关异常时先暂停分发新客户端，恢复原入口的引导及已验证的服务配置。保留两套域名和回调，以兼容已保存新地址的账号。若需要回退应用版本，按统一部署检查核对迁移和恢复点，不删除对象、覆盖用户模型配置或更换主密钥。

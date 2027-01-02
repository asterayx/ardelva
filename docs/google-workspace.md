# 在 Google Workspace 里接入 Gmail 和 Google 日历

本文说明怎么让公司的 Google Workspace 账号在 Ardelva 里连接 Gmail（邮件待办、助理查邮件）和 Google 日历（日历页、新建 / 修改日程、助理找空档）。云端版和私有化部署的步骤一样，只是回调地址和配置密钥的方式不同。

代码不用改：在 Google 那边建一个授权用的应用（OAuth 客户端），把它的两个密钥配到服务器上即可。

## 原理

用户在 Ardelva 里点「连接 Google」→ 跳到 Google 登录页 → 同意后 Google 把访问权限交给我们的服务器（`src/google/auth.ts`）。日历和 Gmail 共用同一个 OAuth 客户端，只申请这几项权限：

| 权限 | 用途 |
|---|---|
| `openid`、`email` | 知道连的是哪个邮箱 |
| `https://www.googleapis.com/auth/calendar` | 读写日历 |
| `https://www.googleapis.com/auth/gmail.readonly` | 只读邮件（不发信、不删信、不改标签） |

客户端要建成 **「内部」** 类型，放在公司的 Workspace 组织下：

- 不需要 Google 审核。Gmail 只读属于「受限权限」，「外部」应用要通过 Google 的应用验证和每年一次的安全评估（CASA）。
- 员工授权时不会看到「此应用未经验证」。
- 公司内部自用的 AI 不受 Google「2027-02-01 起外部 AI 工具要走 Workspace MCP 服务器」的规定限制（见 [architecture/README.md](architecture/README.md) 6.1）。

代价是只有本公司域名下的账号能连。个人 @gmail.com 和别家公司的账号连不了，改用不经过 Google 授权的方式：邮件用应用专用密码走 IMAP，日历用「iCal 格式的私密地址」添加 ICS 订阅（只读）。界面上填了 @gmail.com 地址时会自动引导到这两种方式。

## 第 0 步：准备

- 一个 Workspace **超级管理员**账号（第 6 步要用）。
- 登录 Google Cloud 控制台时用**公司 Workspace 账号**，不要用个人 Gmail。
- 回调地址：
  - 云端版在同一 OAuth 客户端登记 `https://app.ardelva.com/auth/google/callback` 和 `https://agent.ardelva.ai/auth/google/callback`
  - 私有化部署：`<PUBLIC_URL>/auth/google/callback`（`PUBLIC_URL` 在服务器的 `/var/lib/ardelva/ardelva.env` 里）

## 第 1 步：在公司组织下建 Google Cloud 项目

1. 打开 <https://console.cloud.google.com>，用公司账号登录。
2. 顶部项目选择器 →「新建项目」，名称例如 `ardelva`。
3. **「组织」选公司的域名**，不要选「无组织」。项目不在组织下就没有「内部」选项。
4. 创建后确认顶部已经切到这个项目。

## 第 2 步：启用 API

「API 和服务 → 库」，分别搜索并「启用」：

- **Gmail API**
- **Google Calendar API**

## 第 3 步：设置同意屏幕（Google Auth Platform）

「API 和服务 → OAuth 同意屏幕」（新版控制台叫「Google Auth Platform」，第一次进来点「开始」）。

1. **应用信息 / 品牌塑造**：应用名称 `Ardelva`（员工授权时看到的名字），用户支持邮箱选管理员邮箱。
2. **受众群体 / 用户类型**：选 **「内部」**。这是最关键的一步。
3. **联系信息**：管理员邮箱。
4. 建议补上：
   - 「品牌塑造 → 已获授权的网域」：`ardelva.ai`（私有化部署填客户自己的域名）。
   - 「数据访问 → 添加或移除范围」：`openid`、`.../auth/userinfo.email`、`.../auth/calendar`、`.../auth/gmail.readonly`。不加也能用（服务器授权时会带上），加上在控制台里看得更清楚。

内部应用不用提交验证，保存后即可使用。

## 第 4 步：创建 OAuth 客户端

1. 「Google Auth Platform → 客户端 → 创建客户端」（旧版：「凭据 → 创建凭据 → OAuth 客户端 ID」）。
2. 应用类型：**Web 应用**，名称例如 `Ardelva Web`。
3. **已获授权的重定向 URI**：填第 0 步的回调地址，一字不差（`https`、结尾没有 `/`）。「已获授权的 JavaScript 来源」不用填。
4. **「将此客户端用于 AI 赋能的智能体」不要勾。**
   - 这只是声明「这个客户端给 AI 智能体用」，不增加任何权限，只和 Google 的 Workspace MCP 服务器有关（MCP 服务器只接受勾了这一项的客户端）。
   - 我们现在直接调 Gmail API 和 Calendar API，不走 MCP。
   - Google 要求普通交互功能和 AI 智能体功能各用一个客户端。这个客户端用于日历同步、日历页、用户自己新建和修改日程。
   - 以后云端版对外开放、助理改走 MCP 时，**另建**一个专门给助理用的客户端，那个再勾。
5. 点「创建」，弹出 **客户端 ID** 和 **客户端密钥**。**密钥只在这时显示一次**，马上复制或下载 JSON 保存好；丢了只能新建一个密钥。

## 第 5 步：把密钥配到服务器

**云端版（Cloudflare）**，在 `server/` 目录下：

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

也可以在 Cloudflare 后台：Workers →「ardelva-agent」→ 设置 → 变量和机密 → 添加这两个机密。设置后立即生效，不用重新部署；以后的自动部署也不会覆盖。

**私有化部署**：在服务器的 `/var/lib/ardelva/ardelva.env` 里填：

```
GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
```

然后 `systemctl restart ardelva`（见 [server/selfhost/README.md](../server/selfhost/README.md)）。

**VPS 单机安装包**：安装管理员在网页「设置 → 服务器管理 → 连接与推送」填写 Client ID 和 Client Secret，保存后立即生效。也可以写在安装目录的 `private/ardelva.env`，再重建 app 容器（见 [server/runtime/node/README.md](../server/runtime/node/README.md)）。

## 第 6 步：在 Workspace 管理控制台放行

用超级管理员登录 <https://admin.google.com>：

1. **确认服务开着**：「应用 → Google Workspace」里，「Gmail」和「Google 日历」对相应组织部门是「开启」。
2. **信任公司自己的应用**：「安全性 → 访问权限和数据控件 → API 控件 → 设置」，勾选 **「信任内部网域拥有的应用」**，保存。公司如果把 Gmail / 日历设成了「受限」，第三方应用默认访问不了；勾上这项后自己的 Ardelva 不受影响。
3. 可选，更严格的做法：同一页「管理第三方应用访问权限 → 添加应用 → OAuth 应用名称或客户端 ID」，粘贴第 4 步的客户端 ID，访问权限设为 **「受信任」**。
4. Gmail 走 API，**不需要**开启 IMAP。

管理控制台的改动一般几分钟内生效，最长可能 24 小时。

## 第 7 步：员工连接

- **网页**：
  - 「设置 → 日历 → + Google」：填自己的公司邮箱 → 跳到 Google 选这个账号 →「允许」。可以顺便勾上「同时连接 Gmail」，一次授权两样都连好。
  - 「设置 → 邮件 → Google」可以单独连 Gmail。
- **iPhone**：「设置 → 邮件 / 日历」打开的是同一个网页设置，操作一样。

连好后日历页能看到 Google 日程，新建日程时能选 Google 日历，邮件待办开始自动整理邮件。

## 常见问题

| 看到的提示 | 原因 | 怎么办 |
|---|---|---|
| 服务器没有配置 Google 应用（GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET） | 第 5 步没配上 | 云端版重新 `wrangler secret put`；私有化检查 `ardelva.env` 后 `systemctl restart ardelva` |
| `Error 400: redirect_uri_mismatch` | 回调地址和第 4 步填的不一致 | 核对协议、域名、路径，结尾不要 `/` |
| `Error 403: org_internal` | 用了个人 Gmail 或别家公司的账号 | 内部应用只能连本公司账号；个人 Gmail 用应用专用密码（IMAP）和 iCal 私密地址 |
| 「管理员已阻止此应用」/ `access_denied` | 第 6 步没放行 | 勾「信任内部网域拥有的应用」，或把客户端 ID 设为受信任 |
| 出现「此应用未经验证」 | 同意屏幕不是「内部」，或项目不在公司组织下 | 回到第 1、3 步检查 |

## 给其他公司用

「内部」客户端只能连本公司账号，所以：

- **私有化部署的客户**：在客户自己的 Workspace 里按上面第 1 到 6 步做一遍，用客户自己的客户端和回调地址。数据从客户的服务器直接到 Google，不经过我们。
- **云端版对外开放（以后）**：同意屏幕要改成「外部」并通过 Google 的验证和 Gmail 的安全评估；2027-02-01 以后助理读写 Gmail / 日历要改走 Google 的 Workspace MCP 服务器，用另一个勾了「AI 赋能的智能体」的客户端（还没实现）。

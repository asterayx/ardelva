# 私有化部署

把 Ardelva 整套（网页、Agent、记忆、对话、文件、代码沙盒）装到客户自己的服务器上。客户可以先在云端版（Cloudflare）试用，确定要私有化时再部署到自己的机器。

**和云端版是同一份代码、同一份构建产物**：`npm run build` 生成的 `dist/` 原样在本机运行，只是运行环境不同。私有化部署不需要改任何代码，也没有单独维护的分支。

## 怎么做到的

云端版和私有化版的完整架构（含架构图）见 [docs/architecture](../../docs/architecture/README.md)。

Cloudflare Workers 的运行时 workerd 是开源的，wrangler 能在本机完整模拟 Workers 的各项服务，并把数据存到本地磁盘。私有化部署就是在服务器上用它长期运行：

| 云端版 | 私有化版 |
|---|---|
| Worker（Cloudflare 边缘节点） | workerd，在服务器本机运行 |
| Durable Object（每个用户一个 SQLite） | 同样每个用户一个 SQLite，文件在 `DATA_DIR/state` |
| R2（附件、生成的文件） | 本地磁盘，也在 `DATA_DIR/state` |
| Cloudflare Containers（run_python 沙盒、附件 OCR、导出 PDF） | 本机 Docker，同一个镜像（`sandbox/Dockerfile`） |
| Durable Object 闹钟（定时任务） | 同样支持 |
| 自定义域名 + HTTPS | Caddy 自动申请证书 |
| `wrangler secret put` 设置的密钥 | `DATA_DIR/ardelva.env` |

`selfhost/server.mjs` 是启动器：在 127.0.0.1 的内部端口运行 Worker，对外端口只转发应用自己的请求。wrangler 本地运行时自带的调试接口（`/cdn-cgi/…`，可以不登录读写所有存储）一律不对外（路径解码、合并斜杠后再判断）。Worker 异常退出时自动重启。

服务器发出的请求（网页读取、HTTP 工具、自定义工具、MCP、模型服务、日历订阅、IMAP 等）默认只能访问公网，访问不了本机和内网地址，防止有人借助理或填写的地址读到本机的调试接口和内网服务（SSRF）。模型、搜索、MCP 部署在内网时，在 `ardelva.env` 的 `ALLOW_PRIVATE_HOSTS` 里列出这些主机（见 `ardelva.env.example`）。这个检查只看地址本身，不做 DNS 解析；条件允许时再在防火墙上限制 Worker 的出站。

新账号默认的模型服务由 `DEFAULT_LLM_BASE_URL` 决定，不设置时新账号不带模型服务商，用户在设置里自己添加。

## 服务器要求

- Ubuntu 22.04 / 24.04 或 Debian 12，有 root 权限
- 建议 2 核 4 GB 内存以上（沙盒跑 pandas、matplotlib 比较占内存），磁盘 20 GB 以上（沙盒镜像约 2 GB，含导出 PDF 用的无界面 Chromium）
- 一个已解析到这台服务器的域名（用于 HTTPS）；开放 80、443 端口
- 机器最好只用来跑 Ardelva：沙盒需要 Docker 权限，而 Docker 权限等同于 root

## 安装

```bash
# 在你的电脑上：把 server 目录传到服务器
rsync -a --exclude node_modules --exclude dist --exclude .wrangler server/ root@服务器:/opt/ardelva/

# 在服务器上
sudo bash /opt/ardelva/selfhost/install.sh --domain agent.example.com
```

安装完会显示访问地址和访问令牌（只显示一次）。网页登录页选「使用访问令牌」；iPhone 在「设置 > 云端 Agent」里填服务器地址，再用访问令牌登录。

其他选项：`--no-caddy`（已经有 Nginx 等反向代理，把它转发到 `127.0.0.1:8787` 即可，WebSocket 要开）、`--no-sandbox`（不装 Docker，不提供代码沙盒；笔记导出 PDF 退回浏览器打印）、`--data`、`--port`。

## 登录方式

编辑 `/var/lib/ardelva/ardelva.env`，然后 `systemctl restart ardelva`：

- **访问令牌**（默认）：`AUTH_TOKENS={"令牌":"用户ID", "另一个令牌":"另一个用户"}`，适合个人或小团队。每个用户 ID 有独立的对话、记忆和配置。
- **账号登录（OIDC）**：填 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`，可以用客户自己的 Logto、Authentik、Keycloak 等。回调地址是 `https://域名/auth/callback`。

## 连接 Google 日历和 Gmail（可选）

客户用 Google Workspace 时，在客户自己的 Workspace 里建一个「内部」类型的 OAuth 客户端，回调地址填 `https://域名/auth/google/callback`，把 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 填进 `/var/lib/ardelva/ardelva.env` 后 `systemctl restart ardelva`。完整步骤（建项目、启用 API、同意屏幕、客户端、管理控制台放行、常见问题）见 [docs/google-workspace.md](../../docs/google-workspace.md)。不配置时，Gmail 用应用专用密码（IMAP）连接，Google 日历用 iCal 私密地址订阅（只读）。

## 升级

```bash
rsync -a --exclude node_modules --exclude dist --exclude .wrangler server/ root@服务器:/opt/ardelva/
sudo bash /opt/ardelva/selfhost/install.sh --domain agent.example.com   # 重复运行就是升级，数据和配置保留
```

数据库结构的变化和云端版一样，在代码里自动迁移。

## 备份和恢复

- 每天 03:30 自动备份到 `/var/lib/ardelva/backups`（保留 14 份），包括所有数据和 `ardelva.env`。手动备份：`sudo systemctl start ardelva-backup`
- 备份时服务会停几秒，保证数据库一致
- **`ardelva.env` 里的 `MASTER_KEY` 一定要和数据一起保存**：服务器上保存的 API Key 是用它加密的，丢了就解不开
- 恢复：`systemctl stop ardelva && tar -xzf 备份文件 -C /var/lib/ardelva && systemctl start ardelva`

## 运维

```bash
journalctl -u ardelva -f          # 日志
systemctl restart ardelva         # 重启
docker ps                         # 正在运行的沙盒容器（每个对话一个，10 分钟没用自动回收）
```

## 已知限制

- **默认的免费网页搜索会访问外部服务**：每个账号预置了 Exa、Parallel 的免 Key 搜索 MCP，用户没有配置搜索服务时，搜索词会发到 `mcp.exa.ai` / `search.parallel.ai`。要让数据不出域，在 `ardelva.env` 里设置 `DEFAULT_SEARCH_MCP=off`（已有账号里的这两项也会移除），需要搜索时让用户添加自建 SearXNG 等搜索服务。

- **iPhone 推送通知**：需要 App 所属开发者账号的 APNs 密钥。私有化部署默认没有推送；App 打开时照常收到结果。
- **从云端迁移数据**：目前不提供云端到私有化的数据迁移，私有化部署从空数据开始（模型服务商、外部服务等配置可以在 iPhone 上重新同步上去）。
- 启动时会看到 `Unable to fetch the Request.cf object` 的警告，可以忽略（本机没有 Cloudflare 的请求元数据）。

## 开发约定：保持云端版和私有化版一致

- 只用 wrangler 能在本机运行的 Cloudflare 服务：Durable Object、R2、Containers、KV、D1、Queues 等。**不要用只能在云端运行的服务**（例如 Workers AI、Browser Rendering、Vectorize），需要时做成可配置的外部 HTTP 服务。
- 新的配置一律通过环境变量（`env.X`）读取，并补充到 `selfhost/ardelva.env.example`。
- 不要依赖 `request.cf`、Cloudflare 专有的请求头或自定义域名；需要对外地址时用 `PUBLIC_URL`（见 `src/index.ts` 的 `publicURL`）。
- 私有化部署的端到端测试（包括真实的 Docker 沙盒）不随每次推送运行，以节省 CI 和部署时间。改动了运行环境相关的代码、或者给客户部署前，在 GitHub Actions 里手动运行 `selfhost` 工作流；本地运行：`npm run build && npm run selfhost:prepare && npm run test:selfhost`。

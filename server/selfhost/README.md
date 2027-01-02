# 私有化部署

把 Ardelva 整套（网页、Agent、记忆、对话、文件、代码沙盒）装到客户自己的服务器上。客户可以先在云端版（Cloudflare）试用，确定要私有化时再部署到自己的机器。

**和云端版是同一份代码、同一份构建产物**：`npm run build` 生成的 `dist/` 原样在本机运行，只是运行环境不同。私有化部署不需要改任何代码，也没有单独维护的分支。

私有化 Miniflare 模式可选启用[分析型表格](../../docs/architecture/analytical-tables.md)。需要 Python 3.11+，快照与其他数据一起保存在 state 中。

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

启动器按 `selfhost:prepare` 生成的配置选择运行方式。启用 Docker 时默认使用 Wrangler。需要同时使用分析表与 Python 时，启动器设置 SELFHOST_SANDBOX_IMAGE 后可用 Miniflare，详见[组合部署步骤](../../docs/ardelva-knowledge-phase2.md#同时运行-python-和分析表)。以 `SANDBOX=off` 构建运行配置时，默认由 Miniflare 直接启动 workerd，省去开发代理和文件监听。两种方式都从 `ardelva.env` 读取应用配置，沿用 `DATA_DIR/state/v3` 下的 SQLite 和 R2 数据。HTTP 和 WebSocket 入口均拒绝外部请求传入 `MF-*` 内部控制头。

**回退方式**　Wrangler 不支持分析表，需要先关闭 ANALYTICAL_TABLES。停止原实例，在启动器的进程环境中设置 `SELFHOST_RUNTIME=wrangler` 后重启。使用 systemd 时，可通过 `systemctl edit ardelva` 在 `[Service]` 下添加 `Environment=SELFHOST_RUNTIME=wrangler`，再执行 `systemctl restart ardelva`。此选项写入 `ardelva.env` 无效。两种方式不能同时打开同一数据目录。升级 Wrangler 或 Miniflare 时应一起核对版本并运行无沙盒的 `test:selfhost`，它会双向切换运行方式，验证历史对话、组织、附件和密钥可用。

服务器发出的请求（网页读取、HTTP 工具、自定义工具、MCP、模型服务、日历订阅、IMAP 等）默认只能访问公网，访问不了本机和内网地址，防止有人借助理或填写的地址读到本机的调试接口和内网服务（SSRF）。模型、搜索、MCP 部署在内网时，在 `ardelva.env` 的 `ALLOW_PRIVATE_HOSTS` 里列出这些主机（见 `ardelva.env.example`）。这个检查只看地址本身，不做 DNS 解析；条件允许时再在防火墙上限制 Worker 的出站。

可选的 `ORG_INTERNAL_AI_URLS` 按完整 Base URL 限制组织库中可使用的模型、向量化、重排与语音识别服务，包括成员个人配置。多个地址以逗号分隔。未设置时允许外部服务，显式留空禁用。私网地址仍需通过网络安全检查。

**升级时请注意组织资料的去向。** 在「管理中心 → 设置 → 模型使用模式」可选企业完全管控、公私分离或自由选择。企业库与知识包遵循同一策略。托管的默认企业组织初始为企业完全管控。新建普通组织和独立 Ardelva Knowledge 默认自由选择。旧版独立知识组织保留原始初始化策略时，也会切换到自由选择。已有组织保存过的组织优先或禁止个人 API 策略按公私分离处理，强制托管限制优先。

自由选择允许将成员有权访问的资料发给成员选择的个人服务商，个人承担相应费用。升级本身不会批量发送资料。成员发起请求时，问题、授权后提供给对话模型的片段、写作资料或听写录音可能发往该成员配置的服务商。个人模型调用由个人承担费用，不占组织模型月度额度，也不计入组织模型用量。

需要企业资料只交给本组织 API 时，请选择公私分离。还要限制个人服务时，在托管部署中选择企业完全管控。调用失败不会自动改用另一家。企业库和知识包的文档向量化、索引、查询向量、候选重排和后台任务始终使用所属组织的配置。多组织部署启用团队空间后，普通组织也可通过个人助理检索。首次建索引或补算向量会使用组织资源。没有可用向量时仍可全文检索。团队听写合并组织与当前成员词汇，冲突时采用组织规则。组织提供的托管朗读只供成员在个人库使用。

`ORG_SERVICE_MODE=separate` 让个人配置与组织配置分开保存，该部署可选择公私分离或自由选择。统一托管模式中禁止成员自有服务的限制继续生效。需要阻止组织资料外发时，可在升级前设置 `TEAM_SPACES=off` 暂停团队空间，升级后由管理员选择公私分离或企业完全管控 并检查组织服务，再恢复团队空间。需要限制服务地址时请同时配置出站网络规则。

新账号默认的模型服务由 `DEFAULT_LLM_BASE_URL` 决定，不设置时新账号不带模型服务商，用户在设置里自己添加。

## 服务器要求

- Ubuntu 22.04 / 24.04 或 Debian 12，有 root 权限
- 建议 2 核 4 GB 内存以上（沙盒跑 pandas、matplotlib 比较占内存），磁盘 20 GB 以上（沙盒镜像约 2 GB，含导出 PDF 用的无界面 Chromium）；多人使用见下面「推荐配置」和「存储容量」
- 一个已解析到这台服务器的域名（用于 HTTPS）；开放 80、443 端口
- 机器最好只用来跑 Ardelva：沙盒需要 Docker 权限，而 Docker 权限等同于 root

## 安装

```bash
# 在你的电脑上：把 server 目录传到服务器
rsync -a --exclude node_modules --exclude dist --exclude .wrangler server/ root@服务器:/opt/ardelva-source/

# 在服务器上
sudo bash /opt/ardelva-source/selfhost/install.sh --domain agent.example.com
```

安装完会显示访问地址和访问令牌（只显示一次）。网页登录页选「使用访问令牌」；iPhone 在「设置 > 云端 Agent」里填服务器地址，再用访问令牌登录。

其他选项：`--no-caddy`（已经有 Nginx 等反向代理，把它转发到 `127.0.0.1:8787` 即可，WebSocket 要开）、`--no-sandbox`（不装 Docker，不提供代码沙盒；笔记导出 PDF 退回浏览器打印）、`--data`、`--port`。

## 用 Docker 部署

不想在系统上装 Node.js、systemd 服务时，用镜像部署：任何装了 Docker 的 Linux 都可以（Mac 上用 Colima 或打开了主机网络的 Docker Desktop，适合试用和测试）。镜像里是同一份构建产物和同一个启动器（`selfhost/server.mjs`），数据目录的结构和 `install.sh` 装的一样，可以互相迁移。

```bash
cd server/selfhost
cp compose.env.example .env          # 填 PUBLIC_URL；数据默认放在 ./data
docker compose up -d --build
docker compose logs ardelva | grep 访问令牌   # 第一次启动生成的访问令牌，只显示这一次
```

- **HTTPS**：最省事的是 Cloudflare Tunnel，证书在 Cloudflare，服务器不用开任何端口。在 Cloudflare 控制台（Zero Trust → Networks → Tunnels）新建 Tunnel，公网主机名填你的域名、服务填 `http://localhost:8787`，把令牌填进 `.env` 的 `TUNNEL_TOKEN`，然后 `docker compose --profile tunnel up -d`。不用 Tunnel 时，在宿主机上用 Caddy / Nginx 转发到 `127.0.0.1:8787`（WebSocket 要开）。
- **代码沙盒**：Ardelva 通过挂进去的 `/var/run/docker.sock` 在宿主机的 Docker 里构建沙盒镜像、启动沙盒容器（第一次要几分钟），停止时一起删掉。不要沙盒就去掉 `compose.yaml` 里挂 docker.sock 的那一行。挂 docker.sock 等同于给容器 root 权限，机器最好只跑 Ardelva。
- **ARM 服务器和 Apple 芯片的 Mac**：沙盒镜像默认按宿主机 Docker 的架构构建，ARM 上原生运行 arm64，不用模拟（`SANDBOX_PLATFORM` 可以指定 `linux/amd64` 或 `linux/arm64`）。Cloudflare 只发布 x86 的 `sandbox-shim`，arm64 镜像第一次构建时从同一版本的源码编译，要多几分钟。云端版仍然是 x86。`install.sh` 装的也一样。
- **网络**：用 `network_mode: host`，因为 Ardelva 要从 `127.0.0.1` 连沙盒容器映射出来的端口。默认只监听 `127.0.0.1`。
- **配置和升级**：应用配置在数据目录的 `ardelva.env`，改完 `docker compose restart ardelva`。升级：更新代码后 `docker compose up -d --build`。备份：停掉后打包整个数据目录（含 `ardelva.env` 里的 `MASTER_KEY`）。恢复：把 `state/` 和 `ardelva.env` 一起放回数据目录再启动；只有 `state/` 没有 `ardelva.env` 时容器拒绝启动（新生成的 `MASTER_KEY` 解不开已保存的 API Key）。日志里出现「数据目录是空的，按第一次启动初始化」说明挂载的不是恢复的目录：macOS 上的 colima、Docker Desktop 默认只共享用户主目录，放在 `/tmp` 等位置的目录在容器里是空的。
- **构建镜像**：`docker build -f selfhost/Dockerfile --build-arg BUILD_HASH=$(git rev-parse HEAD) -t ardelva-server .`（在 `server/` 目录，或 `npm run selfhost:image`；`BUILD_HASH` 是网页和 App 里显示的服务器版本，不给就显示「—」），可以推到自己的镜像仓库，在别的机器上用 `.env` 的 `ARDELVA_IMAGE` 拉取。
- **测试**：`npm run selfhost:image && npm run test:selfhost` 用这个镜像跑私有化部署的端到端测试（Linux，需要 Docker）。

## 登录方式

编辑 `/var/lib/ardelva/ardelva.env`，然后 `systemctl restart ardelva`：

- **访问令牌**（默认）：`AUTH_TOKENS={"令牌":"用户ID", "另一个令牌":"另一个用户"}`，适合个人或小团队。每个用户 ID 有独立的对话、记忆和配置。
- **账号登录（OIDC）**：填 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`，可以用客户自己的 Logto、Authentik、Keycloak 等。回调地址是 `https://域名/auth/callback`。

## 组织和多人使用

同一台服务器可以同时服务个人账号和多个团队。新安装默认启用单组织模式和个人服务隔离。初始用户 `owner` 可在「设置 → 组织与邀请 → 新建组织」完成向导，一个实例最多建立一个组织，组织可有多个团队，最多 200 名在籍成员。个人通过 API 配置模型、语音、向量和重排。新账号会保留内置搜索，禁止外发时请先配置 `DEFAULT_SEARCH_MCP=off`。已有实例不会因重新安装而自动修改这些设置。

以下两项仅适用于新安装。第一项启用 tg.ardelva.ai 的个人预置模型与相关服务。第二项让所有登录者自动加入同一个组织，所有者为安装时固定令牌对应的 owner。只想使用邀请加入时省略第二项。可以先用 `--check-args` 校验参数。

```bash
sudo bash selfhost/install.sh --domain agent.example.com --personal-defaults --organization "示例公司"
```

已有部署请先备份，在 `ardelva.env` 中按需配置。使用 OIDC 时，用户 ID 以登录后 `/api/me` 返回的 userId 为准。切换到 OIDC 后要同时核对所有者、创建白名单和备用固定令牌。

```dotenv
ORG_SERVICE_MODE=separate
ORG_SINGLE=on
PERSONAL_STORAGE=sync
ORG_CREATE=allowlist
ORG_CREATORS=owner
# 仅在需要自动加入时启用下列两行
# DEFAULT_ORG=示例公司
# DEFAULT_ORG_OWNER=owner
```

默认组织的所有者被别的账号占了（例如旧版本上线后、管理员登录之前被抢先注册）时：填上 `DEFAULT_ORG_OWNER`，再加一行 `DEFAULT_ORG_OWNER_RECOVER=1` 并重启，该账号下次登录即恢复为所有者，然后在成员列表里降级或移除不认识的账号。恢复后去掉这一行。

启用向导前，将 `ORG_CREATORS` 设为首位负责初始化的个人账号 ID，并留空 `DEFAULT_ORG`。该用户可以选择导入个人资料，默认不复制密钥。中断时使用同一账号和组织名重试，组织已建立时进入管理中心继续初始化。启用单组织模式不会合并已有组织。已有多个组织的服务器请先分开部署。

旧实例已设置 DEFAULT_ORG 且未指定 ORG_SERVICE_MODE 时，继续使用 managed 受管模式。切换到 separate 可能恢复原先被隐藏的个人服务，管理员应先确认允许成员使用外部服务。不要修改 MASTER_KEY。重启后从 Web、iOS 或 Mac 的「设置 → 组织与邀请」核对成员、邀请和服务配置。

从 server 目录运行只读检查。默认验证构建、配置和存储绑定，加上 `--health` 后还会访问回环地址并检查登录方式，并真的从 `PUBLIC_URL` 访问一次，确认打到的是这台服务器（对外地址跳转、打到别的服务或另一台 Ardelva 时检查失败；这台机器访问不到自己的对外地址时只提示，内网和隧道里常见）。若使用其他数据目录或端口，请同步更改参数。

```bash
sudo -u ardelva env DATA_DIR=/var/lib/ardelva node selfhost/check.mjs
sudo -u ardelva env DATA_DIR=/var/lib/ardelva PORT=8787 node selfhost/check.mjs --health
```

详见[个人与团队部署清单](../../docs/unified-deployment.md)。外部 S3 尚未接入。

### 推荐配置

| 人数 | 配置 | 说明 |
|---|---|---|
| 1～20 人 | 2 核 4 GB | 沙盒同时运行的对话不多时够用 |
| 20～100 人 | 4 核 8 GB | 建议配置 |
| 100～200 人 | 4～8 核 16 GB | 沙盒（每个正在用 Python 的对话一个容器）同时运行多时，内存按每个约 300～500 MB 另外估算（未实测） |

依据是下面在 4 核 16 GB 的机器上做的初步压测。注意 Worker 本身（所有用户的对话、记忆、组织）跑在一个 workerd 进程里，主要用一个 CPU 核；更多的核给沙盒容器、Caddy 和系统用。

### 链接分享

私有化部署默认只允许组织成员之间分享。公开分享需要在 `ardelva.env` 设置 `ALLOW_PUBLIC_LINKS=1` 并重启服务，再到网页「组织 → 设置」打开「允许公开分享」。作者加入多个组织时，所有组织都要开启。没有组织的个人账号只能在部署允许公开分享时创建公开链接。设置 `PUBLIC_URL` 为收件人可访问的 HTTPS 地址。

关闭策略会暂停现有公开链接。若需永久停止某条分享，请在「我的分享」或组织的「链接分享」页撤销。更新方式与可见内容见[使用说明](../../README.md#链接分享)。

### 初步压测（200 人）

`test/loadtest-org.mjs`：用和客户机器相同的启动方式（`selfhost/server.mjs`）跑 200 个用户的默认组织，模拟模型按真实速度流式输出（每个回复约 2 秒），不含沙盒。在本机运行：`npm run build && SANDBOX=off node selfhost/prepare.mjs && npm run loadtest:org`，不需要 Cloudflare 账号。

| 项目 | 早期版本结果（4 核 16 GB 的云主机） |
|---|---|
| 空载内存 | 约 250 MB |
| 199 人同时第一次登录（建账号、加入组织） | 全部完成 2.6 秒（只在第一次） |
| 组织改模型配置，推送到 200 人 | 保存 0.2 秒，200 人都生效约 0.6 秒 |
| 200 个 WebSocket 同时在线 | 内存约 690 MB |
| 并发 50 个对话 | 首字延迟约 0.3 秒；除模型外的额外耗时 p95 0.4 秒 |
| 并发 100 个对话 | 首字延迟约 0.45 秒；额外耗时 p95 0.55 秒 |
| 并发 200 个对话（所有人同一秒发送，极端情况） | 首字延迟约 0.9 秒；额外耗时 p95 1.2 秒 |
| 管理页查询（成员、用量、审计） | 20 ms 以内 |
| 跑完 350 个对话后 | workerd 内存约 850 MB，数据目录 173 MB（几乎都是每人约 0.85 MB 的空库和预写日志） |

#### 2026-12-12 回归压测

在 Linux 上限制为 4 核、16 GiB，使用磁盘持久化、固定令牌、默认组织和本地模拟模型，关闭沙盒。合入 master 后的基线为 `8a77442`，优化版本为 `f882f38`。两版使用相同的分段计时方法，每轮从空数据目录开始，保持 200 个用户在线，依次执行 50、100、200 并发。RSS 为采样时刻服务进程树中 workerd 的合计值，不含 Node.js 和其他进程，也不代表峰值。

| 指标 | 合并基线 | 优化后第 1 轮 | 优化后第 2 轮 |
|---|---:|---:|---:|
| 199 人首次加入全部完成（ms） | 4292 | 3561 | 2893 |
| 保存组织配置（ms） | 550 | 349 | 344 |
| 200 人均看到新配置，含轮询（ms） | 970 | 577 | 604 |
| 50 并发首字 P95（ms） | 662 | 530 | 464 |
| 100 并发首字 P95（ms） | 1471 | 718 | 753 |
| 200 并发首字 P95（ms） | 2919 | 2121 | 2216 |
| 200 并发发送至确认 P95（ms） | 2083 | 1520 | 1493 |
| 200 并发发送至模型收到请求 P95（ms） | 2871 | 2095 | 2153 |
| 200 个 WebSocket 在线 RSS（MB） | 639 | 359 | 355 |
| 结束时 RSS（MB） | 932 | 604 | 600 |
| 累计 CPU 时间（秒） | 14 | 9 | 8 |
| 数据目录（MB） | 149 | 141 | 141 |

每轮 350 个对话全部成功，核对用量为 175,000 输入、35,000 输出 token，每轮另有 350 次非流式辅助请求。首字从客户端发出消息计到 WebSocket 收到首个非空文本。脚本在计时后读取运行记录，将服务端排队和请求准备时间与客户端、模拟模型的时间对齐。workerd 的时钟随 I/O 更新，分段数据为近似值，各段 P95 不能相加。

首次加入、配置同步和结束时内存两轮均达到目标。50 并发首字 P95 只有一轮低于 500 ms，200 并发两轮均高于 1500 ms。200 并发时，仅发送到模拟模型收到请求的 P95 就超过 2 秒。下一步应重点检查用户对象重新激活、任务排队和磁盘写入。使用 Docker、真实模型或不同存储介质时需另行压测。

上一轮优化记录可在 `fee789a` 的本页查看，当时的基线为 `ef7b6e6`，优化版本为 `ed64d6b`。

启动器关掉了 wrangler 默认开着的本地 trace 记录（`X_LOCAL_OBSERVABILITY=false`）：它把每个请求的 trace 写进 `state/v3/observability`、从不清理，每个对话轮次约 160 KB，还让延迟多了一倍。

### 存储容量

数据都在 `DATA_DIR`（默认 `/var/lib/ardelva`）：`state/` 是数据库和文件，`backups/` 是每天的备份。

**会一直增长的**（不删就一直留着）：

| 数据 | 估算（按一个重度用户每个工作日 20 轮对话、3 个附件） | 说明 |
|---|---|---|
| 对话（含工具结果） | 每轮 5～50 KB，一年约 50～150 MB | 网页读取的结果每段最多 1.8 万字，占大头 |
| 附件 | 每个约 1～3 MB，一年约 1 GB | 原文件 + 提取的文字 + 扫描页图片，最大 50 MiB；删除对话时一起删 |
| 生成的文件、笔记图片、导出的 PDF | 一年约 50～200 MB | |
| 记忆 | 一年约 10～30 MB | 每条带一个 1024 维向量（4 KB） |
| 笔记 | 文字很小 | 每篇保留最近 50 个版本（全文），常改的长笔记会多一些 |
| 会议录音 | 默认转写完就删 | 设成永久保留时每小时约 30 MB（两路 AAC 32 kbps） |

**有上限、自动清理的**：运行记录 90 天，接口调用记录 30 天，邮件条目 90 天，同步事件最近 5000 条，组织审计日志 1 年；每个用户的固定开销约 1 MB。SQLite 删掉的数据不会让文件变小（空间会被之后的数据复用）。

**固定占用**：Docker 沙盒镜像约 2 GB（升级时新旧镜像同时存在，留 5 GB）；`node_modules` 和构建产物约 1 GB；系统日志由 journald 限制大小。

按「附件占大头」估算，每人每年约 0.3 GB（轻度）到 1.5 GB（重度、经常发 PDF 和扫描件）：

| 人数 | 一年的数据（`state/`） | 建议磁盘（本机留 3 份备份，另有异地备份） |
|---|---|---|
| 20 人 | 6～30 GB | 100～150 GB |
| 100 人 | 30～150 GB | 200～600 GB |
| 200 人 | 60～300 GB | 400 GB～1.2 TB |

**备份是最大的开销**：现在的 `backup.sh` 每天把整个 `state/` 打一个完整的压缩包，默认本机保留 14 份。数据库文字能压到 1/3～1/5，附件、图片基本压不动，14 份备份大约是数据量的 5～12 倍（上表按 3 份算，约 3 倍；再加上备份时临时多出的一份）。数据量上百 GB 时，把保留份数调小（`systemctl edit ardelva-backup.service`，加上 `[Service]` 和 `Environment=KEEP=3`），并把备份同步到另一台机器或对象存储。磁盘建议用可以在线扩容的云盘。

`du -sh /var/lib/ardelva/state /var/lib/ardelva/backups` 可以看实际占用。

## 连接 Google 日历和 Gmail（可选）

客户用 Google Workspace 时，在客户自己的 Workspace 里建一个「内部」类型的 OAuth 客户端，回调地址填 `https://域名/auth/google/callback`，把 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 填进 `/var/lib/ardelva/ardelva.env` 后 `systemctl restart ardelva`。完整步骤（建项目、启用 API、同意屏幕、客户端、管理控制台放行、常见问题）见 [docs/google-workspace.md](../../docs/google-workspace.md)。不配置时，Gmail 用应用专用密码（IMAP）连接，Google 日历用 iCal 私密地址订阅（只读）。

## 升级

```bash
rsync -a --exclude node_modules --exclude dist --exclude .wrangler server/ root@服务器:/opt/ardelva-source/
sudo bash /opt/ardelva-source/selfhost/install.sh --domain agent.example.com   # 重复运行就是升级，数据和配置保留
```

将新版本上传到管理员持有的独立源码目录。不要覆盖正在运行的程序目录。安装脚本在 `/opt/ardelva-releases/` 下新建目录构建，先检查配置，再为已有的 systemd 部署备份数据并保存原服务定义。保持原有的 `--data`、端口和代理选项。

若切换服务或健康检查失败，脚本会尝试恢复上一个 `ardelva.service` 并重启。此操作仅回退服务定义。数据、代理和系统软件包需要单独核对。若新程序已修改数据库，请按下节从升级前的快照恢复。成功后用 `systemctl cat ardelva` 核对当前目录，保留上一版和升级前快照，旧构建目录需要按磁盘容量自行清理。

## 备份和恢复

- 每天 03:30 自动备份到 `/var/lib/ardelva/backups`（保留 14 份），包括所有数据和 `ardelva.env`。手动备份：`sudo systemctl start ardelva-backup`
- 备份脚本由管理员持有，位于 `/usr/local/lib/ardelva/backup.sh`。服务在复制一致性快照时暂停，复制完成就重启，随后压缩并校验。支持 reflink 的文件系统可共享数据块。其他文件系统会完整复制，需额外预留一份未压缩数据的空间，停机时长取决于数据量和磁盘速度。
- **`ardelva.env` 里的 `MASTER_KEY` 一定要和数据一起保存**：服务器上保存的 API Key 是用它加密的，丢了就解不开
- 使用本机生成、来源可信的快照执行 `sudo bash /usr/local/lib/ardelva/restore.sh /var/lib/ardelva/backups/快照.tar.gz`。脚本先在空目录解包，校验后停服切换整套数据和配置，原数据保留在输出的私有目录中。恢复后检查登录、对话、附件和加密配置，再按保留策略处理旧副本。请预留足够空间，避免原地覆盖解包。

## 运维

```bash
journalctl -u ardelva -f          # 日志
systemctl restart ardelva         # 重启
docker ps                         # 正在运行的沙盒容器（每个对话一个，10 分钟没用自动回收）
```

**网页能打开、能看笔记，但保存失败、一直显示「连接已断开」**：多半是 `PUBLIC_URL` 和浏览器地址栏里的地址不一致（端口、`http`/`https`、用局域网 IP 或另一个域名打开）。服务器只认 `PUBLIC_URL`，来源对不上的写操作和实时连接都会被同源检查拒绝。这时网页顶部会提示两个地址，日志里有一条「拒绝来自 … 的浏览器写操作或实时连接：服务器的对外地址是 …」。把 `PUBLIC_URL` 改成用户实际访问的地址后重启；`curl <地址>/api/health` 返回的 `origin` 就是服务器认的对外地址。

**对外地址的验证**：`PUBLIC_URL` 只在 `ardelva.env` 里填（不在网页里改：填错会挡住所有人的保存，连改回来的设置都存不了）。有三处会验证它：

- 服务启动后验证一次，结果写进日志：「对外地址 … 验证通过」，或者说明跳转到了哪里、打到了另一台 Ardelva、上面不是 Ardelva。
- `node selfhost/check.mjs --health`（见上文）。
- 网页「设置 → 账号」和管理中心的组织概览里有「对外地址」：显示配置的地址、服务器从对外地址访问自己的结果、当前浏览器的地址对不对，可以点「重新验证」。

验证方法：`/api/health?probe=<随机数>` 返回用服务器密钥算的签名（不含密钥本身），本机和对外地址各要一次，一样就是同一台。

## 已知限制

- **默认的免费网页搜索会访问外部服务**：每个账号预置了 Exa、Parallel 的免 Key 搜索 MCP，用户没有配置搜索服务时，搜索词会发到 `mcp.exa.ai` / `search.parallel.ai`。要让数据不出域，在 `ardelva.env` 里设置 `DEFAULT_SEARCH_MCP=off`（已有账号里的这两项也会移除），需要搜索时让用户添加自建 SearXNG 等搜索服务。
- **读 X（Twitter）帖子默认不走外部接口**：云端版用 FxEmbed 的公共接口读 x.com 的帖子和长文；私有化部署不带这一项，x.com 的地址和别的网页一样直接抓（通常拿不到正文）。需要时在 `ardelva.env` 里设置 `X_POST_API`（公共接口或自建的 FxEmbed），助理只把帖子编号发过去。

- **iPhone 推送通知**：需要 App 所属开发者账号的 APNs 密钥。私有化部署默认没有推送；App 打开时照常收到结果。
- **从云端迁移数据**：目前不提供云端到私有化的数据迁移，私有化部署从空数据开始（模型服务商、外部服务等配置可以在 iPhone 上重新同步上去）。
- 启动时会看到 `Unable to fetch the Request.cf object` 的警告，可以忽略（本机没有 Cloudflare 的请求元数据）。

## 开发约定：保持云端版和私有化版一致

- 只用 wrangler 能在本机运行的 Cloudflare 服务：Durable Object、R2、Containers、KV、D1、Queues 等。**不要用只能在云端运行的服务**（例如 Workers AI、Browser Rendering、Vectorize），需要时做成可配置的外部 HTTP 服务。
- 新的配置一律通过环境变量（`env.X`）读取，并补充到 `selfhost/ardelva.env.example`。
- 不要依赖 `request.cf`、Cloudflare 专有的请求头或自定义域名；需要对外地址时用 `PUBLIC_URL`（见 `src/index.ts` 的 `publicURL`）。
- 私有化部署的端到端测试（包括真实的 Docker 沙盒）不随每次推送运行，以节省 CI 和部署时间。改动了运行环境相关的代码、或者给客户部署前，在 GitHub Actions 里手动运行 `selfhost` 工作流；本地运行：`npm run build && npm run selfhost:prepare && npm run test:selfhost`。

新安装使用 `PERSONAL_STORAGE=sync`。企业资料保存在服务器，个人库在本机读写并与同一用户的服务器副本双向同步。Web 端请使用 HTTPS 或 localhost。升级已有实例时先备份，在环境文件中明确设置 `PERSONAL_STORAGE=sync` 并重启，更新所有客户端。旧版仅本机资料需要用户确认关联。详见[个人知识库同步](../../docs/personal-library-sync.md)。

## 可选的 Ardelva Knowledge

需要一个独立的标准知识组织时，先核对单组织占用情况、创建者白名单和分析型表格运行条件，再按[部署与更新手册](../../docs/ardelva-knowledge-deployment.md)初始化。知识包独立分发，默认不会下载数据或开通模型服务。NASA 和 Azure 由客户核实内部使用权限后分别[从官网获取并安装](../../docs/ardelva-knowledge-deployment.md#可选的官网直连安装)。见[数据来源和许可范围](../../docs/ardelva-knowledge-sources.md)。

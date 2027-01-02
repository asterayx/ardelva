# Ardelva VPS 单机安装包

适合全新 Linux 主机或独立 Docker 卷。需要 Docker Engine、Compose v2（支持 --wait）、Bash、OpenSSL、GNU tar 和 sha256sum。无需安装 Node 或配置 Cloudflare 账号。请按 CPU 选择 amd64 或 arm64，并留出镜像、附件和备份的磁盘空间。

## 安装

从可信发布渠道取得压缩包与对应的 .sha256 文件。在只有管理员可访问的目录中运行下列命令，把文件名、域名换成实际值。只在本机试用时可省略网址，默认 http://127.0.0.1:8787。

```bash
sha256sum -c ardelva-vps-v1.2.3-amd64.tar.gz.sha256
tar -xzf ardelva-vps-v1.2.3-amd64.tar.gz
cd ardelva
bash install.sh https://notes.example.com
```

保存首次显示的登录令牌，在网页中使用令牌登录。首次安装生成随机 MASTER_KEY 和 owner 令牌。安装包不含客户密钥。默认只允许 owner 创建组织，模型服务需自行配置。不要公开终端记录、备份或 private 目录。请保持 private 目录权限为 0700，其内的配置文件需要能由容器中的非 root 用户读取。

应用只绑定宿主机回环端口。可在首次安装前用 export ARDELVA_PORT=8788 修改宿主机端口。对外服务时，请将域名解析到 VPS，并使用支持 WebSocket 和流式响应的 HTTPS 反向代理。例如同机 Caddy 配置如下。

```caddyfile
notes.example.com {
    reverse_proxy 127.0.0.1:8787 {
        header_up -X-Real-IP
        header_up X-Forwarded-For {remote_host}
    }
}
```

检查 docker compose ps 及 /api/health。若使用以上独占入口，且已确保代理覆盖客户端地址头，可在 private/ardelva.env 中设置 TRUST_PROXY=1 以便按真实 IP 限流。默认按直连对端限流，Docker 网桥可能将用户合并为一个来源。不要允许公网直连后端。修改配置时先 chmod 600 private/ardelva.env，编辑后 chmod 444 private/ardelva.env，再执行 docker compose up -d --force-recreate --pull never --wait。PUBLIC_URL 必须与访问地址完全匹配。保留原 MASTER_KEY。

## 在管理中心维护下载凭据

部署完成后，进入「团队 → 管理 → 知识包管理 → 下载凭据」。知识组织所有者可使用 HTTPS 或 localhost 配置凭据。Ardelva Community 还要求部署管理员身份。安装时已保存的令牌可直接测试，无需重新输入。下载源由服务器配置，管理中心不会修改仓库。

- 「测试连接」核对 11 个独立包的发布摘要并抽测归档下载。编辑状态下测试新值，不保存。
- 「验证并保存」通过后立即生效，失败时继续使用原凭据。「移除凭据」仅移除该实例的下载令牌，已安装资料和离线缓存会保留。
- 使用「全选待安装」可跳过已安装的包。安装完成会释放已完成项目的选择状态，后续可重新选择进行维护。

## 选择预装知识包

在终端交互式全新安装时，向导展示 11 个知识包。输入逗号分隔的编号，例如 `08,10`，也可输入 `work`（01 至 07）、`life`（08 至 11）或 `all`。直接回车、`--knowledge none` 或无终端且未指定选项时跳过。未选择时不下载、不创建知识组织。

选择后会启用分析表，由原部署的 owner 通过本机 API 创建或复用 Ardelva Community 的 Ardelva Knowledge 公共库。保留组织管理员配置和用户个人库。已经为其他用途占用的单组织实例不能自动转换。启用自定义登录且没有 owner 固定令牌时，请由获授权的管理员在网页管理中心操作。

- 请使用仅限私有知识包仓库的 GitHub 细粒度令牌，仅需 Contents 读取权限。按提示输入时不会回显。无人值守安装可传入**绝对文件路径**，文件只写令牌并限制为本人可读。不要把令牌本身写入命令行。
- 应用将新凭据保存在数据卷 `/data/knowledge/.github-token`，权限 0600，供管理页面后续下载使用。工具容器无法访问。该目录下的下载缓存和凭据不随 `backup.sh` 备份。恢复后如需重新下载，请重新提供令牌。移除凭据后仍可使用已缓存的版本。
- 从私有 GitHub Releases 下载 `knowledge-v2.0.0-r4`。11 个包均可按编号独立下载，多个来源复用同一份分类归档。已有完整归档也可直接校验并使用。按所选范围解包、校验固定摘要与来源清单，逐来源发布并建立索引。建议预留 50 GB 知识数据磁盘，镜像、模型和完整备份另计。NASA 和 Azure 图文仍须单独授权获取。

升级后如果提示缺少当前版本，请保留现有目录和历史版本。离线部署可把相应的新版独立包（例如 `P01.tar.gz`）或 `knowledge.tar.gz` 放入应用数据卷的 `/data/knowledge/`。管理中心刷新后先校验再安装。已配置下载凭据时，程序优先使用摘要正确的本地归档，必要时下载所选独立包。下载校验成功后才切换同名缓存，原文件保留在 `retained-*/` 目录。若提示存储不足，分别检查数据卷剩余空间和可用 inode。

以下为独立使用示例，先切换到解压后的 ardelva 目录。

```bash
# 全新安装并预装两个个人包
bash install.sh https://notes.example.com --knowledge 08,10 --knowledge-token-file /secure/knowledge.token

# 升级已有安装，同时启用分析表并补齐所有包。普通升级不指定选项，保留原配置
bash install.sh --knowledge all --knowledge-token-file /secure/knowledge.token

# 已运行的同版服务上重试或增装。已启用分析表时无需重启
bash install.sh --knowledge-only 08,10 --knowledge-token-file /secure/knowledge.token
```

首次登录令牌会在知识任务开始前显示，请先妥善保存。下载失败时应用保持运行，修复权限或网络后按提示重试。损坏的缓存需要先移出缓存目录。已发布的来源不会重复导入。进度与结果可在「团队 → 管理 → 知识包管理」核对。更新和回滚依赖已审核的对应版本。备份、升级或恢复前请等待安装任务结束。恢复模式不同时安装知识包。

## 官网图文扩展

这两项属于 07 工程与产品研发。M05 为 NASA Systems Engineering Handbook Rev 2，保留原版 PDF、分章正文、75 张图片和图表索引。M11 是 Azure Architecture Center 及 Well-Architected Framework 的 13 篇精选文章及配图。两者均不包含在离线归档、全选、`07`、`work` 或 `all` 中。

1. 在首次安装的选包提示中输入 `M05`、`M11`、`M05,M11`，也能与离线包混选，如 `08,M05`。仅选官网来源无需 GitHub 令牌。已有服务启用分析表后，管理员也可直接进入「团队 → 管理 → 知识包管理 → 官网图文扩展」。
2. 按来源查看使用条款，确认有权获取、转换、保存和组织内共享图文。NASA 需另核实第三方图表、照片、标识和署名要求，不能暗示 NASA 背书。Azure 需有覆盖选定文章及配图的专项许可或书面授权。没有依据时请跳过该项。向外部模型、向量或重排服务传送内容前另核实权限。
3. 每项输入独立的非敏感授权记录编号，使用 3 至 96 位英文字母、数字、点、连字符或下划线，以字母或数字开头。编号只用于记录和审计，不授予使用权。不要填写口令、个人信息或授权文件正文。在管理页勾选确认后点击「下载并转换」。终端向导输入编号即确认，回车跳过。
4. 应用只从 `www.nasa.gov`、`science.nasa.gov` 或 `learn.microsoft.com` 获取所选内容。请允许相应的 HTTPS 出站访问。转换由应用容器完成，无需在主机安装 Python 或 Poppler。待审版保存在应用私有卷，普通成员不可见。可关闭页面并稍后重新进入。
5. 在管理页核对 Guide.md、章节、插图、图片出处 images.json、LICENSE、原版 PDF（NASA）及清单摘要。图片可放大。勾选审阅确认后点击「确认安装」，再次确认才会发布并建立索引。在公共库 07 目录中打开对应来源的 Guide.md。发布沿用组织权限和审计。

无人值守只能准备待审版。以下示例中的环境变量需由部署方设为真实的非敏感授权记录编号。每个 `--authorize-official` 参数都表示确认并选择相应来源，编号会出现在进程参数和发布审计中。

```bash
# 全新安装，只准备 NASA 待审版
bash install.sh https://notes.example.com --authorize-official M05 "${NASA_REF:?}"

# 已运行的同版实例，已启用分析表，准备 Azure 待审版
bash install.sh --knowledge-only M11 --authorize-official M11 "${AZURE_REF:?}"
```

旧实例未启用分析表时，在更换新版安装包后运行 `bash install.sh --authorize-official M05 "${NASA_REF:?}"` 来升级并启用。未配置固定 owner 令牌的实例，需先启用分析表并由有权限的管理员通过网页操作。

更新时点击「准备更新版」，重新确认授权和审阅文件。下载失败、校验失败或放弃待审版不会替换已发布版本。任务中断时先刷新确认当前状态，再重试。授权到期请「停用来源」并放弃该来源的待审版。停用为软删除，另核对历史、缓存、备份及外部服务留存。`backup.sh` 包含已发布的组织数据，不含待审文件、下载凭据或临时转换目录。不得把图文或原料打进发行镜像或跨客户分发。

## 备份、升级与恢复

- 在安装目录运行 bash backup.sh /绝对路径/backup.tar.gz。脚本短暂停服，复制单机卷后恢复服务，再压缩。归档含明文密钥和数据，务必加密异地保管。禁止向他人发送。
- 升级时先备份，保留旧版安装包。将新版解压到原安装目录的上一级，覆盖发布文件，保留 .env、private 和原 Compose 项目名，再在 ardelva 目录运行 bash install.sh。不要用 docker compose down -v 清理实例。
- 恢复时只使用可信备份。先停止旧服务，解压匹配版本到新目录，执行 export COMPOSE_PROJECT_NAME=ardelva-restored，再运行 bash install.sh --restore /绝对路径/backup.tar.gz。使用和原安装相同的端口。后续操作保持这个项目名。确认登录、笔记和附件正常再切换入口。回滚时用升级前的镜像与同一时间的备份恢复到空卷，勿让旧版直接打开升级后的库。
- 每个实例只允许一个 Node 进程及本地磁盘。禁止多副本、网络文件系统、向应用挂载 Docker socket 或直接使用旧版 workerd 卷。之前的 workerd 安装请继续使用其原有工具。

### 从 demo 更新现有应用

在部署目录用拥有 Docker 权限的部署账号运行。准备 Python 3.9+、Git、curl、Docker 和 Compose v2。主机需要能访问 GitHub、npm、Docker Hub 和应用镜像的系统及 Python 软件源。构建在临时目录和容器内完成，无需在主机安装 Node.js。首次下载时将下面的 `REV` 设为已审阅的脚本提交。这个提交只固定更新工具，每次运行仍获取最新 demo。

```bash
curl -qfsS "https://raw.githubusercontent.com/asterayx/ardelva/${REV:?}/server/runtime/node/update-demo.py" -o update-demo.py
python3 -I update-demo.py my-project --check
python3 -I update-demo.py my-project
```

把 `my-project` 换成现有 Compose 项目名。可用 `docker compose ls` 查询。更新只适用于标准的 `项目名-app-1`、`private/ardelva.env` 和 Node 数据卷。脚本会保留原来的项目名、端口、数据卷、配置、tools 容器和已安装知识包。支持用 `.env` 指定应用镜像，也支持单个标准 Compose 文件加仅指定应用镜像的覆盖文件。其他自定义布局需先检查。使用独立的测试实例，正式版升级仍按上面的离线安装流程进行。

- `--check` 核对目录、服务、目标提交、镜像配置和快照空间，不执行构建或切换。更新命令检查 GitHub demo 分支最新提交的 demo 工作流，拒绝未成功的提交。构建前检查版本祖先关系，切换前复核分支和实例。已在目标版本时不重启。
- 保持 SSH 连接，在维护窗口更新，避免并发写入。构建时原服务继续运行。停服期间校验数据库、附件和分析表，复制数据并仅重建 app。新容器启动前核对挂载，启动后检查健康状态和版本。切换失败时自动尝试恢复配置、数据和旧镜像。中断或回退报错时先检查容器状态和备份，不要反复执行。

#### 回退版本与磁盘清理

**默认保留当前版本和最近一个可回退版本。** 例如从 A 升级到 B，再升级到 C，C 通过健康、版本和挂载检查后保留 B 的快照、配置和回退镜像，清理 A 的历史批次。升级失败、预检和重复运行同一版本都不会触发自动清理。清理异常会显示警告，已成功上线的版本继续运行。

| 操作 | 在部署目录执行 |
| --- | --- |
| 升级，保留一个回退版本 | `python3 -I update-demo.py my-project` |
| 本次升级保留最近两个回退版本 | `python3 -I update-demo.py my-project --keep 2` |
| 只预览本机历史清理范围 | `python3 -I update-demo.py my-project --cleanup-only --check` |
| 不升级、不重启，立即按默认规则清理 | `python3 -I update-demo.py my-project --cleanup-only` |

`--keep N` 只对本次命令生效，最少为 1，也可用于单独清理和预览。旧版脚本用户先按上文重新下载含清理功能的脚本。单独清理不访问 GitHub，适合先处理历史积压。正式清理前会核验最近的回退快照。

- 清理只沿当前项目的连续升级记录查找。部署目录的 `.ardelva-updates/<批次>/` 保存配置和镜像记录，卷内 `/data/.demo-<批次>/node-v1` 保存数据快照。旧脚本留下的批次需能核对版本记录、快照和镜像。缺失、冲突或无法确认的历史可能保留，请检查输出。
- 只删除过期批次对应的 `ardelva-rollback` 和 `ardelva-demo` 标签。保留容器仍在引用的镜像、独立安装包、手工备份、工具镜像、知识包和 Docker 构建缓存。共享层可能仍占用磁盘。脚本不执行全局 Docker 清理。
- 回退后，失败版本运行期间的写入保存在同一批次的 `failed` 目录，需要单独核对，不自动删除。备份含敏感数据，同盘快照无法防止磁盘损坏，请另存加密的异地备份。
- 更新期间，原有回退快照和本次新快照会同时存在。请提前预留构建空间和至少一份完整 `node-v1` 的额外容量。空间不足时不会提前牺牲最后一个回退版本。

## 企业知识库分析表（可选）

默认关闭。需要时在 `private/ardelva.env` 设置 `ANALYTICAL_TABLES=on`，按上文重建应用容器。开启后管理员可把 CSV、XLSX 导入为企业空间中的只读表格，使用表格分页、筛选、排序、查询和 Markdown 动态视图。已启用企业助理的实例可用 company_search 查询授权数据。协作表的编辑和容量限制不变。分析表没有逐行授权，不适合含行级访问限制的业务。

数据库位于应用卷的 `/data/node-v1/analytics`。应用的受控查询进程仅执行固定的 Python 标准库程序，每个查询使用独立只读 SQLite 连接。用户代码继续在工具容器中执行，无法访问此卷。不要给工具容器挂载数据卷。备份前请等待导入结束，预留原始文件、暂存文件、索引、历史版本和备份所需空间。备份和恢复均按原生 catalog 检查组织引用，缺失快照会中止。关闭功能不删除已有快照。

管理员在企业空间地址栏取得 org 和 space。以下命令在安装目录执行，使用与服务相同的系统用户。先将 org 和 space 设为实际 ID。示例导入独立的合成验收表，仅在测试空间使用。

```bash
docker compose exec -T app python3 -B /app/analytics/synthetic.py /data/node-v1 "$org" "$space" 1200000
```

业务导入使用只读挂载，避免将原始文件写入静态网站。下例把 schema.json 和 orders.csv 放到管理员控制的 input 目录，确保容器内 node 用户可读。XLSX 使用相同入口，文件名保留 .xlsx 后缀。

```bash
docker compose run --rm -T --no-deps --pull never -v "$PWD/input:/input:ro" --entrypoint python3 app \
  -B /app/analytics/stage.py /data/node-v1 "$org" "$space" /input/schema.json /input/orders.csv
```

schema.json 需要 source、license、count、columns，样例见镜像内 /app/analytics/retail.json。导入成功后标准输出为 revision。通过有组织及空间管理权限的账号，在既有登录会话向 `/api/o/ORG/spaces/SPACE/create` 发送 POST JSON `{"kind":"table","title":"Orders","revision":"导入返回的哈希"}`。替换时向同一空间的 `publishSnapshot/TABLE` 发送 `{"previous":"当前哈希","revision":"新哈希"}`。表 ID 和字段定义保持稳定。发布前的文件不会出现在知识库中。不要手工更新组织数据库。

## 默认双容器与 Python 隔离

主安装包已包含应用和常驻工具镜像，安装后可直接使用 AI 的 run_python、OCR、图片转换、音频切分及 PDF 导出。需要支持 cgroups 的 Linux Docker，安装程序会拒绝 cgroup 驱动为 none 的机器。正式部署前请确认 CPU、内存、进程数控制器实际可用。建议使用 overlay2，VFS 启动大镜像时会额外复制数据。工具容器设置 1 CPU、1536 MiB 内存和 160 个进程的总上限，主应用和操作系统还需要额外资源。

- 默认只有 app 和 tools。两者使用私有卷内的 Unix 套接字，均无需 Docker API。tools 没有外网、应用密钥和数据卷。只有受信任的执行器管理 Linux 身份和进程。任务进程以非 root 用户运行，清空附加组和环境，只传入固定工具配置，禁止提升权限。
- AI 会话按登录用户和对话分配临时工作区。附件、会议和组织 PDF 使用独立的业务标识。单个实例保留最多 32 个临时工作区，空闲约 10 分钟回收，工作区合计共享 768 MiB 临时内存盘，不参与备份。保存结果请使用应用中的附件或笔记。
- 每次仅开放一个工作区，其余工作区放在只有管理员进程能进入的目录中。切换前执行器回收所有后代进程。无法确认清理完成时，工具容器退出重启，所有临时工作区都会丢失。超时或取消正在执行的任务时清空该任务所在工作区。
- 多人同时调用工具时排队执行。进入全局队列后等待超过 30 秒或工作区已满会返回繁忙。内存、CPU 和临时空间由所有会话共享，单个用户可能影响其他用户的可用性。应为不互信的多租户、需要并发运行长脚本的场景选择动态模式。两种模式都与宿主机共享内核。

## 可选动态沙箱

此模式用 Docker broker 替换常驻工具服务，按工作区启动独立容器。需要 Compose v2.24.4 或更新版本来解析 !override。请先完成同版本的默认安装，再取得相同版本、架构的动态扩展包和校验文件。在压缩包所在目录执行以下命令。

```bash
sha256sum -c ardelva-sandbox-vps-v1.2.3-amd64.tar.gz.sha256
tar -xzf ardelva-sandbox-vps-v1.2.3-amd64.tar.gz
cd ardelva
bash enable-sandbox.sh
docker compose ps
```

仅动态模式的 broker 挂载 Docker socket，它拥有对应 Docker 守护进程的完整控制权，建议使用专用主机或专用守护进程。默认使用 /var/run/docker.sock。若使用专用套接字，请在 .env 中配置 SANDBOX_DOCKER_SOCKET 的绝对路径，确保对应的 Docker 已加载 sandbox-images.tar，并且 broker 有访问权限。应用和 Python 任务容器均不挂载此套接字。动态模式最多保留 4 个工作区，每个容器设置 1 CPU、1536 MiB 内存和 160 个进程上限。

切换模式会使临时文件失效，请避开正在处理的任务。动态模式升级前先切回默认模式，升级或恢复后重新启用同版扩展。旧版本已安装动态扩展的实例，在解压新版主包前也先执行以下步骤，保留数据卷。仅移动扩展生成的覆盖文件，请自行备份自定义配置。

```bash
docker compose down
mv compose.override.yaml compose.override.yaml.disabled
docker compose up -d --pull never --wait
```

## 开发与发布

在源仓库 server 目录使用 Node 24，运行 npm ci、npm run vps:build 和 npm run vps:test。用 ENV_FILE 和 DATA_DIR 指向配置和独立数据目录，再运行 npm run vps:start。设置 ARDELVA_TEST_RUNTIME=node 后运行 npm run test:e2e 和 npm run test:im 可验证原生服务。不要用测试配置提供真实服务。

原生分析回归使用 `TEAM_HOST=vps npm run test:analytics`。设 `ANALYTICS_BROWSER=1` 包含 Chromium 验证，`TEAM_HOST=vps npm run test:analytics-load` 另测 120 万行。直接在宿主机运行需 Python 3.11+、SQLite 3.37+。构建应用镜像后，可设置 ARDELVA_IMAGE 并执行 `node runtime/node/test/analytics-container.mjs` 验证导入、发布、备份和独立卷恢复。该专项只启动 app，使用临时项目和回环端口，可附加 RETAIL_ZIP 和 RETAIL_REFERENCE 验证 UCI 数据。完整安装包和工具容器仍由发行流程验证。

使用 demo 分支的同一提交构建两端。vps-release.yml 在相关 PR 上测试，只在创建 vps-v主版本.次版本.修订号 形式的数字版本标签时上传离线包。两种架构分别验证原生 API、镜像、离线安装、重装和恢复，产物在 Actions 中下载。交付前确认整个工作流通过。常规 CI 和 CF 部署保持原有入口。

### 服务器默认服务

新装 VPS 在 private/ardelva.env 中预置本机提取和 Apple 设备朗读。对话、搜索、转写、向量化、重排留空。管理员可以独立添加、修改或移除每个默认项。未配置的类别仍允许用户添加个人 API。SERVER_DEFAULTS 为网页提供初始值，省略某个类别或设为 null 表示不提供该默认服务。未设置此变量的旧部署继续使用原来的 DEFAULT_LLM_* 和 DEFAULT_SEARCH_MCP 逻辑。

安装管理员使用令牌登录，在「设置 → 服务器管理 → 默认模型与服务」点击「配置服务器默认项」。可先测试草稿再保存。测试会发起真实请求，可能产生费用，不会写入默认项。语音识别需选择不超过 5 MB 的录音，Apple 系统朗读只能在设备端验证。保存后当前 VPS 内的在线账号会收到变更通知，后续请求使用新配置，无需重启容器。更改地址或协议时需要重新输入 API Key。关闭默认项并保存会清除网页保存的该项及其密钥，不影响个人配置。并发修改同一项时，后保存的管理员需要重新打开表单。

每类网页配置用 MASTER_KEY 加密保存在 node-v1/catalog.db，优先于同类环境配置，重启后仍生效。备份时同时保留数据卷和原 MASTER_KEY。未在网页保存的类别继续使用环境文件的配置。SERVER_DEFAULT_ADMINS 为有权编辑和测试的用户 ID 列表，用逗号分隔，请只授权可信的部署管理员。修改环境文件或管理员名单需要重建 app 容器。

如需编辑环境文件，SERVER_DEFAULTS 需为**单行 JSON**。示例中 inference 是应用容器能访问的网关。请替换示例地址和模型 ID。仅在需要访问内网时设置 ALLOW_PRIVATE_HOSTS。

```dotenv
SERVER_DEFAULT_ADMINS=owner
ALLOW_PRIVATE_HOSTS=inference
SERVER_DEFAULTS={"chat":{"name":"Chat A","baseURL":"http://inference:8000/v1","model":"chat-a"},"search":{"kind":"free"},"extract":{"kind":"localExtract"},"speech":{"baseURL":"http://inference:8000/v1","model":"asr"},"embedding":{"baseURL":"http://inference:8000/v1","model":"embed","dimensions":1024},"rerank":{"baseURL":"http://inference:8000/v1","model":"rerank"},"tts":{"kind":"appleTTS"}}
```

| 类别 | 配置 | 独立密钥变量 |
| --- | --- | --- |
| chat | baseURL、model，可选 format 为 openai 或 anthropic | SERVER_CHAT_API_KEY |
| search | kind 为 free、searxng、tavily、exa、parallelSearch、brave 或 serper。searxng 需 baseURL | SERVER_SEARCH_API_KEY |
| extract | kind 为 localExtract、parallelExtract、jinaReader、firecrawl 或 tavilyExtract | SERVER_EXTRACT_API_KEY |
| speech | baseURL、model，可选 language、realtime。使用 deepgram 时只需 kind 和 model | SERVER_SPEECH_API_KEY |
| embedding | baseURL、model，可选 dimensions 和 qwenTemplate | SERVER_EMBEDDING_API_KEY |
| rerank | baseURL、model，可选 qwenTemplate | SERVER_RERANK_API_KEY |
| tts | kind 为 appleTTS，或 openaiTTS 加 baseURL、model 和可选 voice | SERVER_TTS_API_KEY |

将密钥单独放在同一个私有环境文件，勿写入 JSON、地址、镜像或仓库。不同类别即使使用同一供应商也需各自指定密钥。free 使用 Parallel 和 Exa 免费 MCP，不读取服务密钥。搜索词会发送给外部供应商，受免费额度限制。用户可以在「MCP 服务器」中分别关闭这两项。

在类别对象中设置 "allowPersonal":false 可暂时停用该类别的个人 API。恢复允许后原选择和密钥仍然保留。普通用户可在「设置 → 模型服务商」或「设置 → 服务」中选择服务器默认或个人 API。服务器默认项只读。切换对话服务不会连带切换转写和检索服务。启用外部服务会将相应的对话上下文、录音、文档片段或查询发往选定的供应商。

如需展示本机模型加载状态，额外设置以下两行。网关须支持免密钥 GET /v1/models，地址与 chat.baseURL 一致。该主机和端口保留给服务器，普通用户不能借助个人配置切换本机模型。

```dotenv
DEFAULT_LLM_BASE_URL=http://inference:8000/v1
LOCAL_CHAT_MODELS=[{"id":"chat-a","name":"Chat A","aliases":["legacy-a"]},{"id":"chat-b","name":"Chat B"}]
```

备份环境文件后运行 `docker compose up -d --no-deps --force-recreate --pull never --wait app`。环境文件格式错误会阻止启动，此时恢复备份并重新运行命令。

### 服务器管理和双登录

纯 OIDC 旧部署（没有 AUTH_TOKENS）可以用 SERVER_DEFAULT_ADMINS 中列出的准确用户 ID 登录，进入「设置 → 服务器管理 → 默认模型与服务」测试和保存服务。该权限不授予身份认证、用户管理或监控权限。启用服务器管理的双登录部署仍须使用安装管理员令牌编辑，不会将同名 SSO 会话提升为服务器管理员。组织对个人 API 的限制不改变部署管理员权限。

新装 VPS 使用安装管理员令牌访问 `/settings#server`。已有部署需要在环境中保留 AUTH_TOKENS、SERVER_DEFAULT_ADMINS 和 SERVER_DEFAULTS。令牌对应的管理员 ID 必须在安装白名单中。未启用网页管理的旧安装继续使用原有登录配置。

1. 在「身份认证」选择 Logto、Google、Microsoft Entra ID、Authentik、Keycloak 或自定义 OIDC。每个部署同时使用一个签发者。Google 已预填地址，Entra ID 请使用具体租户的 v2.0 签发者。填写实际的 HTTPS Issuer URL 和登录按钮名称，点击「测试连接」验证发现文档。
2. 在身份提供方注册传统网页客户端，复制本页显示的精确回调地址 `https://你的域名/auth/callback`，填入 Client ID 和 Client Secret。更改签发者、服务商或客户端 ID 时需重新填写密钥。可以限制已验证邮箱的域名、关闭新账号自动注册。首次启用时如不允许注册且没有现有账号，普通用户将无法通过 SSO 首次登录。
3. 点击「测试登录」并在新窗口完成登录。测试有效期十分钟，不生成应用会话或新账号。回到原页面，点击「保存并启用 SSO」。新登录立即使用此设置。未通过验证的配置不能启用。原有会话继续有效，按需在用户列表中暂停账号访问。
4. 进入「用户与权限」创建独立普通账号和令牌。生成的令牌仅展示一次，服务器保存摘要。可单独吊销和补发，或关闭普通令牌登录。环境文件中的固定令牌由部署者维护。安装管理员令牌始终保留，紧急登录使用 `/?login=token`。遗失后在宿主机私有配置文件中为原管理员重新生成高强度 AUTH_TOKENS 凭据并重建 app，保留原 MASTER_KEY。
5. 「系统状态」显示运行环境、运行时长、账号数量与 SSO 状态。刷新即可重新读取。
6. 「连接与推送」保存连接 Gmail 和 Google 日历用的 Google 应用（Client ID、Client Secret，回调地址为 `https://你的域名/auth/google/callback`），以及 iPhone 推送的 APNs 密钥（Key ID、Team ID、Bundle ID、.p8 文件内容）。Google Cloud 一侧的步骤见 [docs/google-workspace.md](../../../docs/google-workspace.md)。保存后立即生效，无需重建容器。在此页面保存的一组配置优先于环境文件中的 `GOOGLE_*` 或 `APNS_*`，移除后恢复使用环境文件。更换 Google 应用后，已连接的账号需要重新连接。Android 推送的 `FCM_*` 仍在环境文件中配置。

网页配置加密保存在部署数据库，重启后恢复。旧版 OIDC 环境配置及上一版已保存的 SSO 账号继续使用原身份映射。其他签发者按 issuer 和 sub 区分，切换后不会按邮箱合并，切回原签发者可使用原账号。SERVER_OIDC_ISSUER 仅提供初始建议地址。修改网页设置无需重建容器。身份服务端点变更时请重新测试并启用。

### 可选的运行参数与管理员监控

在实例的 `private/ardelva.env` 中按需设置。保存后重启应用以重新读取配置。

- `VPS_VECTOR_CACHE_MB` 为组织向量缓存预算（MiB）。默认按进程内存上限与物理内存中的较小值计算，先预留 512 MiB，再取剩余量的四分之一，最高 640 MiB。例如，2 GiB 实例默认分配 384 MiB。可显式配置 0–4096 的整数，0 关闭并使用原有的 SQLite 限量扫描。此预算不含应用、线程和 SQLite 自身开销，请预留额外内存。
- `ALARM_CONCURRENCY` 为同时处理的对象闹钟数，默认 8，范围 1–32。单个对象仍串行处理。
- `ALARM_INTERVAL_MS` 为扫描到期闹钟的间隔，默认 200 毫秒，范围 50–1000。缩短间隔会增加空闲时的数据库查询。越界配置会阻止启动。
- `INFERENCE_GATEWAY_URL` 仅为 `SERVER_DEFAULTS` 已声明且省略 `baseURL` 的 chat、embedding、rerank、speech 提供共同的 API 基址。固定端点的 Deepgram 和显式地址优先。各角色的密钥仍单独配置，内网网关仍需加入 `ALLOW_PRIVATE_HOSTS`。
- 不配置 `TELEMETRY_SOCKET` 时，`/telemetry/` 返回 404。启用时只读挂载专用采集目录到容器，并允许应用用户连接该 Unix 套接字。不要挂载 Docker 套接字。页面和历史数据逐次检查 Ardelva 管理员身份。采集器独立运行，缺失时历史接口返回 503，不影响应用其他功能。

示例（采集器目录挂载到 `/metrics`）

```dotenv
INFERENCE_GATEWAY_URL=http://inference:8000/v1
ALLOW_PRIVATE_HOSTS=inference
SERVER_DEFAULTS={"chat":{"name":"Chat","model":"model-id"}}
TELEMETRY_SOCKET=/metrics/live.sock
TELEMETRY_LAYOUT=[{"title":"推理","health":["llm.up"],"metrics":[{"key":"llm.queue","name":"排队","max":0},{"key":"llm.rate","name":"输出","unit":"tok/s"}]}]
```

采集器通过套接字接受 HTTP GET `/history?900`，时间范围可为 900、3600、21600、86400 或 604800 秒。按时间升序返回 application/json，例如 `[[1710000000,{"llm.up":1,"llm.queue":0,"llm.rate":25}]]`。每行包含 Unix 秒数和指标对象，键仅含字母、数字、下划线、句点、冒号和连字符，值为有限数或 null。最多 4096 行、4 MiB，8 秒超时。不要在指标中放入敏感信息，所有返回的指标均可被管理员读取。未设置布局时自动展示最新样本的前 100 项。布局中的 health 指标均大于 0 时显示在线，min/max 设置告警阈值，status 为 true 时按在线状态展示。


### 组织向量检索

在源码的 `server/` 目录执行 `npm run vps:build` 后，可用 `node runtime/node/bench/vector.mjs 3` 单独测三分片向量服务，或用 `node runtime/node/bench/http.mjs` 测打包后的 HTTP 接口。请使用独立测试机，临时目录至少留 2 GiB。后者会在临时卷创建 200 个测试账号和 142,778 条合成向量，用本机模拟推理服务完成问答，并模拟索引写入。输出包括请求耗时、部分检索次数和健康检查耗时，不衡量模型回答质量。

候选阶段已覆盖全部段落的小型查询范围直接在本地扫描。其他查询按 SQLite 行号分给 1–3 个只读工作线程，缓存向量、文档和空间标识。线程按请求过滤可读空间和排除项，把行号交给组织重新检查权限、版本和正文。相同请求仅在组织、索引版本、模型签名和权限范围一致时共享在途计算。相同权限范围与索引的不同查询可按到达顺序合并，每批最多 8 条，分别计算分数。批量计算使用 Node 内置 WebAssembly SIMD，每个线程另用约 1.6 MiB 工作内存。构建阶段从 vector-kernel.wat 编译，无需在部署机安装编译器。缓存不保存用户问题或答案，空闲两分钟后释放线程。

空间知识问答先校验令牌或会话，再进入等待队列，放行时重新核对账号和会话。Node 事件循环每轮放行一个新请求，让健康检查、消息和其他连接也能获得处理时间。已放行的模型请求仍可并发。单进程最多暂存 256 个等待进入的问答请求，超出时返回 HTTP 503 和 Retry-After。

多个组织共享预算。每个分片最多保留 32 个组织的索引，按最近使用顺序淘汰。模型、语料或权限版本变化时重建对应组织的缓存。任一分片超出预算就释放该版本的全部分片，后续查询只对词法候选进行向量打分，并标记部分检索。此时回复会标记部分检索，显示“向量”仍可能只代表给词法候选打分，跨语言问题尤其容易漏召回。

用 `docker compose logs app` 检查 `Vector partition above 80%` 和 `Vector partition over budget`。每行按向量维数 × 4 + 192 字节估算，还要考虑分片偏斜、尾块和索引增长。约 14.3 万条 1,024 维向量已使用约 584 MiB。确认进程内存限制、宿主机余量和其他服务负载后，可在 `private/ardelva.env` 设置 `VPS_VECTOR_CACHE_MB=1024`，重新创建 app 容器并验证检索完整性。不要把缓存预算当作进程 RSS 上限。

同时最多接受 256 个不同的在途任务。按到达顺序处理，只有队列中相邻且索引和权限范围完全相同的查询才会合并，每批最多 8 条。不同部门的权限交替到达时可能逐条计算。队列已满、任务超时、索引持续更新或线程不可用时，只对已授权的词法候选打分并标记部分检索，避免在主线程排队扫库。取消请求只影响该调用者，最后一位调用者取消后任务随即释放名额。无需迁移数据库，关闭缓存并重启即可恢复原路径。

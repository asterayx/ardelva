# Ardelva Knowledge 部署与维护

新版请先看[第二阶段 11 包的部署、来源、验收与运行限制](ardelva-knowledge-phase2.md)。下文首版统计仅涉及原 7 个专业包。

先阅读[私有部署](../server/selfhost/README.md)、[架构](architecture/ardelva-knowledge.md)及[许可清单](ardelva-knowledge-sources.md)。命令从仓库 server 目录执行。离线安装只需 Python 3.11+ 标准库，构建需额外依赖。安装包、备份、原料、日志和审批文件放在仓库外，限制写权限。

## 准备实例

新建专用实例可在私有部署环境文件明确配置下列选项。owner 换成已认证账号的稳定用户 ID。保留部署已有的身份认证、MASTER_KEY、域名和出站安全设置。

```dotenv
ORG_SINGLE=on
ORG_CREATE=allowlist
ORG_CREATORS=owner
ORG_SERVICE_MODE=separate
TEAM_SPACES=on
DEMO_SSO=off
ANALYTICAL_TABLES=on
```

单组织专用实例不设 DEFAULT_ORG、DEFAULT_ORG_OWNER。若已有客户组织，请使用独立实例或已有多组织部署，不清空现有配置。多组织部署请设置 SERVER_DEFAULT_ADMINS 为获准的账号 ID，开启团队空间和分析表，使用固定的 Ardelva Community 组织及其 Ardelva Knowledge 公共库。仅仍有部署管理员身份的所有者可安装。旧的同名客户组织不会被接管。单组织普通向导与本入口互斥。创建者白名单只填获准初始化的账号。若白名单有多人，首位执行此操作的获准账号成为所有者。

分析型表格使用 Miniflare 和本地持久卷。以下示例关闭 Python。需要两者同时使用时，请按[组合部署步骤](ardelva-knowledge-phase2.md#同时运行-python-和分析表)配置本地 Docker 镜像。源码环境先构建，线上部署按既有服务管理流程处理。

```sh
npm ci
npm run build
SANDBOX=off npm run selfhost:prepare
# 在已经配置 DATA_DIR、ENV_FILE 等变量的测试环境启动
SELFHOST_RUNTIME=miniflare node selfhost/server.mjs
```

网页「设置 → 组织 → 创建知识组织」完成初始化，或在同机执行下列命令。安装器用部署已有的 Bearer 身份，外部地址要求 HTTPS，HTTP 仅允许回环地址。用秘密管理器注入 ARDELVA_TOKEN，关闭 shell 跟踪。不要把凭据写到命令行、包或版本库。组织创建和安装均无须提供模型密钥。

```sh
K=selfhost/knowledge
export ARDELVA_URL=https://your-ardelva.example
: "${ARDELVA_TOKEN:?inject administrator token}"
: "${DATA_DIR:?use the running instance data directory}"
ORG=$(python3 -B "$K/install.py" init | python3 -c 'import json,sys; print(json.load(sys.stdin)["org"]["id"])')
python3 -B "$K/install.py" status --org "$ORG"
```

网页管理中心沿用成员邀请、角色、移除、服务配置与用量页面。默认采用自由选择，允许个人 API 处理获授权的资料。需要仅用本组织 API 时，在「设置 → 模型使用模式」选择公私分离。按需要配置组织的 LLM、Embedding、Rerank 等，并使用现有连接检查。未配置组织模型时仍可本地阅读、搜索和统计。需要个人 Agent 使用组织托管模型时，只有在部署管理员明确选择后才配置 ORG_SERVICE_MODE=managed 并选择该组织的模型。此项作用于部署，评估其他组织影响。勿为图方便关闭出站检查。

## 管理中心的下载凭据

在启用了分析表的私有化部署中，以知识组织所有者身份进入「团队 → 管理 → 知识包管理」。Ardelva Community 的所有者还须是部署管理员。下载源由服务器指定，网页只显示仓库名。默认使用 `asterayx/ardelva-knowledge`，保留已有的服务器仓库设置。官网图文扩展仍独立管理。

1. 通过 HTTPS 或 localhost 打开「配置凭据」，输入仅授权该仓库、Contents 只读的 GitHub 细粒度令牌。请勿将令牌发给其他人。
2. 「测试连接」检查所选版本的各独立包摘要，并从一个归档抽读文件头。输入新令牌时只测试输入值，关闭编辑后测试服务器已保存的值。完整文件仍在安装时校验。
3. 「验证并保存」再次检查，通过后原子替换数据卷内的 `knowledge/.github-token`（权限 0600）。同一实例共享凭据，安装向导和管理中心共用此文件。更换失败时原凭据保留。移除凭据不删除本地资料或缓存，也不会在 GitHub 撤销令牌。
4. 选择「全选待安装」可一次选中所有当前可安装的包。混选时安装仅处理可安装项目，确认框列出实际范围。安装完成后自动清除已完成项的勾选。仍可重新选中已安装项目执行校验、更新、回滚、历史版本清理或卸载。

## 离线安装

只从授权渠道接收可信制品。先对照[验收记录](ardelva-knowledge-acceptance.md)的归档摘要，在空目录解包。首版归档直接包含 13 个版本目录。安装器需要与运行实例相同的 state 卷和写权限，容器环境按同一映射路径、同一服务用户执行。不要把测试卷指到客户环境。

```sh
BUNDLE=/srv/inbox/ardelva-knowledge-2027-01-01.tar.gz
PACKS=/srv/knowledge/2027-01-01
sha256sum "$BUNDLE"
mkdir -p "$PACKS"
tar --no-same-owner -xzf "$BUNDLE" -C "$PACKS"
python3 -B "$K/install.py" verify "$PACKS"/*
python3 -B "$K/install.py" install --org "$ORG" --state "$DATA_DIR/state" "$PACKS"/*
python3 -B "$K/install.py" status --org "$ORG"
```

仅安装零售数据时把最后一项通配符改为 `"$PACKS"/T01-*`。每个来源一次只传一个版本。输出包含分块进度、表快照、行数、版本和变更数。需要留存时将输出和错误重定向到受限日志并检查退出码。status 返回已发布版本、资产数及当前账号未完成的分块。无 version 的来源未安装。空间与组织双重管理权限均需要。网络错误或中断可用原账号、同一套包重跑。同版跳过，缺失全文段继续补建。一次安装多个来源时成功部分保留，失败项单独报告。

```sh
python3 -B "$K/install.py" index --org "$ORG"
python3 -B "$K/install.py" disable --org "$ORG" --source M02
python3 -B "$K/install.py" install --org "$ORG" --state "$DATA_DIR/state" "$PACKS"/M02-*
```

停用保留映射和原生历史。回滚采用旧版仍可信的完整包，同路径恢复到原 item。管理员修改过原件或表字段签名变更时发布中止。先比对历史与工作副本，不自动覆盖。破坏性 schema 迁移应使用独立实例验证，或在获准的新表路径发布并同步修订视图。勿直接编辑 SQLite 或清除仍有历史引用的快照。大包可能超过代理超时，核对状态后再试。未完成分块保留在管理员暂存区，成功发布后删除。部署前后通过 backup.sh、restore.sh 及 analytics/verify.py 验证，测试恢复到单独的空目录。备份含环境密钥，严禁随包分发。

## 可选的官网直连安装

VPS 用户可通过[安装向导和知识包管理页面](../server/runtime/node/README.md#官网图文扩展)下载、查看并确认安装，应用镜像已包含所需转换工具。以下是源码环境的独立命令行流程。

M05 为 NASA Systems Engineering Handbook，M11 为 Azure Architecture Center 选集。两者独立启用，默认目录只有官方链接。客户在自己的受控环境运行命令。Ardelva 不提供这些资料的镜像。未确认相应权限时只保留链接。

先在客户环境安装 Python 3.11+ 和转换依赖。NASA 还需 Poppler 的 pdftotext 与 pdftoppm。以下命令从 server 目录运行。查看条款和地址不联网。

```sh
K=selfhost/knowledge
python3 -m venv /srv/knowledge/venv
. /srv/knowledge/venv/bin/activate
python3 -m pip install -r "$K/requirements.txt"
python3 -B "$K/external.py" terms --source M05
python3 -B "$K/external.py" terms --source M11
```

每次只选一个来源。核实[各来源条款及图文例外](ardelva-knowledge-sources.md)，包括下载、转换、保存和组织内使用。Azure 需有明确适用的专项许可或书面授权，不能仅依赖 Learn 通用条款。若开启外部模型、向量或重排服务，另核实允许向服务商发送相关内容。无此依据时保持相应服务关闭。

将 SOURCE 设为 M05 或 M11，BASIS 设为可追溯的非敏感授权记录编号（3 至 96 位，首位英文字母或数字，其余可用英文字母、数字、点、下划线和连字符）。编号会出现在客户本地清单及组织审计中。授权文件由客户自行保管，不要传入文件正文、密钥或个人信息。编号只记录判断，无法授予权利。WORK 指向本次专用、尚未创建的私有目录。

```sh
: "${SOURCE:?choose M05 or M11}" "${BASIS:?use the verified permission reference}" "${WORK:?new private directory}"
env -u ARDELVA_TOKEN python3 -B "$K/external.py" prepare --source "$SOURCE" --basis "$BASIS" --work "$WORK"
```

prepare 仅从该来源的 HTTPS 官方域名下载，拒绝跨到白名单外的重定向。NASA 使用 www.nasa.gov 和 science.nasa.gov，Azure 使用 learn.microsoft.com。单个文件最多 6 MiB。原料写入 WORK/raw，本地审阅版在 WORK/review 下。核对 Guide.md、正文、图表、images.json、LICENSE、出处、版本和 manifest.yaml。下载或检查失败时原有组织资料不变，排查后使用新的 WORK。不得将 WORK 加入安装镜像、共享缓存或跨客户备份。

确认可用后，将 EDITION 设为该次审阅目录（含 manifest.yaml），CONFIRMED_SHA256 设为已核实的完整 64 位清单摘要。使用前文配置的客户实例地址、组织 ID 与管理员令牌。publish 只连接指定 Ardelva 实例，无需开放官方站点的网络访问。不要从未知来源的目录自动读取摘要并批准。

```sh
: "${EDITION:?reviewed edition directory}" "${CONFIRMED_SHA256:?reviewed manifest SHA-256}"
python3 -B "$K/external.py" publish --org "$ORG" --source "$SOURCE" --basis "$BASIS" \
  --edition "$EDITION" --confirm "$CONFIRMED_SHA256"
python3 -B "$K/install.py" status --org "$ORG"
```

在公共库第 07 目录下打开对应来源的 Guide.md。默认成员只读，管理员可查 knowledge.external.confirm 和 knowledge.publish 审计。该流程不会创建公开链接，也不阻止已有阅读权限的人另行复制内容。中断后可重跑同一发布命令。重复发布相同启用版本会跳过写入并继续补建索引。若要更新，使用新的 WORK 和新审核摘要。授权到期时执行下列停用命令，成员将无法从原路径访问正文和附件。停用是软删除，另按许可核对历史、缓存、模型服务和备份的保留及清理要求。

```sh
python3 -B "$K/install.py" disable --org "$ORG" --source "$SOURCE"
```

## 联网构建与审批

仅在隔离构建机执行。使用独立虚拟环境、curl 和仓库源码。源数据下载与安装分开，不在构建机配置部署令牌。SEC_CONTACT 由构建环境注入可联系邮箱，用于 SEC 请求标识。串行下载并留出请求间隔，遇到访问限制停止并核实，勿并发重复拉取。每次更新使用新的 RAW 路径，旧路径仅用于失败续跑。缓存会复用已完成文件。

```sh
K=selfhost/knowledge
python3 -m venv /srv/knowledge/venv
. /srv/knowledge/venv/bin/activate
python3 -m pip install -r "$K/requirements.txt"
RAW=/srv/knowledge/raw/edition
OUT=/srv/knowledge/candidates/edition
python3 -B "$K/build.py" fetch "$RAW" --only M02 T01
python3 -B "$K/build.py" build "$RAW" --out "$OUT" --only M02 T01
```

省略 --only 会处理全部 17 个离线来源，包括 4 个个人包，单一失败不会跳过后续来源。普通 fetch 拒绝 M05 和 M11，请使用上面的独立流程。缓存和隔离目录不进入发布制品。SEC 截止财年默认为 2026，新披露后显式指定 --through-fy。启用新版本前按以下步骤操作。

1. 核对来源、版本、哈希、许可、第三方权利、署名、特殊访问限制。检查下载错误、manifest.excluded、章节、视图引用、表行数、单位和差异。任何缺失都可能在目标版本删除旧项目。不得批准未经核实的删减。
2. 新输入默认 pending-verification。独立审核人员确认**该份具体内容**后，将构建输出 proposed reviewed digest 对应的完整 SHA-256 加入受保护的审批 JSON，结构参照 approved.json。保留可回滚旧摘要。该值是将状态改为 reviewed 后、键排序的紧凑 UTF-8 JSON 加一个换行的摘要。只信任与包分开维护的审批记录，不能从收到的包读取批准清单。
3. 用同一缓存、代码和参数重新 build，加 `--approvals /srv/audit/approved.json` 并指定空发布目录。verify、install 同样传该参数。不同获取时间会改变摘要。M05、M11 不适用本审批流程，添加摘要也不能随包安装。按目录精确选择通过审核的版本归档，随附摘要，勿打包原始素材、账号、环境文件或测试数据。
4. 到隔离实例执行全量安装、成员验收、备份及恢复。验收脚本绑定首版数值，更换版本时用上游真实值独立更新断言。正式部署由管理员触发，无定时联网。建议按周检查法规，按季度及新申报检查 SEC，每月检查持续更新的手册和 WDI，固定档案只在许可或版本变化时复核。

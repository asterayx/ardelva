# Ardelva Knowledge 部署与维护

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

单组织专用实例不设 DEFAULT_ORG、DEFAULT_ORG_OWNER。若已有客户组织，请使用独立实例或已有多组织部署，不清空现有配置。多组织下另建独立组织，不能通过同名接管客户组织。单组织普通向导与本入口互斥。创建者白名单只填获准初始化的账号。若白名单有多人，首位执行此操作的获准账号成为所有者。

完整表格能力需要按已有说明关闭 Docker 工具沙盒，使用 Miniflare 和本地持久卷。源码环境先构建，线上部署按既有服务管理流程处理。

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

网页管理中心沿用成员邀请、角色、移除、服务配置与用量页面。仅使用组织 API 为初始策略。按需要配置组织的 LLM、Embedding、Rerank 等，并使用现有连接检查。未配置组织模型时仍可本地阅读、搜索和统计。需要个人 Agent 使用组织托管模型时，只有在部署管理员明确选择后才配置 ORG_SERVICE_MODE=managed 并选择该组织的模型。此项作用于部署，评估其他组织影响。勿为图方便关闭出站检查。

## 离线安装

只从授权渠道接收可信制品。先对照[验收记录](ardelva-knowledge-acceptance.md)的归档摘要，在空目录解包。当前制品直接包含 13 个版本目录。安装器需要与运行实例相同的 state 卷和写权限，容器环境按同一映射路径、同一服务用户执行。不要把测试卷指到客户环境。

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

省略 --only 会逐项处理全部来源，单一失败不会跳过后续来源。M11 部分 URL 不可用，预期 fetch 非零，核对 errors.json 和退出报告。缓存和隔离目录不进入发布制品。SEC 截止财年默认为 2026，新披露后显式指定 --through-fy。启用新版本前按以下步骤操作。

1. 核对来源、版本、哈希、许可、第三方权利、署名、特殊访问限制。检查下载错误、manifest.excluded、章节、视图引用、表行数、单位和差异。任何缺失都可能在目标版本删除旧项目。不得批准未经核实的删减。
2. 新输入默认 pending-verification。独立审核人员确认**该份具体内容**后，将构建输出 proposed reviewed digest 对应的完整 SHA-256 加入受保护的审批 JSON，结构参照 approved.json。保留可回滚旧摘要。该值是将状态改为 reviewed 后、键排序的紧凑 UTF-8 JSON 加一个换行的摘要。只信任与包分开维护的审批记录，不能从收到的包读取批准清单。
3. 用同一缓存、代码和参数重新 build，加 `--approvals /srv/audit/approved.json` 并指定空发布目录。verify、install 同样传该参数。不同获取时间会改变摘要。M05、M11 即使有摘要仍须解除代码隔离并复审。按目录精确选择通过审核的版本归档，随附摘要，勿打包原始素材、账号、环境文件或测试数据。
4. 到隔离实例执行全量安装、成员验收、备份及恢复。验收脚本绑定首版数值，更换版本时用上游真实值独立更新断言。正式部署由管理员触发，无定时联网。建议按周检查法规，按季度及新申报检查 SEC，每月检查持续更新的手册和 WDI，固定档案只在许可或版本变化时复核。

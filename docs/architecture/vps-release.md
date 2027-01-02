# 从 demo 构建、验收和升级 VPS

适用于 Node 24、SQLite、Linux Docker Engine 和 Compose v2。运行时设计见[双运行时设计](node-docker-runtime.md)，交付给管理员的操作手册见[安装、服务配置和备份](../../server/runtime/node/README.md)。

## 版本来源和交付物

1. 共用业务、Cloudflare 和 Node 代码都在 `demo`。合入后演示站按自己的工作流验证和发布。历史 `vps` 分支仅保留为迁移前基线。无需向 `master` 推送。
2. 内部验收直接构建已经通过检查的完整提交。正式发布才从同一提交创建全新的 `vps-vX.Y.Z` 标签。标签指向的提交决定内容，工作流不会自动判断它是否属于 `demo`。
3. [VPS 工作流](../../.github/workflows/vps-release.yml)对相关 PR 分别测试两个架构。只有新建版本标签才上传 Actions Artifacts。不会自动发布 GitHub Release、推送镜像仓库或更新客户机器。

主包中的 `image.tar` 同时包含 `ardelva-vps` 和 `ardelva-tools`。应用容器负责网页、业务、SQLite 和向量检索。工具容器无网络，按会话隔离 Python 工作区。动态沙箱另有匹配版本的扩展包，默认无需安装。部署密钥、知识包、客户数据、DNS 和 Tunnel 配置均不进镜像。无需向安装者开放源码仓库，但镜像中的程序可被提取。

## 生成内部安装包

在干净的独立构建目录、与目标机器同架构的 Linux 上操作。从仓库根目录开始，先把 `REVIEWED_SHA` 设为完成评审和 CI 的 demo 合并提交。切勿在含未提交工作的目录切换版本。

```bash
set -euo pipefail
git fetch --no-tags origin refs/heads/demo:refs/remotes/origin/demo
git merge-base --is-ancestor "${REVIEWED_SHA:?}" origin/demo
git switch --detach "$REVIEWED_SHA"
cd server
export BUILD_HASH=$(git rev-parse HEAD)
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) exit 1 ;;
esac
export ARDELVA_IMAGE="ardelva-vps:${BUILD_HASH:0:12}-$arch"
export ARDELVA_TEST_RUNTIME=node
npm ci
npm run precheck
npm run vps:build
npm run vps:test
npm run test:e2e
npm run test:im
docker build -f runtime/node/Dockerfile -t "$ARDELVA_IMAGE" .
bash runtime/node/sandbox/build.sh
VERIFY_SANDBOX_LIMITS=1 node runtime/node/test/container.mjs
bash runtime/node/package.sh
bash runtime/node/test/install.sh "dist/release/ardelva-${ARDELVA_IMAGE#*:}.tar.gz"
```

需要动态沙箱时，另运行 `TEST_SANDBOX=1 node runtime/node/test/container.mjs` 和 `bash runtime/node/sandbox/package.sh`。在 `server/dist/release/` 保留安装包和对应的 `.sha256`。记录完整 SHA、架构、镜像 ID 和包摘要。目标机校验摘要时应从可信渠道取得校验文件。不要把多版本包混在一次安装命令里。

## 隔离验收

- 使用独立项目名、空卷、仅监听回环的独立端口和私有配置副本。检查最终 Compose 挂载。自定义 `driver_opts.device`、外部卷或固定卷名可能让不同项目共用生产数据。不要直接复制生产覆盖文件启动第二个写入者。
- 用已验证的停机备份在隔离项目中运行旧包的 `bash install.sh --restore /绝对路径/backup.tar.gz`，或在独立的一致性快照上测试。禁止热拷贝写入中的 SQLite 文件。测试副本要隔离真实邮件、推送、定时任务及外部写操作。测试只接入所需的推理和身份服务，不接生产 Tunnel。
- 记录版本、账号和组织数、已安装知识包版本、文档数、向量数、默认服务和配置摘要。先在副本执行 `bash backup.sh /绝对路径/before.tar.gz`，再覆盖发布文件并执行 `bash install.sh`。验证自定义端口、挂载和 Compose 项目名没有变化。
- 检查 `/api/health`、`/version.json`、令牌、SSO、成员只读权限、附件、Python、索引、检索和重排。用[社区题集](../../server/test/mrag-eval/community-11.json)检查 11 个知识包的 22 道正例及负例，分别记录引用、事实和部分检索。身份提供方跳转只能证明登录入口可达，完整验收还应使用登记的回调地址登录并核对原账号。
- 独立性能测试运行 `node runtime/node/bench/vector.mjs 3` 和 `node runtime/node/bench/http.mjs`。后者使用临时账号和模拟推理。真实知识库另做联测。检查队列过载、撤权、索引写入后的恢复，以及 80% 和超限日志。
- 再用旧镜像和升级前的备份在另一个空卷恢复，核对账号、配置、内容和访问能力。任何关键验收失败先停止上线并保留诊断记录。

## 现网操作和回滚

1. 确认知识包任务已结束，保留旧包、旧镜像和原安装目录的配置。备份目标盘预留至少两倍业务卷空间，核对可用 inode。另备份 `.env`、覆盖文件、外部挂载配置及必要的知识包缓存。备份含密钥，限制权限，加密异机留存。
2. 在原目录执行 `bash backup.sh /绝对路径/backup.tar.gz`。脚本会短暂停服并恢复服务。正式切换需控制备份后的新增写入，避免回滚丢失增量。校验备份和新包后，将主包解压至原安装目录的上一级。若原目录名不是 `ardelva`，先解压到暂存区，再仅覆盖发布文件。
3. 保留 `private/ardelva.env`、`.env`、项目名、端口和卷。可选动态沙箱先按手册停用。运行 `bash install.sh`，核对 `docker compose ps`、内外网版本、登录和检索。不要运行 `docker compose down -v`。
4. 如有异常，停止新写入，保留故障卷。用匹配的旧镜像、原配置与升级前备份恢复到独立空卷，验证后切回原入口。不要让旧版直接写入新版本修改过的数据卷。

## 正式发版

仅获正式发布授权后，选择未用过的版本号。例如将 `VERSION` 设为 `1.2.3`，从验证过的提交创建并推送单个标签。

```bash
git tag -a "vps-v${VERSION:?}" "${REVIEWED_SHA:?}" -m "Ardelva VPS $VERSION"
git push origin "refs/tags/vps-v$VERSION"
```

在对应工作流下载 `ardelva-vps-v1.2.3-amd64` 或 `ardelva-vps-v1.2.3-arm64` 的 Artifact。解开外层归档，按安装手册验证内部包和摘要。标签构建会重新安装依赖，交付前应再次核对实际产物。

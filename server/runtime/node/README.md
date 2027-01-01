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

## 备份、升级与恢复

- 在安装目录运行 bash backup.sh /绝对路径/backup.tar.gz。脚本短暂停服，复制单机卷后恢复服务，再压缩。归档含明文密钥和数据，务必加密异地保管。禁止向他人发送。
- 升级时先备份，保留旧版安装包。将新版解压到原安装目录的上一级，覆盖发布文件，保留 .env、private 和原 Compose 项目名，再在 ardelva 目录运行 bash install.sh。不要用 docker compose down -v 清理实例。
- 恢复时只使用可信备份。先停止旧服务，解压匹配版本到新目录，执行 export COMPOSE_PROJECT_NAME=ardelva-restored，再运行 bash install.sh --restore /绝对路径/backup.tar.gz。使用和原安装相同的端口。后续操作保持这个项目名。确认登录、笔记和附件正常再切换入口。回滚时用升级前的镜像与同一时间的备份恢复到空卷，勿让旧版直接打开升级后的库。
- 每个实例只允许一个 Node 进程及本地磁盘。禁止多副本、网络文件系统、向应用挂载 Docker socket 或直接使用旧版 workerd 卷。之前的 workerd 安装请继续使用其原有工具。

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

只有创建 vps-v主版本.次版本.修订号 形式的数字版本标签才会启动 vps-release.yml。两种架构分别验证原生 API、镜像、离线安装、重装和恢复，产物在 Actions 中下载。交付前确认整个工作流通过。常规 CI 和 CF 部署保持原有入口。

### 本机模型列表

仅在自托管网关无需用户 API Key 时启用。将以下配置写入 private/ardelva.env。地址须能从应用容器访问。模型 ID 应与网关 GET /v1/models 返回的值一致，aliases 用于将已有配置中的别名归到同一个模型。

```dotenv
DEFAULT_LLM_BASE_URL=http://inference:8000/v1
ALLOW_PRIVATE_HOSTS=inference
DEFAULT_LLM_MODEL=chat-a
LOCAL_CHAT_MODELS=[{"id":"chat-a","name":"Chat A","aliases":["legacy-a"]},{"id":"chat-b","name":"Chat B"}]
```

重建应用容器后，部署管理员通过 DEFAULT_LLM_MODEL 指定唯一的服务器默认模型。修改部署配置后重建应用容器，新旧账号使用相同的服务器默认项。已选择个人 API 的账号保留原选择。本机模型在服务商列表中只有一个选项。点击详情可查看 LOCAL_CHAT_MODELS 中各模型的加载状态，网页不能加载权重、切换服务器默认模型或编辑本机服务。网关不可用时显示状态未知。

每个账号可在「设置 → 模型服务商」添加独立的个人外部 API 并选择使用，也可以随时选回「服务器默认」。选用外部 API 会将对话和相关上下文发给相应服务商。语音识别、向量化、重排分别选择，默认使用本机服务。组织限制个人配置时沿用组织策略。部署网关所在的主机和端口为服务器保留，个人 API 需使用其他地址。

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

## 可选的本机沙箱

基础安装默认关闭沙箱。需要 Python 绘图与数据处理、OCR、附件转换、会议音频切分或笔记 PDF 导出时，再取得**相同版本和架构**的沙箱包及校验文件。先完成上面的主程序安装，在压缩包所在目录执行以下命令。

```bash
sha256sum -c ardelva-sandbox-vps-v1.2.3-amd64.tar.gz.sha256
tar -xzf ardelva-sandbox-vps-v1.2.3-amd64.tar.gz
cd ardelva
bash enable-sandbox.sh
docker compose ps
```

启用会重建应用容器，请避开正在处理的请求。脚本使用 compose.override.yaml，有自定义覆盖文件时需先备份并整合配置。使用启用了 cgroups 和 CPU、内存、进程数限制的 Linux Docker 主机。安装脚本拒绝 cgroup 驱动为 none 的配置。请实际核实宿主机控制器的可用性，预留应用和系统所需的额外内存。建议使用 overlay2，VFS 每次启动任务都会复制大镜像。

只有 broker 可访问 Docker API，应用只挂载本地通信套接字。broker 对对应的 Docker 守护进程拥有完整控制权，建议使用专用主机或专用守护进程。默认使用 /var/run/docker.sock。若使用专用套接字，请在 .env 中配置 SANDBOX_DOCKER_SOCKET 的绝对路径，确保对应的 Docker 已加载 sandbox-images.tar，并且 broker 有访问权限。任务容器禁用外网，使用非 root 用户、只读根文件系统和临时目录。容器与主机共享内核，不提供虚拟机级隔离。

每个 broker 最多保留 4 个工作区，空闲约 10 分钟回收，满额时新请求会返回繁忙。每个任务容器申请 1 CPU、1536 MiB 内存上限和 160 个进程上限。取消正在运行的任务或超时会销毁对应工作区。临时文件不在备份中，请将要保留的结果保存到应用中。

停用时在安装目录执行以下命令，只移动由扩展生成的覆盖文件。已启用扩展的实例升级前先停用，升级或恢复后重新启用对应版本。

```bash
docker compose down
mv compose.override.yaml compose.override.yaml.disabled
docker compose up -d --pull never --wait
```

## 开发与发布

在源仓库 server 目录使用 Node 24，运行 npm ci、npm run vps:build 和 npm run vps:test。用 ENV_FILE 和 DATA_DIR 指向配置和独立数据目录，再运行 npm run vps:start。设置 ARDELVA_TEST_RUNTIME=node 后运行 npm run test:e2e 和 npm run test:im 可验证原生服务。不要用测试配置提供真实服务。

只有创建 vps-v主版本.次版本.修订号 形式的数字版本标签才会启动 vps-release.yml。两种架构分别验证原生 API、镜像、离线安装、重装和恢复，产物在 Actions 中下载。交付前确认整个工作流通过。常规 CI 和 CF 部署保持原有入口。

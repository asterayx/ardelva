# Ardelva 开发约定

## 云端版和私有化部署保持一致

产品目标：客户先在云端版（Cloudflare Workers）试用，之后可以把整套（网页、Agent、记忆、对话、文件、代码沙盒）私有化部署到自己的服务器上，**所有数据不出客户的域**，迁移时不改代码。私有化部署说明见 `server/selfhost/README.md`，两套部署架构见 `docs/architecture/README.md`（架构变化时同步更新文档和图）。

实现任何功能时都要照顾这一点：

- 只用 wrangler 能在本机运行的 Cloudflare 服务（Durable Object、R2、Containers、KV、D1、Queues 等），不用只能在云端运行的服务（Workers AI、Browser Rendering、Vectorize 等）；需要时做成可配置的外部 HTTP 服务。
- 配置一律通过环境变量（`env.X`）读取，新变量补充到 `server/selfhost/ardelva.env.example`。
- 不依赖 `request.cf`、Cloudflare 专有请求头或自定义域名；需要对外地址时用 `PUBLIC_URL`（`server/src/index.ts` 的 `publicURL`）。
- 不把用户数据发到我们自己的服务（遥测、推送转发等）而没有可关闭的开关；第三方服务（模型、搜索等）都由用户在配置里自己选择。

为了节省时间，私有化部署的端到端测试不随每次推送运行（`.github/workflows/selfhost.yml`，手动触发）。只有改动了运行环境相关的代码（绑定、存储、沙盒、启动方式、登录回调等）时才需要跑：`npm run build && npm run selfhost:prepare && npm run test:selfhost`（在 `server/` 下，需要 Docker）。

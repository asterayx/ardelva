# 个人和团队共用一个入口

本分支计划将个人和团队的默认入口设为 `https://app.ardelva.com`，并保留 `https://agent.ardelva.ai`。发布前先完成[域名和回调配置](domains.md)。这里描述的是待发布版本，不能据此推断生产环境已升级。

## 两种部署

| 能力 | Cloudflare | 私有服务器 |
| --- | --- | --- |
| Web、iPhone、iPad、Mac Catalyst | 新旧入口共用账号，按域名独立登录 | 统一填写企业自己的 HTTPS 地址 |
| 应用和数据 | Worker、UserAgent、Directory、Org 及其 SQLite | 同一 Worker 构建，在本机 workerd 运行。对象和 SQLite 持久化到数据目录 |
| 附件 | 原有 FILES 绑定及 ardelva-files 存储桶 | 同一文件接口写到本机磁盘，随 state 备份 |
| 个人服务 | 新账号预置 tg.ardelva.ai，保留个人自配 API 和默认搜索 | 可选用同样的默认端点、内部网关或留给个人填写 |
| 团队服务 | 每个组织单独管理 | 新安装使用相同的分离模式，原有受管企业可继续统一配置 |
| 代码执行与 PDF | Cloudflare Containers | 本机 Docker，可按需关闭，关闭会影响依赖容器的工具 |

私有化部署仍需访问配置的 API。模型、向量检索所用的嵌入服务、重排、语音识别等可通过服务地址和密钥配置。启用免费搜索、第三方模型、推送或外部日历时，相关请求会离开本机。部署前应由组织确认允许使用的服务。不会在本机自动安装模型。

## 从个人进入团队

1. 在 Web 的「设置 → 组织与邀请」或 Apple 客户端的「设置 → 组织与邀请」打开账号的组织管理页。Apple 端通过短时登录交接打开服务器设置，Mac 使用默认浏览器。受邀者也能直接在团队空间接受已有的邮箱邀请。
2. 组织创建者进入「模型和服务」，保存 API 地址和密钥。编辑已保存的服务商时可以读取模型列表。该操作只访问模型目录，不能证明推理、转写或计费正常。部分网关需要手填模型 ID。
3. 在团队空间选择组织，创建一个默认私密的空间，给部门或成员授予角色。组织管理员不会因此获得所有私密空间的阅读权限。复制个人笔记或表格前先确认内容确实应该共享。
4. 用「协作记录」按成员、动作和时间查看历史，选择「待处理的修改建议」跟进评审。手机上点筛选框旁的滑杆打开表格工具。操作为异步提交，冲突保留草稿供人工处理。
5. 更换 Apple 客户端的服务器地址前先退出，再登录目标账号。重新登录以服务端配置为准。令牌及新保存的本机密钥按服务地址和账号区分。固定令牌登录的旧安装可以保留会话。

以下是临时账号的浏览器实测截图。它们展示共用页面的布局，Apple 原生壳需要单独在 Xcode 中验证。

[手机空间入口](images/mobile-spaces.png) · [订单卡片](images/mobile-cards.png) · [手机评审](images/mobile-review.png) · [桌面看板](images/board.png) · [桌面评审](images/desktop-review.png)

## 配置边界

| 变量 | 作用 |
| --- | --- |
| `ORG_CREATE=allowlist` | 只有 `ORG_CREATORS` 中的用户 ID 可创建组织。为空则无人可建。已有成员与受邀者仍可加入 |
| `ORG_CREATORS` | 逗号分隔的实际用户 ID，取自登录后的 `/api/me`。在 Cloudflare 用 Secret 保存，不填邮箱、访问令牌或客户端提交的身份 |
| `ORG_CREATE=off` 或 `anyone` | 禁止新建或允许所有登录用户新建。不会删除已有组织 |
| `ORG_SERVICE_MODE=separate` | 个人与组织配置分开保存。组织库按组织策略选择服务，新建和升级时未设置策略的组织默认允许个人 API、个人优先。资料可能发送给成员的服务商，详见[升级说明](../server/selfhost/README.md) |
| `ORG_SERVICE_MODE=managed` | 延续企业受管配置。组织可限制私人对话中的服务。在多个受管组织中执行较严格的限制 |
| `DEFAULT_ORG` 和 `DEFAULT_ORG_OWNER` | 仅适合要求所有登录用户加入同一组织的部署。未显式指定模式且有默认组织时保留 managed 行为。共用云端不要设置默认组织 |
| `TEAM_SPACES=off` | 暂停空间读写，保留空间数据、个人功能和组织管理。恢复为 on 后再查验。此项不撤销独立的分享链接或邀请 |
| `DEFAULT_LLM_BASE_URL`、`DEFAULT_LLM_MODEL` | 设置新个人账号的默认模型。与组织的设置分开 |
| `DEFAULT_SEARCH_MCP=off` | 私有部署有外发限制时可关闭内置搜索。正常云端保留 Exa、Parallel，个人另配搜索服务时优先使用自己的服务 |

分离模式下的团队用量是按组织记录的模型调用和可获取的令牌数。组织用量不等同于供应商账单，不包含个人调用、模型目录查询、语音和向量费用。链接分享仍需满足服务器和所有相关组织的分享策略。

## 生产入口切换

先在独立测试环境验证两个账号和两个组织，不将测试用的固定令牌、本地允许列表或临时数据带到生产。下面是一次切换的检查顺序。

- [ ] 在 Cloudflare 控制台只读核对现有账号、Worker 名称、路由、自定义域名、R2、对象绑定及最新迁移标签。核对现有登录回调、主密钥及其他运行时 Secret 的存在性和备份。不要在新的账号或命名空间上误建同名实例。
- [ ] 记录当前 Worker 版本与可用的存储恢复点，核对对应的数据恢复步骤。先在隔离环境验证恢复。用户对象 v1 和沙盒 v2 必须保留，v3 增加 Directory 与 Org。已有 SQLite 对象不能靠降级源码来逆转迁移。
- [ ] 从目标提交运行 server 和 selfhost 工作流，核对 Apple 编译与模拟器结果。Cloudflare 构建预检只检查本地文件。实环境登录、网络、额度、推送和真实 API 需另验。
- [ ] 与负责人确认发布窗口、首批组织创建者、旧客户端兼容范围及回退负责人。获得明确发布决定后，才从 master 手动运行 server 并勾选 deploy_production。GitHub production 环境可另设审批人。推送开发分支不会更新域名。
- [ ] 先不开放组织创建，核对老账号的会话、笔记、附件、表格、模型、免费搜索和现有分享。再只给指定用户开放创建。使用独立的测试资料核对邀请、权限、使用量归属、移除成员和撤销分享。按错误率、存储、请求与供应商费用决定是否扩大范围。

发现异常时先停止放量。撤下创建者名单可阻止新建组织，关闭空间可暂停空间访问。泄露的链接还需单独撤销。变更 Worker 配置或 Secret 可能发布新版本，按生产变更处理。需要回退程序时先确认目标版本能读当前绑定与数据。对不兼容的版本，先停止写入并留存现场快照，再在隔离环境恢复配套版本和数据、核对升级后的新增内容。恢复旧快照会丢失之后的变动，不能直接覆盖当前数据。

## 验证入口

在 server 目录执行，使用临时测试身份和本地模拟服务。

```bash
npm ci
npm run typecheck
npm test
npm run test:e2e
npm run build
npm run check:cloud
SANDBOX=off npm run selfhost:prepare
npm run test:deployment
SANDBOX=off npm run test:selfhost
TEAM_HOST=selfhost npm run test:company
TEAM_HOST=selfhost SOAK_SECONDS=3600 npm run test:team-soak
```

双版本演练使用另一个已完成无沙盒构建的旧版 server 目录。运行 `PREVIOUS_SERVER=/path/to/old/server npm run test:upgrade`。CI 固定个人版基线为 `93e4320`，创建临时数据、停止旧进程、备份、就地升级、关停并恢复空间，最后用旧程序打开升级前的快照。它不连接线上数据。

生产与私有化环境的部署、备份和故障处置分别见[服务端指南](../server/README.md)和[单机部署指南](../server/selfhost/README.md)。协作权限和内容边界见[团队空间与链接分享](architecture/team-spaces.md)。

暂缓范围见 [#49 团队表格专项性能优化](https://github.com/asterayx/ardelva/issues/49) 和 [#50 外部 S3](https://github.com/asterayx/ardelva/issues/50)。现有稳定性和正确性回归继续保留。

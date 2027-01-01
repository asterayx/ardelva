<p align="center">
  <img src="server/public/icon.png" width="88" alt="Ardelva">
</p>

# Ardelva

**把 AI 助理、Markdown 知识库和日程放在一起。** 你可以从日历里的一场会议开始，录音转写、整理纪要，把行动项写成待办，再从「计划」里跟进。下次打开这篇笔记时，助理可以结合正文和你选中的段落继续工作。

[官网与交互演示](https://ardelva.com/#demo) · [网页版新入口](https://app.ardelva.com) · [原入口](https://agent.ardelva.ai) · [本地运行](#本地运行) · [私有化部署](server/selfhost/README.md) · [组织与权限](#组织与权限) · [团队空间](#团队空间) · [链接分享](#链接分享) · [系统架构](#系统架构) · [开发与测试](#开发与测试)

Ardelva 支持同一部署内的个人账号和团队空间。[双语官网](https://ardelva.com/)已提供产品介绍、交互示例、隐私政策和服务条款；应用入口为 `app.ardelva.com`，保留 `agent.ardelva.ai`。私有化版本在一台服务器上运行，默认使用本地磁盘。团队入口是否开放取决于实际发布和邀请配置，官网上线不代表应用升级已完成。

## 最近进展

以已合并的 `c6d1a7e` 为文档核对基线（2026-12-13），最新一轮覆盖：

- **从个人记录到团队协作**：组织、部门与成员权限，团队笔记和表格，评审、任务交接、授权资料提问；采用保存与刷新更新的异步协作。
- **从表格到业务跟进**：销售订单模板、关联与公式、看板和月历、行列权限、字段审批及提醒。金额变更批准后才更新计算结果。
- **分享与部署**：实时只读、固定和手动更新快照；个人与团队共用应用部署，保留旧入口；企业可自行部署并配置内部模型服务。
- **日常体验**：会议与听写转写、移动端字号与导航、恢复上次位置，以及大笔记库和长对话的加载改进。
- **官网**：独立中英文静态站，新增隐私政策与服务条款；交互演示用两个完整场景展示知识形成与团队行动，采用贴近真实应用的可点击工作区，支持模拟语音、笔记助理、资料查看、任务与日程联动和 Markdown 下载。

[alpha.1 发布准备记录](docs/releases/v1.0.0-alpha.1.md)记录了当轮测试、升级及备份恢复演练，也明确了原生 Apple 构建、真实身份回调和生产切换的待验事项。其测试数量与性能样本只对应记录中的候选版本，不是当前线上承诺。团队表格专项性能优化和外部 S3 仍不在该轮范围内。部署步骤见[统一部署与升级清单](docs/unified-deployment.md)。

### 先用一分钟体验

打开官网的 [Interactive preview](https://ardelva.com/en/#demo) 或[中文交互示例](https://ardelva.com/#demo)，选择两条工作主线：

| 场景 | 从输入到产出 |
| --- | --- |
| **灵感录音 → 产品构想** | 点击「灵感随记」录音输入 → 录音完成自动弹出助手 → 外部搜索 → 内部搜索 → 合成包含「产品概念、市场现状、MVP计划、任务分解」四部分的产品构想 |
| **项目周会 → 计划任务** | 点击「项目周会」新建会议纪要 → 启动录音并手输关键要点 → 录音完成后结合两份输入，按「议题、讨论、结论」模板生成纪要 → 结论包含负责人的 todo → 加入计划并跟踪完成情况 |

两个脚本都在贴近真实 Web 应用的模拟工作区中直接点击完成：暖灰底色、知识库／助理／计划导航、中间笔记、右侧笔记助理；手机助理为底部半屏。没有步骤条或上一页／下一页导航。

会议录音回放时可以自由输入要点，或填入示例要点。生成纪要会保留输入，并在结论中列出执行约束；修改要点后可重新生成。todo 需要点击「加入计划」才进入计划任务，再次添加不会重复创建；在计划里勾选完成会同步回纪要。灵感场景按外部、内部搜索的顺序呈现预设资料，最后把四部分构想写回笔记。两种成果均可下载为 Markdown。

演示使用虚构录音和搜索资料，不调用麦克风、模型或外部搜索，不向真实账号写入。手输要点只在浏览器内处理，不写入 URL；切换语言时通过一次性的同标签页会话存储带回输入，读取后即移除。演示按固定素材展示合成结果，不对任意手输文本调用 AI。实际产品功能、权限和确认要求见下文。

## 从哪里开始

| 你的目标 | 入口 |
| --- | --- |
| 使用已有服务 | 在浏览器打开服务器地址，或在 App 中填写同一地址。按部署配置使用账号或访问令牌登录 |
| 在电脑上试用或开发 | 按[本地运行](#本地运行)启动网页和服务端，无需 Cloudflare 账号或 Docker |
| 给团队部署 | 阅读[安装、升级与备份指南](server/selfhost/README.md)，指定组织所有者，再从网页统一配置模型 |
| 部署到 Cloudflare | 按[服务端部署说明](server/README.md#部署)配置 Workers、存储、登录与密钥 |
| 构建客户端 | 查看 [Apple 平台](#apple-平台)、[Windows](Windows/README.md) 或 [Android](Android/README.md) 的构建说明 |

## 能做什么

| 核心流程 | 留下什么，如何再次使用 |
| --- | --- |
| **语音听写** | 在笔记中口述，兼容的识别服务提供临时文字，定稿写入可编辑正文；识别出错时保留已有内容并重试，具体表现取决于所配服务 |
| **会议纪要** | 从日程开始会议记录，将录音转写整理成纪要，保留讨论背景和决定，把行动项交给待办继续跟进 |
| **知识库积淀** | 将纪要、文档和对话结果留在 Markdown 知识库，通过双链、页面属性和检索关联旧资料；下次提问时以相关笔记为上下文，团队内容按授权范围使用 |


| 场景 | 用法 |
| --- | --- |
| **助理与自动化** | 在多个对话里并行处理任务，运行中可以补充要求。一次性或周期性任务由服务器按用户时区调度。运行统计可查看首字延迟、模型与工具耗时、用量和错误 |
| **笔记与手帐** | 用 Markdown 实时预览、双向链接、标签、页面属性、模板和查询块整理资料。支持导入 Markdown、Word 和 ZIP，查看历史版本、恢复回收站内容、导出 PDF |
| **结构化表格** | 管理客户、库存或读书清单，设置关联列、公式和视图。助理可查询汇总、写入记录，也可按设置先提交建议供你确认 |
| **计划与会议** | 汇总笔记中的待办，聚合 Google 日历、CalDAV 和 ICS。可从日程创建会议笔记，分段转写录音并整理纪要。接入 Gmail 或 IMAP 后可从邮件提取待办 |
| **记忆与检索** | 跨对话保留偏好和事实，检索笔记、对话与附件。支持关键词、向量召回和重排。未配置向量服务时仍可用关键词检索 |
| **文档、翻译与语音** | 处理 Office 文件、PDF 和图片，生成 Word、Excel、PowerPoint 等文件。支持文字和文档翻译、语音输入与朗读。笔记听写可在兼容服务上实时显示临时识别结果，按停顿写入正文 |
| **工具与技能** | 按需启用搜索、网页提取、地图、自定义 HTTP API、远程 MCP 和 Python 沙盒。把常用流程写成知识库中的技能，或从内置技能、ZIP、GitHub 导入 |

**可以先试一篇笔记。** 新建「项目周会」，写入下面两行。在「计划 → 待办」中勾选第一项，再回到原文查看变化。配置好模型后，在笔记中选中这两行，让助理生成一封跟进邮件草稿。

```markdown
- [ ] 确认发布窗口 📅 2026-12-18
- [ ] 把验收结果发给项目组
```

## 本地运行

以下命令适用于 macOS、Linux 或 WSL 的 Bash。准备 Node.js 22.12+ 和 npm，在仓库根目录执行。已有本地配置的开发者可以跳过第二步。

### 1. 安装依赖

```bash
cd server
npm ci
```

### 2. 生成本地账号

在 `server/` 下运行一次。脚本生成随机主密钥和访问令牌，创建仅当前用户可读写的 `.dev.vars`，遇到已有文件会停止。保存终端显示的**访问令牌**，登录时使用。不要把该文件提交到仓库。

```bash
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const token = randomBytes(24).toString('hex')
const settings = [
  'MASTER_KEY=' + randomBytes(32).toString('hex'),
  'AUTH_TOKENS=' + JSON.stringify({ [token]: 'owner' }),
  'DEFAULT_LLM_BASE_URL=',
  'DEFAULT_SEARCH_MCP=off',
]
writeFileSync('.dev.vars', settings.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
console.log('本地访问令牌', token)
JS
```

示例清空了云端预设的模型地址，并关闭预置搜索 MCP。新账号可以直接试用笔记和待办。要使用助理，还需选择模型。

### 3. 启动并验证

```bash
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

打开 [本地网页](http://127.0.0.1:5173)，输入上一步的令牌。[健康检查](http://127.0.0.1:5173/api/health) 应返回 `"ok": true` 和 `"login": "token"`。开发服务器只供本机使用，生产环境请使用[私有化启动器](server/selfhost/README.md)。

### 4. 接入模型

在网页的 **设置 → 模型服务商 → 添加** 中填写服务地址、模型 ID 和服务商要求的 API Key，保存后选中该模型。组织已统一配置模型时，直接选择管理员提供的条目。

| 接口格式 | 典型请求路径 | 适用服务 |
| --- | --- | --- |
| OpenAI 兼容 | `/v1/chat/completions` | OpenAI、DeepSeek、OpenRouter、自建 vLLM、Ollama 等 |
| Anthropic 兼容 | `/v1/messages` | Anthropic 或兼容网关 |

Base URL 通常填到 `/v1`。模型服务必须能从 **Ardelva 服务端** 访问。若服务位于本机或内网，需在运行时配置中用 `ALLOW_PRIVATE_HOSTS` 明确允许对应主机，例如 `ALLOW_PRIVATE_HOSTS=127.0.0.1`，然后重启服务。仅放行实际使用的主机。

<details>
<summary>能登录却无法对话或调用工具时，怎样排查？</summary>

- **模型列表为空**　示例配置没有预设模型。检查是否已添加并选中模型。如果没有「添加」按钮，请让组织管理员核对服务策略和默认模型。
- **连不上本机模型**　服务器部署在另一台机器时，`127.0.0.1` 指向那台服务器。请填写服务器可达的地址，并检查内网主机许可和端口。
- **能聊天但不能调用工具**　确认所选模型和网关支持工具调用，并在「工具」中启用所需能力。MCP 使用远程 Streamable HTTP，不能直接填写本地 stdio 启动命令。
- **对话停在等待状态**　检查是否有待确认的操作，或任务是否在等待某台设备。可在「运行统计」中查看该轮的分段耗时和工具记录。

</details>

## 组织与权限

在 **设置 → 组织与邀请** 中点击组织名称，或从 Web 团队空间右上角进入 **组织概览**。所有者和管理员可查看部门与组、待接受的邀请、已配置的模型和近七天的调用次数，点击数字打开对应的管理页。配置模型后仍需通过实际调用验证连通性。

有创建权限且已启用团队空间时，可选择 **创建示例组织**。系统在新组织内生成「海棠项目」示例资料，包含 6 个部门、6 个空间、12 篇笔记、6 份会议纪要、6 个讨论和 6 张含公式的表格。30 个名册位置中，创建者为所有者，其余 29 个是没有登录凭据的模拟成员。示例成员计入名册上限，不能担任所有者。创建过程不会发邮件、创建外部账号或调用模型。示例组织不会出现在个人笔记的链接分享目标中。选择 **新建组织** 则从空白名册和空间开始，只有创建者本人。

**个人对话、记忆、笔记、表格和文件按账号隔离。** 在分离模式中，团队助理使用当前组织的模型与密钥，个人账号保留原有模型、免费搜索和自行配置的 API。 组织管理界面不提供读取成员私人内容的入口。只有明确放进[团队空间](#团队空间)或通过[链接分享](#链接分享)发布的内容才对相应读者可见。

在 Web、iOS 或 Mac 的 **设置 → 组织与邀请** 中创建或加入组织。云端版本按 `ORG_CREATORS` 中的用户 ID 开放创建，普通用户仍可接受邀请。私有化部署可在 `ardelva.env` 中设置默认组织。下面假设登录账号的实际用户 ID 为 `owner`。

```dotenv
DEFAULT_ORG=示例公司
DEFAULT_ORG_OWNER=owner
ORG_SERVICE_MODE=separate
ORG_CREATE=off
```

- **首次设置**　配置默认组织后，首次登录的用户会自动加入。指定的所有者 ID 应与令牌映射或登录后的 `/api/me` 返回值一致。未指定时，首个加入默认组织的账号会成为所有者。按上例设置后，个人和团队各用各的服务。组织所有者或管理员需要单独配置团队模型。
- **[组织成员上限](docs/releases/v1.0.0-alpha.2.md)**　每个组织最多 200 名活跃成员，包含所有者和管理员。默认组织会为尚未登录的指定所有者保留一个名额。待接受的邀请、已移出和已退出的成员不占名额。重新加入需要管理员在成员列表中恢复，按普通成员身份加入。
- **角色与邀请**　所有者可以调整角色、邀请管理员。管理员可以管理普通成员、分组、服务配置和邀请。允许普通成员邀请时，他们只能管理本人发出的普通成员邀请。
- **加入方式**　邮箱邀请按已验证的登录邮箱匹配，用户登录后在设置中接受，系统不主动发送邀请邮件。没有邮箱的令牌用户可以使用邀请链接。链接可设置有效期和使用次数。
- **受管企业**　已有默认组织且未指定模式的实例保留 `managed` 行为。此模式下，只要一个组织禁止个人服务，个人模型、服务和密钥名就会隐藏，预置搜索回退也会停用。解除限制后可恢复原配置。组织密钥由服务器按需读取，成员看不到明文。即便配置相同，不同账号也各自维护 MCP 会话。
- **用量与审计**　团队助理按实际调用的组织模型归属统计。受管模式中的个人对话在每个用过的组织各计一次。向量和语音调用尚未计入。管理员可查看审计日志并导出 CSV。

## 团队空间

企业单组织模式下，个人库和授权网络文件夹共用文档画布。参见 [知识库 V3 验收说明](docs/library-v3.md)，了解 README.md、单篇授权、表格 JSON、SQLite 和组织 AI 的使用范围。

在 Web 侧栏或 iOS、Mac 的设置中打开 **团队空间**，选择组织并新建空间。新空间默认仅创建者可见。可以勾选全体组织成员可读，也可以在「成员」里给个人、用户组授权，或把空间编号发给组织成员供其申请访问。

| 协作场景 | 使用方式 |
| --- | --- |
| 共同维护笔记、会议纪要 | 新建或复制个人笔记，核对正文和元数据后保存。分开修改的段落会自动合并，重叠改动需要对照最新版确认。可将历史正文载入草稿 |
| 管理资料 | 用文件夹路径归类，上传文件供成员下载。单文件上限 6 MiB，复制笔记不会带上其个人附件 |
| 协作记录 | 在内容详情打开「协作记录」，按成员、动作或时间查看历史。选择评论、建议修改或同意，回复、提及同事、标记已解决。表格中点行归属旁的历史图标，可针对整行或具体字段评审 |
| 组织通讯录 | 搜索部门和成员。组织管理员可维护部门层级和调岗。空间所有者可在「成员」里设置上级空间、选择继承授权、交接未完成任务和表格行 |
| 分工填表 | 从个人表格复制关联数据，或使用销售订单模板。不同单元格分别提交，同一格冲突时保留草稿。支持卡片、批量粘贴和看板拖拽。单表最多 10,000 行且行数据合计不超过 6 MiB。管理员可限制行列访问、开启字段审批和日期提醒 |
| 讨论与任务 | 在内容下回复、提及、解决讨论，在空间通知里查看动态。可从纪要创建任务，指定有编辑权限的负责人、截止日期并跟踪完成状态 |
| 团队 AI | 在团队对话中选择空间内的笔记或纪要，提问时使用组织模型和管理员批准的团队记忆。协作记录可按需总结未解决的建议、版本差异和待办。跨空间搜索结果中可以勾选授权资料提问。组织未配置模型时仍可讨论 |
| 查找资料 | 在空间内或当前组织可访问的空间中查找标题、正文、讨论和可见单元格 |

协作采用异步提交。重新打开、刷新或回到前台时获取更新。笔记和纪要的未提交草稿在浏览器允许时保存在当前标签页的会话中，重新联网后需手动保存。团队表格与个人表格共用公式和计算引擎，复制后各自保存，后续改动不互相同步。详见[权限、冲突与存储说明](docs/architecture/team-spaces.md)。

### 从订单到回款

打开 **团队空间 → 新建内容 → 表格**，勾选「使用销售订单模板」。合同金额填 100 万、已回款填 60 万后，未回款显示 40 万，回款率显示 60%。管理员可以在「行列权限」里要求普通编辑者提交金额变更供审批。只有批准后，计算结果才会更新。

也可以在新建表格时选择「从个人表格复制」，同时勾选订单表和关联的客户表。**复制包含所有行和视图隐藏列**，请先确认目标空间的成员范围。个人笔记关联、超出团队表格容量或缺少依赖表时，整个复制操作会取消。

- 在表头排序，选择已有视图，或按当前页切换看板和月历。仪表盘统计整个筛选结果。
- 选择「分析汇总」会把可见的统计和分组标签交给组织模型，分析结果仅对发起人显示。
- 测试方法、权限限制和本机并发结果见[团队表格验收](docs/team-tables.md)。

## 链接分享

Web 在笔记或对话的「更多」中选「链接分享」。iOS 和 Mac 在笔记菜单或对话右上角打开分享页。选择可见范围和更新方式，核对已同步的正文，再创建和复制链接。所有链接都能在 **设置 → 我的分享** 中管理。

| 方式 | 读者能看到什么 | 适用场景 |
| --- | --- | --- |
| 实时只读 | 打开或刷新时读取最新保存的正文。删除原笔记后，恢复笔记也不会恢复链接 | 组织内笔记的默认选项 |
| 固定快照 | 保留创建时的内容，不能更新 | 对话的默认选项，也适合归档笔记 |
| 可更新快照 | 作者预览并发布新版本后，原地址显示新版 | 公开笔记的默认选项，对话也可用 |

- 组织链接要求作者和读者都是当前成员。公开链接允许持有者免登录查看，转发后仍可使用。组织默认关闭公开分享，开启方式见[私有化配置](server/selfhost/README.md#链接分享)。
- 链接默认只分享经过处理的标题和正文。可逐个勾选授权附件，最多 12 个、共 12 MiB。附件保留发布时的副本，更新快照时需重新选择。正文可能包含敏感信息，发布前请检查。工具记录、思考过程和动态查询结果不随链接发布。
- 创建或管理链接时可设置到期时间和密码。密码请另行传递。可复制链接、显示二维码、查看读取次数、批量撤销或更换地址。更换后旧地址失效。
- 阅读页支持目录、阅读进度、字号调整和授权图片预览。登录用户可把对话快照复制到自己的账号继续聊。
- 删除原文不会删除快照。撤销后无法再次读取，读者已打开的内容和自行保存的副本会保留。组织管理员可在组织的「链接分享」页查看登记信息并撤销链接。

## 系统架构

网页和各端 App 连接同一套服务端。Cloudflare 部署和私有化部署使用同一份构建产物，区别在于运行环境、存储位置和外部服务配置。

```mermaid
flowchart TB
    C["网页 · Apple App · Windows · Android · Mac 录音助手"]
    W["Worker · 网页资源、登录、API 路由"]
    U["UserAgent · 每个账号一个"]
    D["Directory · 全局组织目录"]
    O["Org · 每个组织一个"]
    S["用户 SQLite · 对话、记忆、笔记、任务"]
    F["对象存储 · 附件、录音、生成文件"]
    L["模型、外部工具与可选沙盒"]
    C <-->|HTTPS / WebSocket| W
    W <--> U
    U <-->|成员索引与邀请| D
    U <-->|权限与服务配置| O
    O -->|同步变更| D
    U <--> S
    U <--> F
    U <--> L
```

### 一条消息如何执行

1. [Worker 入口](server/src/index.ts)解析登录凭据，把请求路由到该账号的 [UserAgent](server/src/agent.ts)。用户对象校验设备会话并核对组织策略。
2. [Runner](server/src/runner.ts) 保存消息和运行状态，召回记忆、加载工具并调用模型。回复通过 WebSocket 流式送达。客户端重连时按事件序号补齐持久化事件。
3. 服务器负责模型、检索和服务端工具。遇到需要用户确认或设备执行的操作，任务会等待相应结果。普通服务端任务可在手机锁屏后继续。
4. [Store](server/src/store.ts) 保存运行进度，Durable Object 的 alarm 负责调度与恢复。执行中断的服务端工具会标记为中断，避免自动重试造成重复写入。

### 客户端与离线能力

| 客户端 | 实现与使用边界 |
| --- | --- |
| [网页](server/web/) | React + Vite。未同步笔记和待发送消息按账号暂存在当前标签页，可在刷新后恢复。关闭标签页前请确认已同步 |
| [iPhone、iPad、Mac 主 App](Ardelva/) | SwiftUI + WKWebView + JavaScriptCore，Mac 使用 Catalyst。已同步到本机的笔记、待办和手帐可离线读写，联网后同步。模型对话依赖服务器 |
| [Mac 录音助手](Mac/) | 独立菜单栏程序，分轨采集麦克风和系统声音，录音片段先在本地排队再上传。需要麦克风和系统录音权限 |
| [Windows](Windows/README.md) | Tauri 2 + WebView2，加载所选服务器的网页，提供系统登录、托盘、通知和设备工具 |
| [Android](Android/README.md) | Capacitor + WebView，加载所选服务器的网页，提供系统登录、通知、返回键和设备工具 |

网页录音会将已编码、尚未上传的音频段暂存在本站点的 IndexedDB。再次使用同一浏览器和账号登录时自动补传，上传成功后删除本地副本。退出账号不会删除待补传音频。共享设备请使用独立浏览器配置文件，离开前等上传完成。存储空间不足或浏览器禁止存储时，网页会提示并改用内存队列。清除站点数据、强制关闭页面或系统回收空间可能导致未保存的录音丢失。

Apple 主 App 将编辑器和部分页面打包在应用内。笔记规则、离线接口和同步逻辑复用 TypeScript，详见[跨端代码复用](docs/architecture/app-shared-code.md)。

## 部署与数据边界

| 项目 | Cloudflare | 私有化部署 |
| --- | --- | --- |
| 运行环境 | Workers、Durable Objects | 自有服务器上的 workerd，由私有化启动器管理 |
| 数据 | Durable Object SQLite、R2 | 本地持久化目录 `DATA_DIR/state` |
| 可选沙盒 | Cloudflare Containers | 本机 Docker，可在安装时用 `--no-sandbox` 关闭 |
| 配置 | [wrangler.jsonc](server/wrangler.jsonc) 和 Worker Secrets | [ardelva.env](server/selfhost/ardelva.env.example)，默认位于 `/var/lib/ardelva/` |
| 操作指南 | [部署和登录回调](server/README.md#部署) | [安装、升级、备份和恢复](server/selfhost/README.md) |

**私有化部署后，数据是否会传到外部取决于启用的服务。** 例如，搜索词可能发往预置搜索服务，会议录音会交给配置的转写服务，提供给助理的内容可能进入模型请求。要求数据留在内网时，请检查[部署架构与出站清单](docs/architecture/README.md)，并逐项核实以下设置。

- **登录**　支持固定令牌和 OIDC。OIDC 回调地址为 `<PUBLIC_URL>/auth/callback`。`ALLOWED_EMAIL_DOMAINS` 只限制 OIDC 登录，另行配置的固定令牌仍然有效。
- **密钥**　部署前生成并妥善备份 `MASTER_KEY`。服务器使用它加密保存 API Key，丢失或直接更换可能导致已有密钥无法解密。恢复时同时需要数据目录和对应配置。
- **外部服务**　私有化部署默认不预置模型。新安装时传入 `--personal-defaults` 可选用与云端相同的 `https://tg.ardelva.ai/v1`。用 `DEFAULT_LLM_BASE_URL` 和 `DEFAULT_LLM_MODEL` 设置新账号的模型，用 `DEFAULT_SEARCH_MCP=off` 关闭预置搜索。单独检查语音、向量、重排、地图、邮件、日历、自定义 API 和 MCP 的目标地址。
- **沙盒与设备**　Python、扫描件 OCR 和服务端笔记 PDF 导出依赖沙盒。本地开发默认关闭容器。未启用时，网页版笔记可改用浏览器打印。设备日历、剪贴板等操作需要支持该能力的设备在线并获得权限。

### 性能参考

在 4 核、16 GiB 的 Linux 环境中，关闭沙盒并使用本地模拟模型，保持 200 个 WebSocket 在线。两轮各完成 350 个对话。50 并发的首字 P95 为 **464～530 毫秒**，100 并发为 **718～753 毫秒**，200 并发为 **2.12～2.22 秒**。与合入 master 后的基线相比，200 并发首字 P95 缩短约 24%～27%，仍高于 1.5 秒目标。压测结束时 workerd 的 RSS 从 932 MB 降至 600～604 MB。

这些结果只反映该测试配置。实际容量还取决于模型响应、工具调用、附件大小和沙盒并发。参见[压测方法与完整对照](server/selfhost/README.md#2026-12-12-回归压测)和[压测脚本](server/test/loadtest-org.mjs)。

## 开发与测试

### 代码导航

| 需要修改的功能 | 从这里开始 |
| --- | --- |
| 登录、会话、账号同步 | [入口](server/src/index.ts) · [OIDC](server/src/oidc.ts) · [设备会话](server/src/sessions.ts) · [配置同步](server/src/configsync.ts) |
| 对话、工具与文件 | [模型接口](server/src/llm/) · [工具与 MCP](server/src/tools/) · [附件解析](server/src/attach/) · [文件生成](server/src/export/) · [沙盒](server/sandbox/) |
| 笔记、表格与记忆 | [笔记](server/src/notes/) · [表格](server/src/tables/) · [记忆](server/src/memory/) · [技能](server/src/skills/) |
| 日程、邮件与语音 | [定时任务](server/src/tasks.ts) · [日历](server/src/calendar/) · [邮件](server/src/mail/) · [会议](server/src/meetings/) · [实时语音](server/src/speech-stream.ts) |
| 组织权限与计量 | [组织路由](server/src/org/org.ts) · [成员策略刷新](server/src/org/membership.ts) · [配置合并](server/src/org/overlay.ts) · [用量队列](server/src/org/usage.ts) |
| 客户端与共享逻辑 | [网页界面](server/web/ui/) · [App 内置网页](server/web/embed/) · [共享规则](server/core/) · [Apple 扩展](Extensions/) · [中英文词典](i18n/) |

### 服务端与网页

以下命令均在 `server/` 下执行。完整单测需要 Python 的 `python-docx`、`openpyxl`、`python-pptx` 来校验 Office 文件。在 Linux 上用真实的 JavaScriptCore 验证共享规则还需要 `libjavascriptcoregtk-bin`。环境配置见 [CI 工作流](.github/workflows/server.yml)。

```bash
npm run typecheck
npm test
npm run test:e2e
npm run build
```

浏览器测试使用 Playwright 和临时本地服务，不需要安装 Apple 客户端。布局测试覆盖 Chromium、Firefox 和 WebKit。业务流程默认使用 Chromium，也可通过 `WEB_ENGINE=firefox` 或 `WEB_ENGINE=webkit` 切换。

```bash
npx playwright install --with-deps chromium firefox webkit
npm run test:web
npm run test:session
npm run test:meeting-web
npm run test:concurrency-web
npm run test:workflows-web
npm run test:org-web
npm run test:links-web
npm run test:team-web
npm run test:company
npm run test:crm-load
npm run test:recovery
npm run test:embed
```

性能测试在 `npm run build` 后运行 `npm run test:perf-web`。脚本使用生产资源和固定的 10,000 篇笔记、2,000 条消息。设置 `WEB_NAV_ROUNDS=10` 可在同一标签页往返测试 30 次并采样堆内存。数据与测量边界见[第二轮 Web 验收](docs/web-round2.md)。

改动共享页面或笔记规则后，运行 `npm run embed:build && npm run core:build`，将更新后的 `Ardelva/Resources/WebEmbed/` 和 `Ardelva/Resources/ArdelvaCore.js` 一起提交。CI 会检查这两份产物是否与源代码一致。

### Apple 平台

使用 macOS、Xcode 26 或更新版本和 XcodeGen。在仓库根目录运行以下命令。需要签名时，先将 [Local.xcconfig.example](Local.xcconfig.example) 复制为 `Local.xcconfig` 并填写 Team ID。

```bash
brew install xcodegen
xcodegen generate
open Ardelva.xcodeproj
```

- 主工程配置在 [project.yml](project.yml)。iPhone 和 iPad 最低支持 iOS / iPadOS 17，Mac 主 App 选择 **My Mac (Mac Catalyst)**。
- iOS 分享扩展和翻译扩展与主 App 共用 App Group。修改标识符时，请同步更新 [AppGroup.swift](Ardelva/Shared/AppGroup.swift) 和工程配置，再重新生成工程。
- 独立录音助手选择 `ArdelvaRecorder`，要求 macOS 14.4 或更高版本。首次录音时允许麦克风和系统音频访问。
- 点击录音助手的「纪要」或文档图标，优先在主 App 中查看笔记。主 App 未安装、没有声明支持笔记链接或启动失败时，改用浏览器打开。已结束的会议也可以从「⋯」菜单直接在浏览器中打开笔记。
- 纯逻辑测试在仓库根目录运行 `swift test`。如果 `xcode-select -p` 指向 Command Line Tools，会报 `actool requires Xcode`；不必改系统设置，只在这条命令前指定 Xcode：`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test`（`xcodebuild`、`xcrun simctl` 同理）。参见 [Swift 测试环境](.github/workflows/logic.yml)、[Apple 构建](.github/workflows/apple.yml)和 [TestFlight 发布配置](.github/workflows/testflight.yml)。

## 延伸阅读

[产品说明书](docs/product/product-manual.md) · [路演材料](docs/product/pitch-deck.md) · [服务端与网页说明](server/README.md) · [客户端协议](server/PROTOCOL.md) · [记忆 API](server/MEMORY_API.md) · [记忆与 RAG 统一架构评审](docs/memory-rag/README.md) · [组织设计与实现进度](docs/architecture/organizations.md) · [Google Workspace 接入](docs/google-workspace.md) · [开发约定](CLAUDE.md)

知识库动态表格与图表统一使用 Markdown `view` 声明块，详见 [视图协议](docs/architecture/views.md)。

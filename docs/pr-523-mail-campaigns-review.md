# PR #523 邮件活动审查与修复验收

**结论为修改后再审。** 9 项 P0 涉及误发、凭据、停发或错误归因，建议阻塞合入。另有 15 项 P1 和 7 项 P2。合并冲突与格式问题单列。本文仅记录审查结果，所有问题均以被审提交为准。

## 范围与证据

- [原 PR #523](https://github.com/asterayx/ardelva/pull/523) 从 `feature/mail-campaigns-e2e` 指向 `demo`。审查头提交 [77534f37](https://github.com/asterayx/ardelva/commit/77534f3722da71f214bac4a993751667a08eaa02)，共同基线 `c53d3117`，审查时远端 `demo` 为 `d84244b4`。下文代码链接固定到被审提交。
- 已执行 `git diff origin/demo...origin/feature/mail-campaigns-e2e`，范围为 45 个文件，新增 3,824 行、删除 415 行。依据 [AGENTS.md](../AGENTS.md)、[评审清单](code-review-checklist.md)、[SSOT 设计约束](architecture/README.md#ssot-设计约束) 和 [被审版本的邮件活动说明](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/docs/mail-campaigns.md)。
- 成功标准是仅向用户核对并批准的合法收件人提交已确认内容。配置、权限、来源或停发状态失效时停止。投递结果只能派生追踪视图，不能覆盖客户表原值。草稿回写必须核对单元格身份、版本和编辑代次。
- 本次用 Node.js 24 在内存转译该提交的 TypeScript，使用仓库 SQLite 测试替身、模拟投递和可控时钟。邮件单元测试 26 项通过、0 项失败。标注“模拟复现”的额外用例是审查期间的独立实验，未加入仓库。标注“静态分析”的风险由代码路径推断，需补回归测试。
- 未执行全库 1,748 项测试、浏览器交互回归、原生真机构建、真实供应商联调或线上观察。未真实发信、调用付费服务或修改生产数据。

## 修复顺序

| 建议顺序 | 关注范围 | 对应编号 |
| --- | --- | --- |
| 1 | 发件边界、凭据、邮件头 | P0-01 至 P0-03，P1-09、P1-10 |
| 2 | 渠道状态、回调、配置冻结 | P0-04、P0-08，P1-02、P1-08、P1-11 |
| 3 | 权威来源、校样、熔断、调度 | P0-05 至 P0-07，P1-01、P1-03、P1-04、P1-07、P1-12 |
| 4 | 回复归因、Step 2、草稿保存 | P0-09，P1-05、P1-06、P1-13 至 P1-15 |
| 5 | 统计、隐私、交互与兼容性 | P2-01 至 P2-07 |

建议在修复 PR 中逐项引用编号，记录修复提交、失败反例、通过结果和仍需联调的条件。涉及外部投递时，用模拟服务断言请求次数和目标地址。

## P0 阻塞合入

### P0-01 沙盒信任未经验证的发件地址

[`server/src/mail/campaigns.ts:134`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L134) [`L224-242`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L224-L242) [`L413`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L413) [`L451-460`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L451-L460) [`L599-603`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L599-L603) [`L776-777`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L776-L777) [`L858-868`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L858-L868) · [`server/src/agent.ts:449-451`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L449-L451)

**模拟复现**　将一个外部地址填入另一条尚未验活的 SES 配置。沙盒遍历所有配置的 from，把该地址当作本人地址，已有 Gmail 渠道向它提交的模拟投递成为 accepted。独立 SMTP 也可自填地址，试发还直接跳过沙盒检查。另一次在 live 预览后切至 sandbox，审批仍可入队。若执行时仍是 sandbox，普通外部地址会被再次拦截。

**最小修复**　本人地址必须有独立的所有权证明。预览、审批、认领共用同一策略，覆盖试发。缺少模式依赖时也默认 sandbox。明确是否允许全匹配规则 *。

**复验**　未验证地址、相似域、子域及预览后移出白名单的地址均不能获批或投递。精确授权地址可通过。

### P0-02 SMTP 目标变更后会带上旧密码

[`server/src/mail/campaigns.ts:436-449`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L436-L449) [`L478-516`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L478-L516) [`L520-543`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L520-L543) · [`server/src/mail/delivery.ts:236-264`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L236-L264) · [`server/web/ui/MailSenders.tsx:184-236`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailSenders.tsx#L184-L236)

**静态分析**　编辑已保存渠道，换主机并留空密码。保存逻辑先继承旧密码，再因身份变化生成新 revision。下一次测试连接或试发仍会向新主机认证，可能泄露原凭据。TLS 无法验证新主机是否有权取得旧密码。

**最小修复**　将密码绑定渠道、主机、端口、安全模式和用户名。任一身份字段变化时要求重新输入并验活。只改签名、上限或间隔时保留。

**复验**　用两个模拟 SMTP 端点切换配置，断言新端点永远收不到旧凭据。

### P0-03 客户端线程字段可以改变 MIME 头

[`server/src/mail/campaigns.ts:704-706`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L704-L706) [`L815-816`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L815-L816) [`L918-919`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L918-L919) [`L1239-1240`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1239-L1240) · [`server/src/mail/delivery.ts:150-154`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L150-L154) · [`server/test/campaigns.test.ts:223-241`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L223-L241)

**静态分析**　兼容请求 letters 中的 inReplyTo 未经过单行与 Message-ID 校验，落库后直接拼入 In-Reply-To 和 References。含控制字符的输入可能增加邮件头。依赖 MIME 头确定收件人的服务存在额外收件人风险。现有测试只覆盖主题注入。

**最小修复**　从已授权的历史投递派生线程字段。拒绝客户端任意头值，在渲染入口再次校验单行和 Message-ID 格式。

**复验**　非法引用在入队前失败。正常首封及跟进的最终 MIME 收件人与审批快照完全一致。

### P0-04 验活步骤可跳过，旧回执能解锁新配置

[`server/src/mail/campaigns.ts:203-223`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L203-L223) [`L438-449`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L438-L449) [`L494-503`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L494-L503) [`L520-544`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L520-L544) [`L863-866`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L863-L866) [`L1164-1184`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1164-L1184) [`L1254-1255`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1254-L1255) [`L1550-1553`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1550-L1553)

**模拟复现与静态分析**　Gmail 未调用 test_sender 直接试发即可 live_ready，SMTP 使用相同判定。挂起旧版试发，改变用途产生新 revision，再返回旧版成功结果，新版也变为 live_ready。测试连接和回调同样在异步操作后仅按 sender ID 更新。非凭据编辑还可能用过期配置覆盖新状态。process 对旧队列没有正式验活检查。

**最小修复**　验证结果与保存操作均以发起时 revision 为更新条件，重读并合并当前状态。明确各渠道必需的连接测试、校样和回调。认领前再验活，迁移时暂停不合格历史任务。

**复验**　分别延迟连接、试发、签名回调和配置保存，交错换主机、凭据或用途。旧结果不得推进新状态。未就绪队列外部调用为零。

### P0-05 旧请求格式可以绕过权威来源和版本校验

[`server/src/mail/campaigns.ts:685-697`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L685-L697) [`L704-737`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L704-L737) [`L849-868`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L849-L868) [`L1179-1197`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1179-L1197) · [`server/src/agent.ts:452-467`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L452-L467)

**模拟复现与静态分析**　提供存在的表 ID，仅传 letters 时没有调用 readTableRows，仍能完成模拟正式投递。tableSeq、noteRev 缺失或类型不对会跳过版本检查。客户端非空正文优先于关联笔记。审批和执行只查来源表存在，未核对所选行及邮箱。

**最小修复**　正式表格活动要求稳定行 ID、列映射和版本，关联笔记要求有效版本。缺字段的旧客户端提示重新预览。审批时校验来源版本，执行时复核地址、行状态和权限，变化即暂停并要求重新审批。保留已批内容快照，禁止静默换人换稿。

**复验**　旧格式、缺失或错误版本、删行、改邮箱、笔记变更都应产生可解释的拒绝或暂停。校验失败时不向任何地址投递。

### P0-06 超过 100 人的 Newsletter 可借用无关或已取消的校样

[`server/src/mail/campaigns.ts:821-831`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L821-L831) [`L863-867`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L863-L867) [`L1254-1255`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1254-L1255) · [`server/test/campaigns.test.ts:782-796`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L782-L796)

**模拟复现**　查询只看 proof=1、sender 和 approved 时间。试发普通开发信后预览 101 人 Newsletter，proofRequired 为 false。等旧记录过期，审批一个校样并立即取消，新的 101 人正式审批仍通过。失败、未提交、旧 revision、其他内容也缺少区分。审批只读预览结果，校样在预览与审批之间过期仍可能放行。

**最小修复**　以实际成功时间和成功投递为准，绑定渠道 revision、用途、订阅主题及最终内容版本或摘要。正式审批重新计算 24 小时窗口。

**复验**　测试 100 与 101 人、窗口两侧及预览后过期。取消、失败、未知、无关校样均不能解锁。另见 P1-01，以上模拟测试走服务端兼容入口。

### P0-07 熔断会错过阈值变化，后到的投诉会被掩盖

[`server/src/mail/campaigns.ts:1059-1062`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1059-L1062) [`L1254-1266`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1254-L1266) [`L1430-1472`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1430-L1472)

**模拟复现与静态分析**　第 19 封后发生一次硬退信，提交第 20 封后退信率为 5%，活动仍 active，第 21 封继续提交。熔断仅在负面事件到达时计算。另一例先退订再投诉，blocked 的 COALESCE 留下退订，投诉统计为 0。分母按 claimed 计入失败、未知及部分跳过记录。reset_breaker 只清暂停原因，缺少解除记录与重新统计规则。

**最小修复**　分别保存幂等的投诉、硬退信、退订事实。明确 24 小时事件窗口和有效发送分母，在负面事件、投递成功及下一次认领前判断。记录人工解除时间、原因与统计起点，保留历史抑制记录。

**复验**　覆盖 19→20 封、恰好 3%、超过 3%、投诉乱序或延迟、解除后新投诉。触发即暂停该渠道所有活动，解除后仍需明确恢复。

### P0-08 Smartlead 新活动密钥能为旧活动记入事件

[`server/src/mail/campaigns.ts:339-361`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L339-L361) [`L1514-1549`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1514-L1549) [`L1559-1573`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1559-L1573) · [`server/src/mail/events.ts:3-24`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/events.ts#L3-L24)

**模拟复现**　在模拟数据中将同一 sender 从活动 241 改绑至 345。用新密钥验证旧活动的打开事件返回 204，旧记录计数增加。查找虽使用 campaign_id 和邮箱，验签却同时尝试收据与当前配置两个 revision。原 sender 删除时还有默认渠道回退。同一 webhook-id 重放没有二次累加。

**最小修复**　仅用该投递所属活动与 revision 的密钥，历史密钥的 90 天有效期也只覆盖对应旧收据。移除默认 sender 回退。若支持轮换，显式限定同一远端活动。

**复验**　两个活动共享邮箱和入口时互换密钥均应失败。旧密钥验新事件应失败，过期历史密钥也应失败。相同事件只计一次。

### P0-09 退信可能错误永久拉黑，真人退订回复又可能漏停

[`server/src/mail/campaigns.ts:38`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L38) [`L651-658`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L651-L658) [`L1337-1377`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1337-L1377) [`L1382-1427`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1382-L1427) [`L1459-1469`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1459-L1469) · [`server/src/mail/index.ts:574-585`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/index.ts#L574-L585) · [`server/src/mail/mime.ts:196-218`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/mime.ts#L196-L218) [`L249-258`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/mime.ts#L249-L258)

**模拟复现与静态分析**　模拟 550 5.7.1 策略拒绝被记为永久 bounce。代码依赖标题、发件人和正文关键词，关联不足时按正文邮箱找最近投递。策略拒绝不证明邮箱无效，普通邮件也可能误归因。MIME 未专门解析 message/delivery-status，结构化 DSN 可能漏报。硬退信历史禁止人工恢复。退订匹配忽略否定语义，Newsletter 明确退订回复又只停止该主题，实测同邮箱仍可入选开发信。

**最小修复**　解析结构化 DSN，核对原始投递、邮箱账户、最终收件人及状态类别。低置信度事件待核对。区别主题退订链接和真人全局拒绝，后者写全局停发。

**复验**　对照地址不存在、策略拒绝、临时退信、引用旧信、否定句、OOO、别名及同事回复。无关地址不得永久停发，明确全局退订后各渠道都拒绝。

## P1 重要缺陷与边界问题

### P1-01 正式名单超过 50 行被拒绝

[`server/src/agent.ts:452-460`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L452-L460) · [`server/src/tables/index.ts:2813-2842`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/tables/index.ts#L2813-L2842) · [`server/web/ui/MailCampaigns.tsx:201-203`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L201-L203)

**模拟复现**　Web 正式预览传表版本和行 ID。matchesSource 复用助理选区的 50 行限制，实测同表同版本 50 行通过、51 行失败，正常批量入口到不了大名单校样判断。

**最小修复**　独立校验邮件名单的来源版本和行集合，按 SQLite 参数限制分块查询，保留助理选区原上限。

**复验**　真实 TablesService 跑 50、51、100、101、1000 行及缺行场景，区分内容字节上限和行上限。

### P1-02 新 Smartlead 活动无法完成首次验活

[`server/src/mail/campaigns.ts:203-212`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L203-L212) [`L537-544`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L537-L544) [`L672`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L672) [`L865`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L865) [`L1475-1477`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1475-L1477) [`L1514-1553`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1514-L1553) · [`server/src/agent.ts:451`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L451)

**模拟复现**　启用生产验活要求后，连接测试仅得到 proof_only。正式导入要先有已验签回调，回调又要先有本 revision 已认领的投递，Smartlead 还禁止试发。首次接入没有路径建立第一条收据。

**最小修复**　增加签名挑战或只能面向已验证内部地址的测试流程，不能通过放开正式导入解决。

**复验**　空库新建渠道，验证正常回调后才能审批，缺事件、错误密钥及其他活动回调均不能验活。

### P1-03 笔记 Newsletter 校样与正式正文来源不一致

[`server/web/ui/MailCampaigns.tsx:177-215`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L177-L215) [`L400-410`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L400-L410) [`L431-443`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L431-L443) · [`server/src/mail/campaigns.ts:692-696`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L692-L696) [`L705-706`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L705-L706) [`L728-729`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L728-L729) [`L776-788`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L776-L788)

**模拟复现与静态分析**　按 Web 校样请求省略 rowIds、传空主题正文，即使笔记含 subject 和正文也会被排除，原因为缺少主题或正文。先手填后选笔记时，隐藏字段的旧值可能优先于笔记。

**最小修复**　校样和正式活动共用正文解析。选笔记后清理旧输入，明确主题和正文来源。

**复验**　只选笔记、手填后切笔记、切换笔记再试发，除测试标记与收件人外内容一致。

### P1-04 占位符检查遗漏签名和常见变量

[`server/src/mail/campaigns.ts:36`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L36) [`L778-804`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L778-L804)

**模拟复现**　方括号只识别几个固定英文名称，其他模式有长度限制，且检查早于签名拼接。实测 [customer_name] 和签名 {{name}} 进入最终正文。正常 Markdown 链接 [Name](...) 还可能误报。

**最小修复**　对最终主题、正文、签名使用统一变量规则，识别 Markdown 链接语义。

**复验**　覆盖中英文变量、长变量、签名、正常链接和空内容。

### P1-05 Step 2 未绑定有效父活动

[`server/src/mail/campaigns.ts:546-590`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L546-L590) [`L610-617`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L610-L617) [`L801-816`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L801-L816) [`L1184-1197`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1184-L1197) · [`server/web/ui/MailCampaigns.tsx:651-670`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L651-L670) [`L695-711`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L695-L711) · [`server/web/ui/Tables.tsx:920-924`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Tables.tsx#L920-L924)

**模拟复现与静态分析**　传入不存在的 parentCampaign 时只查该 ID，同表已回复联系人再次入选。追踪表仅按 row_id 勾选，未限制已成功发送的开发信，失败、取消、跳过或其他用途记录可被当作跟进目标。正常父活动下审批后新到的回复会被执行层跳过。

**最小修复**　校验父活动、表、发件身份、地址、用途和成功投递。Web 传具体投递身份，服务端在认领前独立复核回复与停发。

**复验**　无效父活动、同一行换邮箱、跨渠道、未发送记录及审批后新回复都不能触发错误跟进。

### P1-06 Gmail 线程 ID 在收发边界转换错误

[`server/src/mail/campaigns.ts:55-67`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L55-L67) [`L566-590`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L566-L590) [`L1246-1252`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1246-L1252) [`L1385-1403`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1385-L1403) · [`server/src/mail/delivery.ts:427-438`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L427-L438) · [`server/src/mail/gmail.ts:97-102`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/gmail.ts#L97-L102) · [`server/src/mail/index.ts:576`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/index.ts#L576) · [`server/test/campaigns.test.ts:872-879`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L872-L879)

**模拟复现与静态分析**　发送 API 返回 18f02，跟进请求实测传出十进制 102146。纯数字十六进制 12345 被当作十进制保存，入站却换算为 74565。回复先按线程找最近记录，缺邮箱账户作用域，可能盖过精确 Token。测试把十进制出站当作正确结果。

**最小修复**　保留 API 原始 ID 与标准化查询 ID，按来源显式转换。绑定账户和 sender，优先精确投递引用，冲突时待核对。

**复验**　覆盖纯数字、含字母、IMAP 十进制、跨邮箱同线程、Token 别名回复，断言发送请求使用 Gmail 原始 ID。

### P1-07 发件间隔不能覆盖新活动及并发认领

[`server/src/mail/campaigns.ts:1198-1224`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1198-L1224) [`L1256-1266`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1256-L1266)

**模拟复现**　成功后只推迟已有 queued 记录。设置 45 秒后立即审批同 sender 的另一个活动，实测两次正式提交拥有相同 claimed 时间。并发任务也可能在上次完成前认领。

**最小修复**　持久化 sender 的最早可提交时间，在认领事务内原子检查并预留发送时隙。

**复验**　模拟时钟下两活动交错、重叠 tick 和重启均保持间隔，不影响其他 sender。

### P1-08 行为配置可在审批后静默变化

[`server/src/mail/campaigns.ts:478-503`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L478-L503) [`L765`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L765) [`L1227-1245`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1227-L1245) · [`server/src/mail/delivery.ts:138-170`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L138-L170) [`L383`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L383)

**模拟复现与静态分析**　tracking、display、authMode 等未纳入身份判断。预览开启追踪，审批后关掉追踪，实测最终 MIME 没有像素。反向修改也可能让收件人收到未经预览的追踪内容。

**最小修复**　冻结影响邮件的显示与追踪参数，认证方式变化重新验活。保留签名、上限、间隔等允许编辑项的既有约定。

**复验**　对照审批前后最终 MIME、Smartlead 模板数据和认证方式，避免非凭据编辑意外暂停活动。

### P1-09 纯文本开发信缺少可用退订入口

[`server/src/mail/delivery.ts:141-170`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L141-L170) · [`server/web/ui/MailCampaigns.tsx:444-452`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L444-L452) [`L543-548`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L543-L548) · [`server/web/ui/MailSenders.tsx:325-349`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailSenders.tsx#L325-L349)

**静态分析**　纯文本开发信同时去掉退订头、正文退订链接和像素。启用 tracking 时审批页仍可能提示会添加像素。独立 SMTP 若未接入收件箱，依赖回复退订也不可靠。

**最小修复**　纯文本保留明确可用的退出方式。按用途和实际渲染规则展示追踪与退订行为。

**复验**　检查开发信、Newsletter、追踪开关的 MIME 组合及退订后的下一次投递。

### P1-10 SMTP 端口和解析地址防护依赖部署

[`server/src/mail/campaigns.ts:404`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L404) [`L454-460`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L454-L460) · [`server/src/agent.ts:474-476`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L474-L476) · [`server/src/netguard.ts:217-236`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/netguard.ts#L217-L236)

**静态风险，未验证实际内网访问**　端口允许 1–65535 中除 25 外的值，范围超过文档描述的 465 和 587。自托管未配置解析器时只检查主机名。配置后也未将已检查的解析地址绑定到实际连接。DNS 检查属于既有基础设施，此次扩大了 SMTP 配置范围。

**最小修复**　按支持范围限制端口和 TLS 组合，私有部署通过连接层或网络出口限制目标，保留明确的管理员例外。

**复验**　模拟私有地址、多地址解析、解析异常和 TLS 升级失败，断言没有向未授权目标发送认证信息。

### P1-11 LeadSkipped 仍可能参与归因和去重

[`server/src/mail/campaigns.ts:621-630`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L621-L630) [`L1268-1274`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1268-L1274) [`L1514-1520`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1514-L1520) · [`server/src/mail/delivery.ts:406-415`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L406-L415)

**静态分析**　供应商报告重复或名单拦截后，记录变 skipped 但保留 claimed。去重和回调查找仅排除 failed。未实际导入的投递仍可能获得既有远端联系人的事件，影响再次导入及统计。

**最小修复**　区分已成功导入、跳过和结果未知。仅为确定归属的导入应用事件，单独缓冲早于响应的回调。

**复验**　重复、黑名单、已退订三类跳过均不增加发送或互动，乱序成功回调只应用一次。

### P1-12 off 模式仍可能频繁唤醒后台

[`server/src/mail/campaigns.ts:1115-1120`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1115-L1120) [`L1144`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1144) · [`server/src/agent.ts:1344-1348`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L1344-L1348) [`L1363-1368`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L1363-L1368)

**静态分析**　off 能阻止执行，但 nextDue 仍返回逾期的 queued 记录，后台可能每秒唤醒。切回允许模式后积压的任务会恢复竞争。

**最小修复**　禁发时排除待投递任务的闹钟，保留超时与清理任务。明确重新启用时旧任务的恢复策略并在 UI 提示。

**复验**　固定时钟验证无空转、清理正常、切换模式不会未经预期批量外发。

### P1-13 AI 迟到回包会覆盖新稿，撤销可能写错列

[`server/web/ui/TableComposeDrawer.tsx:64-89`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L64-L89) [`L101-117`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L101-L117) [`L169-179`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L169-L179) [`L187-197`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L187-L197) · [`server/web/ui/Tables.tsx:550-556`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Tables.tsx#L550-L556) [`L934-937`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Tables.tsx#L934-L937) · [`server/src/tables/index.ts:1745-1754`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/tables/index.ts#L1745-L1754)

**静态分析**　A 行第一正文列发起局部改写，在返回前修改原文、让另一设备编辑或切换正文列。pending 记录原行列，普通切行仍按原行保存，但回包按旧 beforeFull 重建全文，没有检查行版本或编辑代次。界面只核对行，undoBuf 也只以行 ID 为键，撤销按当前列写回。

**最小修复**　绑定表、行、列、行版本、sourceSeq 和编辑代次，服务端条件更新。冲突保留候选稿并提示。撤销绑定完整单元格和写入后的版本。

**复验**　延迟回包后切行、换列、删除、远端改写、撤销。原单元格的新值和其他单元格必须保持不变。

### P1-14 保存失败后仍切行、显示成功或进入审批

[`server/web/ui/Tables.tsx:450`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Tables.tsx#L450) [`L550-556`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Tables.tsx#L550-L556) · [`server/web/ui/TableComposeDrawer.tsx:125-136`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L125-L136) [`L220-228`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L220-L228) [`L285`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L285) [`L321`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L321) [`L399-415`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L399-L415) · [`server/web/lib/tables.ts:63-68`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/lib/tables.ts#L63-L68) [`L147`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/lib/tables.ts#L147) · [`server/src/tables/index.ts:4460-4465`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/tables/index.ts#L4460-L4465)

**静态分析**　父组件捕获保存异常后只显示 toast，调用者收到成功返回。切行与审批放在 finally 中，即使失败也继续。失焦和显式保存可能重复提交。保存后立即用旧 sourceSeq 获取选区，自己的修改也可能触发版本冲突。

**最小修复**　向上返回失败，确认保存成功后再切行、关闭或进入审批。按单元格合并并串行保存，用提交回执中的新版本继续。

**复验**　失网、409、删除、慢回包及快速连续点击时不丢稿、不误报保存、不产生重复历史。

### P1-15 外部回复进入用户指令，局部改写缺少工具边界

[`server/web/ui/TableComposeDrawer.tsx:157-168`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L157-L168) · [`server/src/tables/index.ts:2880-2887`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/tables/index.ts#L2880-L2887) · [`server/src/runner.ts:837-840`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/runner.ts#L837-L840)

**静态风险**　Step 2 直接把 reply_snippet 拼到用户消息。第三方内容可能影响模型决策。提示词要求不调用 table_update，但 output=cell 本身没有对应的写工具限制。未进行真实模型攻击验证。

**最小修复**　将引用内容标记为不可信的结构化资料。局部改写阶段限制表格写入和其他副作用工具，只返回候选文本。

**复验**　使用带指令语气的合成回复，确认模型工具不能直接改表或外发，最终写入仅经受版本保护的保存路径。

## P2 建议改进

### P2-01 追踪先截断再筛选，汇总可能失真

[`server/src/mail/campaigns.ts:287-305`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L287-L305) [`L992-1002`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L992-L1002) · [`server/web/ui/MailCampaigns.tsx:237-258`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L237-L258)

**静态分析**　表级查询只返回最近 500 条，UI 和助理在此基础上计算总量和筛选。更早的已回复或待跟进投递可能缺失。

**最小修复**　在服务端筛选、聚合并分页，返回 total 和 hasMore，区分独立人数与投递数。

**复验**　构造 501 条以上记录，核对筛选前后总数、分页及助理输出。

### P2-02 历史打开和点击计数迁移不完整

[`server/src/mail/campaigns.ts:190-191`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L190-L191) [`L1318-1334`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1318-L1334)

**静态分析**　历史 opened 或 clicked 已有值，但新增计数初始为 0。再来一次事件后仍只显示 1。

**最小修复**　对已有记录初始化至少一次，或明确标注迁移前次数未知。

**复验**　从旧库升级后检查已有时间戳、首次新增事件和重复事件。

### P2-03 Apollo 审批信息和返回身份还可收紧

[`server/src/mail/prospecting.ts:128-144`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L128-L144) [`L209-226`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L209-L226) [`L274-285`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L274-L285) [`L310-343`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L310-L343) · [`server/src/runner.ts:402-407`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/runner.ts#L402-L407) [`L1011-1017`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/runner.ts#L1011-L1017)

**静态分析**　搜索按白名单构造请求并隐藏邮箱，未显式传两个 reveal 开关。补全明确传 false。姓名或公司名可能遮蔽实际 LinkedIn URL 或域名。批量分支按 ID 请求时返回对象缺少 ID 仍可能被接受。Runner 已冻结审批参数，未发现直接替换参数的路径。

**最小修复**　在接口支持时显式关闭两项隐私开关，审批展示最终匹配键，按 ID 请求时严格核对响应 ID。

**复验**　通过真实 Runner 审批流程核对卡片与出站载荷，覆盖缺 ID、错 ID、超量、隐私参数覆盖及密钥撤销。

### P2-04 改写未产生有效回包时可能一直忙碌

[`server/web/ui/TableComposeDrawer.tsx:101-117`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L101-L117) [`L161-184`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/TableComposeDrawer.tsx#L161-L184) · [`server/web/ui/Chat.tsx:118-124`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/Chat.tsx#L118-L124)

**静态分析**　sendChat 内部处理发送错误，外层 catch 可能无法执行。任务取消或结束但没有有效 noteEditFor 时，抽屉也不会清除 pending 和 busy。

**最小修复**　覆盖发送失败、取消、空结果和运行结束等终态，保留原稿和重试入口。

**复验**　失败后可再次改写，无自动保存或误覆盖。

### P2-05 英文环境仍会显示部分中文状态

[`server/src/i18n.ts:97-107`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/i18n.ts#L97-L107) · [`server/src/agent.ts:1610-1620`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L1610-L1620) · [`server/web/ui/MailSenders.tsx:216`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailSenders.tsx#L216) · [`server/web/ui/MailCampaigns.tsx:511-522`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L511-L522) [`L744-745`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L744-L745)

**静态分析**　blockedReasons、warnings、pausedReason、pause_reason 和 reply_intent 不在现有翻译字段中，TLS 选项也有硬编码中文。补充字典后仍有页面显示中文。

**最小修复**　使用稳定状态码和本地化参数，补齐 Web、服务端及原生端相应提示，避免翻译用户原文。

**复验**　英文账户验证预览、熔断、回复意向及 TLS 选项，中文模式保持原意。

### P2-06 TextAnchor 测试与协议不符

[`server/test/campaigns.test.ts:1195-1198`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L1195-L1198) · [`server/src/protocol.ts:267-271`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/protocol.ts#L267-L271)

**静态分析**　测试将 anchor.selected 写成字符串，协议要求 boolean，真实选区放在 selection。仅转译执行的测试不会发现此类型错误。

**最小修复**　改用真实客户端消息，增加测试代码的类型检查。

**复验**　选中、空光标、整段替换均使用正确协议并验证保存结果。

### P2-07 Apollo 搜索结果结构存在兼容性变更

[`server/src/mail/prospecting.ts:223-226`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L223-L226)

**静态分析**　旧版直接返回数组，新版返回带分页字段和 people 的对象。依赖旧数组的自动化消费者可能解析失败。

**最小修复**　说明契约变化，更新现有消费端并为旧调用提供兼容处理或版本区分。

**复验**　用旧单条件参数和新多条件参数验证结果解析与分页。

## 原有保护与对照结果

| 检查项 | 结论与边界 | 位置 |
| --- | --- | --- |
| Gate 0 | 生产入口缺省或未知模式解析为 sandbox。off 拒绝新审批并阻止队列调用。普通域名匹配包含 @ 边界，未发现常规子域或前缀误匹配。信任来源问题见 P0-01。 | [`server/src/mail/campaigns.ts:41-53`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L41-L53) [`L234-242`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L234-L242) [`L858-859`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L858-L859) [`L1144`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1144) · [`server/src/agent.ts:449-451`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/agent.ts#L449-L451) |
| Step 2 和 OOO | 有效父活动下，审批后、认领前收到带原投递 Token 的同事回复，实测状态变为 skipped。自动回复单列 auto_replied，未标真人回复。没有验证外部提交开始后的撤回。 | [`server/src/mail/campaigns.ts:1184-1197`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1184-L1197) [`L1390-1414`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1390-L1414) · [`server/test/campaigns.test.ts:838-873`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L838-L873) |
| SMTP | 465 隐式 TLS、587 STARTTLS 及 PLAIN/LOGIN 有模拟覆盖。未发现升级失败后继续明文认证的路径。批次关闭、异常关闭和结果未知暂停机制仍在。未确认真实网络下的所有资源释放路径。 | [`server/src/mail/delivery.ts:236-298`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L236-L298) [`L327-344`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L327-L344) · [`server/src/mail/campaigns.ts:1158-1160`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1158-L1160) [`L1276-1315`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1276-L1315) |
| Smartlead | 原始正文签名、时间窗口与事件 ID 去重有效。同一 webhook-id 重放计数保持 1，两个不同打开事件和一个点击事件计数分别为 2 和 1。密钥范围见 P0-08。 | [`server/src/mail/events.ts:3-24`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/events.ts#L3-L24) · [`server/src/mail/campaigns.ts:1559-1590`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L1559-L1590) · [`server/test/campaigns.test.ts:1052-1073`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L1052-L1073) |
| Markdown | 原始 HTML 经过转义，链接仅匹配 HTTP(S)。未发现直接生成 javascript: 链接或执行原始脚本的路径。尚需浏览器与邮箱渲染验证。 | [`server/src/mail/delivery.ts:48-78`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L48-L78) [`L82-135`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/delivery.ts#L82-L135) |
| Apollo | 单人及批量补全显式设置 reveal_personal_emails 和 reveal_phone_number 为 false。Runner 保存并执行审批时绑定的参数，未发现直接替换审批参数路径。 | [`server/src/mail/prospecting.ts:255-265`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L255-L265) [`L274-285`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L274-L285) [`L316-335`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/prospecting.ts#L316-L335) · [`server/src/runner.ts:402-407`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/runner.ts#L402-L407) [`L1011-1017`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/runner.ts#L1011-L1017) |
| SSOT 追踪 | ?view=tracking 与 mail_campaign_recipients 从投递表查询，未发现写回客户表。由追踪发起后续撰写时另见 P1-05、P1-13 至 P1-15。 | [`server/src/mail/campaigns.ts:274-326`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L274-L326) [`L982-1011`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/src/mail/campaigns.ts#L982-L1011) |
| Web | 检查 MailCampaigns、MailSenders、MailSettings、TableComposeDrawer 和 Tables，未发现新增原生 alert、confirm 或 prompt。confirm 是 React 状态 setter。新增样式主要使用已有明暗主题变量。 | [`server/web/ui/MailCampaigns.tsx:94`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L94) [`L233-235`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L233-L235) [`L550`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/MailCampaigns.tsx#L550) · [`server/web/ui/campaigns.css:54-178`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/ui/campaigns.css#L54-L178) · [`server/web/styles/tokens-and-base.css:10-51`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/styles/tokens-and-base.css#L10-L51) [`L73-91`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/web/styles/tokens-and-base.css#L73-L91) |
| 原生和生成物 | 新工具标题的英文词条在 iOS、Mac 与扩展目标一致。newsletter 和 prospecting 的四份中英文技能与 files.gen.ts 文本一致。 | [`Ardelva/Design/ToolPresentation.swift:72-76`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/Ardelva/Design/ToolPresentation.swift#L72-L76) · [`i18n/ios/views.strings:574-578`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/i18n/ios/views.strings#L574-L578) |

## 应补的测试

在被修复的功能分支中，从 server 目录运行 `node --import tsx --test test/campaigns.test.ts`。复验应同时核对数据库状态、版本、实际出站内容和禁止发生的调用。异步用例用可控暂停点和时钟。

| 现有用例 | 缺口与建议 |
| --- | --- |
| [`server/test/campaigns.test.ts:28-45`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L28-L45) | 增加启用真实 requireChannelGate、默认 sandbox、权威表和笔记读取的生产等价 fixture。默认替身未启用这些条件。 |
| [`server/test/campaigns.test.ts:566-616`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L566-L616) | 补齐未验活 sender、试发、预览后模式切换、子域和相似域、off 下后台调度。 |
| [`server/test/campaigns.test.ts:618-650`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L618-L650) | 补齐跳过测试连接、验活请求与改凭据交错、跨 revision 回包、旧队列升级及并发保存。 |
| [`server/test/campaigns.test.ts:652-796`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L652-L796) | 用真实 TablesService 替换部分简化回读。覆盖 50/51 行、100/101 人、旧请求及缺版本、笔记校样、取消校样和审批时过期。单独验证已就绪渠道，避免被其他门禁先行拒绝。 |
| [`server/test/campaigns.test.ts:798-938`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L798-L938) | 覆盖 19→20 封、恰好 3%、延迟投诉、先退订后投诉、重置后再触发、错误父活动、跨活动限速、纯数字线程 ID 和真实结构 DSN。 |
| [`server/test/campaigns.test.ts:872-879`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L872-L879) | 纠正 Gmail 出站十进制断言，分别检查 API 原值和入站标准化查询值。 |
| [`server/test/campaigns.test.ts:940-1074`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L940-L1074) | 启用验活门禁再测试首个 Smartlead 活动。增加多活动密钥隔离、历史密钥过期、重复回调、跳过后的事件、STARTTLS 失败、认证失败和连接释放。 |
| [`server/test/campaigns.test.ts:1076-1173`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L1076-L1173) | 通过 Runner 审批并执行同一快照，检查脱敏、实际出站参数、人员顺序和回包身份。当前手工分别构造审批和执行参数。 |
| [`server/test/campaigns.test.ts:1175-1203`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L1175-L1203) | 现有测试只验证提示词。挂载真实抽屉，覆盖慢网、改列、切行、删行、并发编辑、撤销、保存失败及忙碌状态恢复。 |
| [`server/test/web-campaigns.mjs:5`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/web-campaigns.mjs#L5) [`L49-81`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/web-campaigns.mjs#L49-L81) | 现有 Web 测试显式使用 live 并止于模拟预览。保留旧交互断言，另测默认 sandbox、关联笔记、追踪表、撰写抽屉、英文和暗色模式。 |

## 合并准备与格式

在审查时的 demo 提交 `d84244b4` 上，以 `c53d3117` 为共同基线执行只读三方文件比较（`git merge-file --object-id -p`），原 PR 的以下 5 个文件有冲突。行号均指被审提交的变更位置。

- [`server/selfhost/ardelva.env.example:152-157`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/selfhost/ardelva.env.example#L152-L157)。合并时保留 demo 的 ORG_VERSION_THIN 和本分支的邮件环境变量。
- [`Ardelva/Resources/WebEmbed/assets/TableAgent.js:2`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/Ardelva/Resources/WebEmbed/assets/TableAgent.js#L2) · [`Ardelva/Resources/WebEmbed/assets/device.js:393`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/Ardelva/Resources/WebEmbed/assets/device.js#L393) · [`Ardelva/Resources/WebEmbed/assets/screen.js:2`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/Ardelva/Resources/WebEmbed/assets/screen.js#L2) · [`Ardelva/Resources/WebEmbed/assets/tables.js:1`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/Ardelva/Resources/WebEmbed/assets/tables.js#L1)。先合并 Web 源码，再按项目脚本重建内嵌资源并验证。

**仅格式问题**　原 PR 的 `git diff --check` 报告 [`server/selfhost/ardelva.env.example:157`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/selfhost/ardelva.env.example#L157) · [`server/test/campaigns.test.ts:1204`](https://github.com/asterayx/ardelva/blob/77534f3722da71f214bac4a993751667a08eaa02/server/test/campaigns.test.ts#L1204) 文件末尾多余空行。两处均不影响安全结论。

## 再审条件

建议先消除全部 P0，并修复影响首次验活、批量预览、跟进身份与并发保存的 P1。用失败反例证明修复前后结果，核对冲突解决后的生成物和测试结果。没有真实供应商联调证据的部分应继续标明未验证。**对本次审查版本的结论仍为修改后再审。**

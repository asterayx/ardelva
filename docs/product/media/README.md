# 产品截图与录屏

[路演材料](../pitch-deck.md)和 28 页可视化 PowerPoint 幻灯片里用到的截图与录屏。

- **七个核心场景主录屏（`01-meeting/anim.mp4` 至 `07-private/anim.mp4`）与对应关键截图**：已于 **2026-12-27** 基于 `demo@92073c0` 重新实测录制：
  - 场景 01–06 录制自线上演示站 [`demo.ardelva.com`](https://demo.ardelva.com)，全程接入 `https://tg.ardelva.ai/v1` 四个真实模型（`Mistral 5 Flash`〔网关 ID：`inkling-2-small`〕、`Qwen3-Embedding-8B`、`Qwen3-Reranker-4B`、`Qwen3-ASR-1.7B`）；
  - **场景 07（`07-private/anim.mp4`）录制自 Linux 虚拟机本机真实拉起的内网私有化实例**（`workerd 2026-12-01`，`http://127.0.0.1:18787`），完整呈现终端一键预检/启动/备份、内网四模型配置、关闭外网搜索与受管策略，以及实时审计日志 CSV 导出。
  - 示例数据全部虚构（星澜智造、青岚试点、远舟物流、华东精密制造及 `*.example` 域名）。
- **场景排序与目录兼容说明**：新版幻灯片已将「客户开发与 Newsletter」前置为 **场景 04**、「销售订单与回款」紧随其后作为 **场景 05**，以顺接获客→成单→回款漏斗；为保持已有文档链接与 `put_videos.py` 兼容，仍保留原有目录名 `05-outreach/`（对应场景 04）与 `04-order/`（对应场景 05），录屏内置字幕编号已同步更新。
- **录屏规格**：1920×1200、30 fps H.264（`yuv420p` + `faststart`），每段约 18–31 秒，`anim-poster.png` 为封面帧。录屏底部的字幕条和光标圆点为录制脚本叠加的引导说明，不是产品原生界面。

## 哪些是真的，哪些是模拟边界

- **真实运行（2026-12-27 实测）**：
  - 场景 01–06 的界面、权限、多维表格公式与看板、团队空间协作、企业流式问答与定时任务均运行在 `demo@92073c0` 的 `demo.ardelva.com` 上；
  - 语音转写（`Qwen3-ASR-1.7B`）与服务器端词库热词纠错（`远洲物流 → 远舟物流`、`青兰 → 青岚`）、文本润色与纪要整理（`Mistral 5 Flash`）、个人与企业混合检索（`Qwen3-Embedding-8B` + `Qwen3-Reranker-4B`）、18 步工具链脑力激荡（含外部搜索与 5 篇并行网页读取）、自然语言 AI 公式建议与试算、个性化开发信起草、定时晨报与一句话排会均由 `https://tg.ardelva.ai/v1` 真实模型实时完成；
  - 场景 07 的内网单机部署（`selfhost/prepare.mjs`、`selfhost/check.mjs`、`selfhost/server.mjs`）、`/cdn-cgi/debug` 404 安全校验、受管策略（禁用成员外部模型、关闭公开外链与默认外网搜索）、内网向量索引（4/4 就绪）、内网企业问答、审计 CSV 导出（12 行）与本地 `tar.gz` 快照备份校验（116.5 KB）均在 Linux 虚拟机上真实执行。
- **安全与模拟边界**：
  - **场景 04 客户开发与 Newsletter 严格零真信与 Apollo 模拟边界**：`demo.ardelva.com` 保持默认 `MAIL_OUTBOUND_MODE=sandbox` 沙盒模式、未配置任何真实发件箱与 Apollo API Key；录屏中助理侧的 `apollo_people_search` / `apollo_enrich_people` 合并审批卡片为按真实工具协议模拟演示，潜客全部使用虚构 `*.example` 地址；外发邮件的占位符拦截、同线程续发、追踪归因与 3% 退信/1 起投诉自动熔断由 `server/test/campaigns.test.ts` 与本地模拟验证覆盖，绝不发送任何真实邮件。
  - **语音样本与实时灰字**：自动化单测采用 `ffmpeg flite` 合成语音输入 `POST /api/speech/transcribe` 验证 `Qwen3-ASR-1.7B` 真实识别链路；`01-meeting/anim.mp4` 中点击「开始录音」后的浏览器麦克风音频与 `/api/speech/stream` 实时灰字流采用本地虚拟麦克风 + 流式字幕回放以清晰展示热词纠错，随后的「整理笔记」由线上 `Mistral 5 Flash` 真实生成结构化纪要。
  - **内网模型网关**：虚拟机无本地 GPU，通过本机 `http://127.0.0.1:19400/v1` 代理转发至 `https://tg.ardelva.ai/v1` 模拟企业内网模型网关；其余运行态（`workerd`、本地 SQLite、本地磁盘、策略与审计）100% 运行在虚拟机本地。
  - **历史静态素材**：`00-overview/`（五端设备外框合成图）、`08-knowledge/`（富文本/双链/历史版本/RAG 静态图）、`01-meeting/voice.mp4`、`02-idea/voice.mp4`、`02-idea/brainstorm.mp4`、`05-outreach/full.mp4`、`09-schedule/anim.mp4` 保留自上一轮本机演示录制，用于补充展示设备外框与局部交互细节。

## 目录

| 目录 | 对应场景与内容 |
|---|---|
| `00-overview/` | `hero-mac.png`、`five-devices.png`（五端合成图）及各设备单图；`q3-chat.mp4` 概览录屏 |
| `01-meeting/` | **场景 01 · 周会闭环（点录音 · 灰字 · 整理成纪要）**（2026-12-27 实测重录）：`anim.mp4`（点击「开始录音」→ 实时音量条与灰字字幕热词纠错 → 点击「整理笔记」由 `Mistral 5 Flash` 生成带时间戳与待办的结构化纪要 → 计划勾选回写 `[x]`）；配套 `1-recording-live.png`、`2-note.png`、`3-plan.png`、`voice-3-hotwords.png` |
| `02-idea/` | **场景 02 · 语音灵感与脑力激荡**（2026-12-27 实测重录）：`anim.mp4`（真实 18 步工具链脑力激荡对话 → 自动生成 5,120 字「会议决策卡 · 构想备忘录」→ 个人混合检索）；配套 `brainstorm-1-ask.png`、`brainstorm-2-memo.png` |
| `03-team/` | **场景 03 · 团队协作与企业问答**（2026-12-27 实测重录）：`anim.mp4`（交付工作区协作评审、AI 协作总结 → 跨空间企业知识问答三路融合流式检索）；配套 `1-review.png`、`3-ask.png` |
| `05-outreach/` | **场景 04 · 客户开发与 Newsletter（画像建表 · Apollo 补全 · 潜客跟踪）**（2026-12-27 实测重录）：`anim.mp4`（助理输入 ICP 画像 → 建潜客表与模拟 Apollo Enrich 合并审批 → 潜客表跟踪验证与跟进阶段 → 真实「邮件活动」默认沙盒保护弹窗 → Newsletter 绑定 `.md` 笔记）；配套 `0-icp-apollo-enrich.png`、`1-prospect-draft.png`、`2-approval-preview.png` |
| `04-order/` | **场景 05 · 从报价审批到经营复盘（Quote-to-Cash）**（2026-12-27 实测重录）：`anim.mp4`（承接远舟精密制造等线索跨表关联产品目录算毛利 → 折扣/回款字段审批与成本列隔离 → 5 阶段看板视图 → 仪表盘 668.4 万阶段汇总与 `Mistral 5 Flash` 实时 AI 经营分析）；配套 `1-approval.png`、`2-board.png`、`3-dashboard.png` |
| `06-daily/` | **场景 06 · 定时晨报与一句话排会**（2026-12-27 实测重录）：`anim.mp4`（服务端定时任务列表 → 实测生成的今日晨报对话 → 一句话排会召回个人偏好与人物页）；配套 `1-tasks.png`、`2-brief.png` |
| `07-private/` | **场景 07 · 零难度内网安装与合规审计（VM 实测）**（2026-12-27 虚拟机实测重录）：`anim.mp4`（Linux 终端预检/自检/启动/备份 → 本机 `127.0.0.1:18787` 内网四模型配置与关闭外网搜索 → 受管策略 → 审计日志与 CSV 导出）；配套 `4-install-terminal.png`、`1-org-model-endpoint.png`、`2-policy-org-models-only.png`、`3-audit-log-csv.png` |
| `08-knowledge/` | 知识库核心特性静态图：双链、页面属性、查询块、富 Markdown 与 Mermaid、历史版本、记忆与双层 RAG |
| `09-schedule/` | 一句话排会对话截图（2026-12-27 更新 `1-chat.png`）与日历排期录屏 |

## 导出或转换 PowerPoint 中的录屏

28 页可视化 `.pptx` 已直接内嵌上述 7 段 H.264 `.mp4` 录屏及高清封面帧，在 Microsoft PowerPoint 中放映时点击即可播放。

如需在其他软件（如 Keynote、Google 幻灯片或 WPS）中以自动循环 GIF 形式播放，可在仓库根目录运行 [put_videos.py](put_videos.py)：

```bash
pip install python-pptx
python3 docs/product/media/put_videos.py --gif 源幻灯片.pptx GIF版.pptx
```

若需要把导出的纯封面图版 `.pptx` 重新放回 `.mp4` 录屏：

```bash
python3 docs/product/media/put_videos.py 导出的.pptx 带录屏.pptx
```

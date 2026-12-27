# 产品截图与录屏

[路演材料](../pitch-deck.md)和 28 页可视化 PowerPoint 幻灯片里用到的截图与录屏。

- **七个核心场景主录屏（`01-meeting/anim.mp4` 至 `07-private/anim.mp4`）与对应关键截图**：已于 **2026-12-27** 直接在运行 `demo@92073c0` 的线上演示站 [`demo.ardelva.com`](https://demo.ardelva.com) 重新实测录制，全程接入 `https://tg.ardelva.ai/v1` 四个真实模型（`inkling-2-small`、`Qwen3-Embedding-8B`、`Qwen3-Reranker-4B`、`Qwen3-ASR-1.7B`）。示例数据全部虚构（星澜智造、青岚试点、远舟物流、华东精密制造及 `*.example` 域名）。
- **录屏规格**：1920×1200、30 fps H.264（`yuv420p` + `faststart`），每段约 18–35 秒，`anim-poster.png` 为封面帧。录屏底部的湖青色字幕条和光标圆点为录制脚本叠加的引导说明，不是产品原生界面。

## 哪些是真的，哪些是模拟边界

- **真实运行（2026-12-27 实测）**：
  - 界面、权限、多维表格公式与看板、团队空间协作、企业流式 RAG、定时任务、管理中心与审计日志导出均运行在 `demo@92073c0` 的 `demo.ardelva.com` 上；
  - 语音转写（`Qwen3-ASR-1.7B`）与服务器端词库热词纠错（`远洲物流 → 远舟物流`、`青兰 → 青岚`）、文本润色与纪要整理（`inkling-2-small`）、个人与企业混合检索（`Qwen3-Embedding-8B` + `Qwen3-Reranker-4B`）、18 步工具链脑力激荡（含 `Parallel__web_search` 与 5 篇并行网页读取）、AI 公式建议与试算、个性化开发信起草、定时晨报与一句话排会均由 `https://tg.ardelva.ai/v1` 真实模型实时完成。
- **安全与模拟边界**：
  - **场景 05 客户开发与 Newsletter 严格零真信**：`demo.ardelva.com` 保持 Gate 0 `MAIL_OUTBOUND_MODE=sandbox`、未配置任何真实发件箱，潜客全部使用虚构 `*.example` 地址；邮件活动全链路（含占位符拦截、Step 2 同线程、追踪与 3% 退信/1 起投诉熔断）由 `server/test/campaigns.test.ts` 与本地模拟验证覆盖，绝不发送任何真实邮件。
  - **语音样本**：自动化实测采用 `ffmpeg flite` 合成语音输入 `POST /api/speech/transcribe` 验证 `Qwen3-ASR-1.7B` 真实识别链路。
  - **历史静态素材**：`00-overview/`（五端设备外框合成图）、`08-knowledge/`（富文本/双链/历史版本/RAG 静态图）、`01-meeting/voice.mp4`、`02-idea/voice.mp4`、`02-idea/brainstorm.mp4`、`05-outreach/full.mp4`、`09-schedule/anim.mp4` 保留自上一轮本机演示录制，用于补充展示设备外框与局部交互细节。

## 目录

| 目录 | 内容 |
|---|---|
| `00-overview/` | `hero-mac.png`、`five-devices.png`（五端合成图）及各设备单图；`q3-chat.mp4` 概览录屏 |
| `01-meeting/` | **场景一 周会闭环**（2026-12-27 实测重录）：`anim.mp4`（实测 Qwen3-ASR 转写与词库纠错 → `inkling-2-small` 结构化纪要 → 语音词库 → 计划待办勾选并同步写回纪要 `[x]`）；配套 `2-note.png`、`3-plan.png`、`voice-3-hotwords.png` |
| `02-idea/` | **场景二 语音灵感与脑力激荡**（2026-12-27 实测重录）：`anim.mp4`（真实 18 步工具链脑力激荡对话 → 自动生成 5,120 字「会议决策卡 · 构想备忘录」→ 个人混合检索 RAG）；配套 `brainstorm-1-ask.png`、`brainstorm-2-memo.png` |
| `03-team/` | **场景三 团队协作与企业 RAG**（2026-12-27 实测重录）：`anim.mp4`（交付工作区协作评审、AI 协作总结 → 跨空间企业知识问答三路融合流式 RAG）；配套 `1-review.png`、`3-ask.png` |
| `04-order/` | **场景四 销售与财务订单回款**（2026-12-27 实测重录）：`anim.mp4`（多维表格自动公式计算未回款与回款率 → 看板视图切换 → 销售工作区团队订单表与汇总）；配套 `1-approval.png`、`2-board.png`、`3-dashboard.png` |
| `05-outreach/` | **场景五 客户开发与 Newsletter（零真信）**（2026-12-27 实测重录）：`anim.mp4`（4 位 `*.example` 潜客 AI 个性化开发信 → Gate 0 沙盒安全预览弹窗 → Newsletter 绑定知识库 `.md` 笔记）；配套 `1-prospect-draft.png`、`2-approval-preview.png` |
| `06-daily/` | **场景六 定时晨报与一句话排会**（2026-12-27 实测重录）：`anim.mp4`（服务端定时任务列表 → 实测生成的今日晨报对话 → 一句话排会召回个人偏好与人物页）；配套 `1-tasks.png`、`2-brief.png` |
| `07-private/` | **场景七 私有化部署与政企治理**（2026-12-27 实测重录）：`anim.mp4`（星澜智造管理中心 → 四模型端点配置 → 受管策略 → 审计日志与 CSV 导出）；配套 `1-org-model-endpoint.png`、`2-policy-org-models-only.png`、`3-audit-log-csv.png`、`4-install-terminal.png` |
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

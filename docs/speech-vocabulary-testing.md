# 个人语音词库真实模型验收

[逐条用例和预期](speech-vocabulary-cases.md) · [词库接口](../server/MEMORY_API.md#个人语音词库) · [端到端脚本](../server/test/live-speech-vocabulary.mjs)

## 测试边界

2026-12-14 核对 `https://demo.ardelva.com/api/health`，站点启用了演示 SSO，revision 为 `de1519a9e9e1b2aedb9f0586b12c64d6608c5c51`。本次功能基于该提交开发。验收运行了当前分支的临时 Worker，未向线上账号写入记忆或修改组织设置，未部署分支。

[演示站构建配置](../server/demo/build.mjs)指定 `https://tg.ardelva.ai/v1`。[默认服务配置](../server/src/defaults.ts)与网关 `GET /v1/models` 返回的四个模型一致。默认服务可以按账号或组织调整，本次未读取任何个人账号的覆盖设置。

| 模型 | 实际调用和验证 |
| --- | --- |
| inkling-2-small | 九轮对话提取记忆和纠错，生成词表，整理普通话听写文本 |
| Qwen3-ASR-1.7B | 英文及普通话整段转写，普通话实时 WebSocket 转写 |
| Qwen3-Embedding-8B | 独立连通性测试返回 4096 维向量，相关答案相似度更高 |
| Qwen3-Reranker-4B | 独立连通性测试将图书馆开放时间排在天气信息之前 |

临时 Worker 仅配置生成和语音服务。脚本在回环地址启动代理，限制为模型推理接口，转交真实请求并观察请求中的模型、音频、提示词和模型原稿。代理不转发登录凭据。自动词、排除项、手工词和替换规则都经 Worker 的正常接口维护。客户端只接收服务器的最终转写。辅助英文用例直接运行记忆服务，使用临时 SQLite 和组织词库合并函数，未接入线上组织账号。

## 复现

使用 Node.js 24.5+、npm 和带 flite 的 FFmpeg。联网测试会在演示模型网关产生推理用量，单独运行，避免在普通 CI 中重复调用。脚本只使用仓库的合成数据。默认测试不需要生产令牌或模型密钥。

```bash
cd server
npm ci
export NO_PROXY="localhost,127.0.0.1${NO_PROXY:+,$NO_PROXY}"
npm run test:models
npm run test:memory-voice-live
npm run test:vocabulary-live
```

最后一项使用临时端口和 127.0.0.1:19049。HTTP 与 WSS 需要能访问 tg.ardelva.ai。推理代理遇到 HTTP 502、503、504 时最多重试两次，打印重试状态。不会重放对词库的修改。检查进程退出码和每行 JSON，不要仅凭最后一项输出判断所有脚本都通过。涉及专名和语义的断言可能随模型变化，需要结合原稿分析。

普通话样本 [qinglan.flac](../server/test/fixtures/qinglan.flac) 为 16 kHz、单声道、约 6.16 秒。测试时解码为 PCM16，对整段接口发送 WAV，对实时接口分帧发送同一 PCM。它由 eSpeak NG 1.52.0 离线合成。复现录音可执行下列命令，日常回归直接读仓库样本。

```bash
espeak-ng -v cmn -s 145 -w cn.wav '青岚项目，下周五上午九点，在苏州开会。'
ffmpeg -v error -i cn.wav -ar 16000 -ac 1 -map_metadata -1 -bitexact qinglan.flac
```

本地确定性测试可单独运行。Web 测试需要 Playwright Chromium，也可通过 CHROMIUM_PATH 指定浏览器路径。

```bash
npm run typecheck
npm test
node test/e2e.mjs
npm run test:vocabulary-web
npm run embed:build
node test/screens-e2e.mjs
```

## 普通话实测

原句为“青岚项目，下周五上午九点，在苏州开会。”下表只列有差异的项目名，其余时间、地点和开会事项均保留。整段识别的“原稿”取自网关响应，规则替换的“返回值”取自 Worker。首轮删除规则后的请求出现 HTTP 502，复测完成了全部七次整段转写。

| 状态 | 服务端传给 Qwen 的词，按顺序 | 原稿 | 返回值 |
| --- | --- | --- | --- |
| 空账号 | 无 | 秦岚 | 秦岚 |
| Inkling 生成 | 青岚、Ardelva、苏州 | 青岚 | 青岚 |
| 排除青岚再生成 | Ardelva、苏州 | 秦兰 | 秦兰 |
| 保留排除，补入自定义词 | 青岚、Ardelva、虹桥、苏州 | 青岚 | 青岚 |
| 清空手工词并恢复 | 青岚、Ardelva、苏州 | 青岚 | 青岚 |
| 关闭热词，保留已编辑的确认规则 | 无 | 秦岚 | 青岚 |
| 删除规则，重新打开热词 | 青岚、Ardelva、苏州 | 青岚 | 青岚 |

**整理对照**。同一份“秦岚项目下周五上午九点在苏州开会。”交给 Inkling，无提示时原样保留，有青岚等自定义词时返回“青岚项目下周五上午九点在苏州开会。”。已经正确的“青岚”原稿也保持正确。

### 实时转写与最终结果

相同的音频、相同的“青岚、Ardelva、苏州”提示，实时模式两次返回“秦岚项目，下周五上午九点在苏州开会。”。已核对上游 WebSocket 的 session.update 带有该提示。仅靠提示时，Worker 返回的实时文本仍为“秦岚”。两条后续路径分别得到正确结果。

| 路径 | 实际结果 |
| --- | --- |
| 首次实时转写后，将错稿传入 /speech/tidy | Inkling 返回“青岚项目，下周五上午九点在苏州开会。” |
| 保存秦岚→青岚规则，重新建立实时连接 | Qwen 原稿为秦岚，Worker 直接返回“青岚项目，下周五上午九点在苏州开会。” |

这组对照说明实时模式收到提示后仍可能选错同音字。需要固定写法时应先确认替换规则，并注意同形的人名也可能被替换。测试按帧发送录音，没有测量麦克风端到端时延。

最终一次 `test:vocabulary-live` 退出码为 0，记录为 `PASS { recordings: 7, chats: 6, sessions: 2 }`，未发生网关重试。6 次 Inkling 请求包含两次生成和四次整理。另有 727 项单元及边界测试、本地模拟端到端测试、Web 词库回归、内嵌页面回归通过。原生 iOS 编译和真机录音尚未验证。

## 对话提取和英文实测

九轮合成对话中，Inkling 将杭州更新为苏州，未收录虚构的火星住址、助理猜测或普通打字纠正。生成了青岚项目、Ardelva、苏州。明确提出的青兰→青岚和安德瓦→Ardelva 进入待确认。确认前纠错表为空，确认后“青兰项目使用安德瓦。”变为“青岚项目使用Ardelva。”。

| 英文音频 | Qwen 原稿中的项目名 | 应用规则后 |
| --- | --- | --- |
| 无提示 | Harbor Light | Harbor Light |
| 个人词库 | Harbor Light | HarborLight |
| 组织优先 | Harbor Lite | HarborLite |

所有英文转写都保留了图书馆周五九点开放的信息。个人词库和组织词库两项按确认规则得到了目标拼写。上述样本用于验证功能和观察同音字差异，不能推算真实用户语音的识别率。

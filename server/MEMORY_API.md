# 记忆 API（/api/memory）

云端长期记忆系统的 HTTP 接口，给 iOS 客户端的「设置 > 记忆」页面用。实现见 `src/memory/`。

通用约定：

- 请求和响应都是 JSON（`Content-Type: application/json`），鉴权方式与其它 `/api/*` 接口相同。
- 时间都是 **毫秒时间戳**（number）。
- 字段名与 iOS 端 Codable 类型一致（`MemoryItem`、`PendingOp`、`MemoryLogEntry`、`DocumentSummary`、`KnowledgeChunk`、`SearchHit`）。
- 出错时返回 `{"error": "说明"}`：`400` 参数错误，`404` 路由或对象不存在，`409` 重复，`500` 服务端异常。
- 标记为 **202** 的接口只是把任务放进后台队列，立即返回；完成后服务端会通过实时通道广播 `memory_changed`，客户端收到后重新 `GET /api/memory`。

## 数据类型

### MemoryItem

```json
{
  "id": "1b28def5",          // 8 位小写十六进制
  "content": "用户住在杭州西湖区",
  "category": "个人信息",     // 见下方类别
  "core": false,             // 核心资料：每轮对话都带上，最多 20 条
  "sourceConv": "UUID 或 null", // 从哪个对话提取的
  "created": 1764800000000,
  "updated": 1764800000000
}
```

类别（`category`）只能是：`个人信息`、`偏好`、`工作`、`人际关系`、`计划日程`、`健康`、`习惯`、`其他`。传入其它值会被改成 `其他`。

### MemoryOp（模型提出的修改）

```json
{ "op": "add" | "update" | "delete", "id": "string|null", "content": "string|null",
  "category": "string|null", "core": "boolean|null", "reason": "string|null" }
```

### PendingOp（开启「确认后保存」时等待确认的修改）

```json
{
  "id": "UUID",
  "batch": "UUID",           // 同一次提取/整理产生的修改共用一个 batch
  "ts": 1764800000000,
  "op": MemoryOp,
  "convID": "UUID 或 null",   // 定期整理产生的为 null
  "detail": "修改：用户住在杭州\n→ 用户住在上海"   // 服务端新增：给用户看的说明
}
```

`detail` 的格式：`新增：<内容>`；`修改：<原内容>\n→ <新内容>`；`删除：<原内容>`（有原因时再加 `\n原因：<原因>`）。原记忆已不存在时 `<原内容>` 为 `（已不存在）`。

### MemoryLogEntry（修改记录）

```json
{
  "seq": 12, "id": 12,       // id 与 seq 相同
  "ts": 1764800000000,
  "batch": "UUID",
  "action": "add" | "update" | "delete",
  "memoryID": "1b28def5",
  "before": MemoryItem | null,  // add 时为 null
  "after": MemoryItem | null,   // delete 时为 null
  "note": "从对话「…」中提取",   // 也可能是 手动添加/手动修改/手动删除/确认后保存/定期整理/助理按用户要求…；delete 可能带「：原因」
  "undone": false
}
```

### DocumentSummary（文档知识库里的一份文档）

```json
{ "id": "附件 id", "title": "文件名", "chunks": 5, "created": 1764800000000 }
```

### KnowledgeChunk（知识库片段）

```json
{
  "id": "string",                       // 对话片段为用户消息 id；文档片段为随机 UUID
  "source": "conversation" | "document",
  "sourceID": "对话 id 或 附件 id",
  "convID": "UUID 或 null",
  "title": "对话「标题」 或 文件名",
  "content": "片段原文",
  "context": "模型写的上下文说明（可能为空）",
  "ord": 0,                             // 在文档里的序号
  "created": 1764800000000
}
```

### SearchHit（检索结果）

Swift 端 `SearchHit.Kind` 是带关联值的枚举，这里展开成 `kind` + `memory` / `chunk` 二选一：

```json
{
  "id": "m:<记忆 id>" | "c:<片段 id>",
  "kind": "memory" | "chunk",
  "memory": MemoryItem,          // kind == "memory" 时有
  "chunk": KnowledgeChunk,       // kind == "chunk" 时有
  "text": "参与打分的文字",
  "vector": 0.63,                // 余弦相似度，没有向量时为 -1
  "keyword": 0.4,                // 关键词分数 0~1
  "fused": 0.032,                // RRF 融合分数
  "rerank": 0.87 | null,         // 重排分数（没有重排或重排失败时为 null）
  "score": 0.87                  // rerank ?? fused，界面显示用
}
```

## 接口

### GET /api/memory

记忆页面需要的全部状态。

```json
{
  "memories": [MemoryItem],          // 按更新时间倒序（新加的在最前）
  "pending": [PendingOp],            // 按时间正序
  "documents": [DocumentSummary],    // 按入库时间倒序
  "conversationChunks": 42,          // 对话知识库片段数
  "indexed": "120/123",              // 已有向量 / 总数（记忆 + 片段）；都为空时为 "—"
  "vocabulary": ["张三", "Ardelva"], // 从记忆里提取的语音识别热词（不含用户自定义热词）
  "status": "正在建立索引 32/120" | null,   // 后台任务进度
  "lastError": "提取记忆失败：…" | null,
  "lastConsolidation": 1764800000000 | null  // 服务端新增：上次定期整理时间
}
```

### POST /api/memory

手动新增一条记忆。

请求：`{"content": "用户是素食者", "category": "健康", "core": true}`（`category` 默认 `其他`，`core` 默认 false；核心资料已满 20 条时 `core` 会被忽略）

响应：`200` + `MemoryItem`。内容与已有记忆完全相同时返回已有那条；与某条记忆向量相似度 > 0.95 时返回 `409 {"error": …}`。`content` 为空返回 `400`。

### GET /api/memory/:id

响应：`MemoryItem`，不存在返回 `404`。

### PATCH /api/memory/:id

请求：`{"content"?: string, "category"?: string, "core"?: boolean}`（只改传了的字段；空字符串的 content 忽略）

响应：`200` + 修改后的 `MemoryItem`（没有实际变化时返回原样，不记修改记录）。不存在返回 `404`。

### DELETE /api/memory/:id

响应：`{"ok": true}`；不存在返回 `404`。

### GET /api/memory/logs?limit=300

响应：`[MemoryLogEntry]`，按 `seq` 倒序（最新的在前）。`limit` 默认 300，最多 1000。界面可按 `batch` 分组显示，每组一个「撤销」按钮（组内全部 `undone == true` 时显示为已撤销）。

### POST /api/memory/undo

撤销一批修改（反向执行：新增的删掉，修改/删除的恢复原样）。

请求：`{"batch": "UUID"}` → 响应：`{"ok": true, "undone": 3}`（撤销的条数）。`batch` 为空返回 `400`。

### POST /api/memory/pending/:id/approve

按待确认的修改执行（修改记录的 note 为「确认后保存」，batch 沿用待确认条目的 batch）。响应 `{"ok": true}`；不存在返回 `404`。

### POST /api/memory/pending/:id/reject

丢弃待确认的修改。响应 `{"ok": true}`；不存在返回 `404`。

### POST /api/memory/search

混合检索（向量 + 关键词 + 重排），用于记忆页面的搜索框。

请求：

```json
{ "query": "女儿几岁", "scope": "all", "limit": 20 }
```

- `scope`：`all`（默认，记忆 + 知识库）、`memories`、`knowledge`（对话 + 文档）、`conversations`、`documents`
- `limit`：默认 20，范围 1~100

响应：

```json
{ "hits": [SearchHit], "degraded": "向量服务不可用，已退回关键词检索（…）" | null }
```

`degraded` 不为空时，界面可以显示为提示（例如未配置向量服务、重排服务出错）。

### POST /api/memory/rebuild → 202

清空内存里的向量，按当前向量服务全部重算（更换向量模型或维度后使用；其实服务端检测到向量服务的 `model@dimensions` 变化时会自动重建）。响应 `{"ok": true, "queued": true}`。

### POST /api/memory/consolidate → 202

立即做一次记忆整理（合并重复、修正矛盾、删除过期、调整核心资料）。开启「确认后保存」时结果进入待确认列表。响应 `{"ok": true, "queued": true}`。

### POST /api/memory/vocabulary/refresh → 202

重新从记忆生成语音识别热词。响应 `{"ok": true, "queued": true}`。

### POST /api/memory/documents → 202

客户端上传文件、服务端提取出文字后，立即把它加入文档知识库（切块、上下文增强、向量化）。同一个 `attachmentId` 已经入库时不重复处理。

请求：

```json
{ "attachmentId": "附件 id", "filename": "季度报告.pdf", "textKey": "R2 里提取文字的 key",
  "convId": "可选，所属对话 id", "wait": false }
```

响应：`202 {"ok": true, "queued": true}`。传 `"wait": true` 时等处理完成再返回 `200 {"ok": true, "queued": false, "document": DocumentSummary | null}`（文字少于 50 字不入库，`document` 为 null）。`attachmentId` 或 `textKey` 为空返回 `400`。

说明：每轮对话结束后，服务端也会自动把这一轮用户消息里的非图片附件加入文档知识库，所以普通聊天里的附件不必再调用这个接口。

### DELETE /api/memory/documents/:id

从知识库删除一份文档的所有片段（`:id` 为附件 id）。响应 `{"ok": true}`。

### POST /api/memory/wipe

请求：`{"memories": true, "knowledge": false}`

- `memories: true`：删除所有记忆、修改记录、待确认条目，并清空语音热词
- `knowledge: true`：删除所有对话和文档片段

响应：`{"ok": true}`。

## 相关设置（AppSettings，客户端同步）

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `memoryAuto` | true | 每轮对话后自动提取记忆 |
| `memoryConfirm` | false | 提取/整理的修改先进入待确认列表 |
| `memoryProviderID` | 当前服务商 | 记忆整理用的模型 |
| `memoryDailyConsolidate` | true | 每天（间隔 ≥ 20 小时、记忆 ≥ 10 条）自动整理 |
| `memoryNotifyInChat` | true | 记忆有变化时在对话里插一条提示消息 |
| `memoryContextualDocs` | true | 文档入库时先概括全文，再给每段写上下文说明 |
| `memoryIndexConversations` | true | 每轮对话存进对话知识库 |
| `memoryTopK` | 8 | 每轮最多带几条相关记忆 |
| `knowledgeTopK` | 6 | 每轮最多带几段相关资料 |
| `speechMemoryHints` | true | 语音识别使用记忆热词 |
| `speechCustomWords` | "" | 用户自定义热词，用 `,，、;；` 或换行分隔 |
| `memoryLastConsolidation` | — | 服务端只读：与服务端自己记录的时间取较新者。服务端整理后不会改写客户端的设置，以 `GET /api/memory` 的 `lastConsolidation` 为准 |

向量服务和重排服务取 `activeServiceIDs["embedding"]` / `activeServiceIDs["rerank"]` 指定的服务，没有指定时取该类第一个；`dimensions` 用于 MRL 截断，`qwenTemplate` 打开 Qwen3 的查询指令和重排模板。服务没有填 Key 时，借用同一主机上的模型服务商的 Key。

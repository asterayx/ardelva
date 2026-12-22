# 记忆 API（/api/memory）

云端长期记忆系统的 HTTP 接口，给 iOS 客户端的「设置 > 记忆」页面用。实现见 `src/memory/`。这里的两类条目都归个人账号。组织的空间记忆由空间接口管理，见[记忆提取与使用专项审查](../docs/memory-review.md)。

记忆分两种（设计见 `docs/memory-cache.md`），共用 `memories` 列表，用 `kind` 区分：

- **个人记忆**（`kind: "personal"`）：关于用户本人，从对话里提取，可以增、改、删、撤销。界面「关于你」页签。
- **工作知识**（`kind: "knowledge"`）：从知识库实体页（人、组织、项目）提炼的热缓存，每条带来源（`source`），只读；页面一改就作废（`stale`），后台约 2 分钟后重新提炼。界面「工作知识」页签。
- 关于人、组织、项目的客观事实不再存成个人记忆，而是生成「页面修改建议」（`PendingOp.kind == "page"`），按下文的直接写入设置处理。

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
  "updated": 1764800000000,
  // 以下为新增字段（旧数据、旧客户端：没有 kind 时按 personal）
  "kind": "personal" | "knowledge",
  "expires": 1765555200000 | null,   // 近期状态的到期时间（那一天结束时）；到期后不再召回，每日对账时删除并记一条「近期状态到期」
  "source": null | {                  // 只有 knowledge 有
    "noteId": "笔记 id",               // 用 id 不用路径：改名、移动不受影响
    "path": "客户/华东机械.md",          // 提炼时的路径（显示用）
    "anchor": "联系人",                 // 小节：标题文字或 ^块ID；"" = 整篇。链接写 [[华东机械#联系人]]
    "hash": "3f2a…（16 位）",           // 提炼时那一节的哈希
    "rev": 12                          // 提炼时笔记的版本号（显示「v12」）
  },
  "stale": false,                     // knowledge：来源变了，等待重新提炼（显示「更新中」），期间不交给模型
  "hits": 3,                          // 被召回交给模型的次数
  "lastUsed": 1764800000000 | null
}
```

个人记忆的类别（`category`）只能是：`个人信息`、`偏好`、`对助理的要求`、`工作`、`人际关系`、`计划日程`、`近期状态`、`健康`、`习惯`、`其他`（`对助理的要求`、`近期状态` 是新加的）。传入其它值会被改成 `其他`。知识缓存的 `category` 是来源页面的类型（`人`、`组织`、`项目` 或自定义的实体类型）。

### MemoryOp（模型提出的修改）

```json
{ "op": "add" | "update" | "delete", "id": "string|null", "content": "string|null",
  "category": "string|null", "core": "boolean|null", "reason": "string|null",
  "expires": "number|null（可选；update 时没有这个键 = 不变，null = 清除）" }
```

只作用于个人记忆：对知识缓存的 update / delete 会被忽略。

### PageSuggestion（页面修改建议）

```json
{
  "page": "客户/华东机械.md",       // 目标页面：路径或名字（按路径、[[链接]]、标题、别名查找）
  "anchor": "联系人",               // 小节标题或 ^块ID；"" = 页面末尾
  "action": "append" | "replace",   // 追加到这一节末尾 / 替换这一节的正文（标题保留）。小节不存在时在页面末尾新建这一节
  "text": "- 李经理负责售后",        // 写进页面的 Markdown；写入时每条后面补上「（日期，来自对话「标题」）」
  "newPage": { "type": "人", "title": "韩梅梅" } | null,  // 页面不存在时按类型模板新建（放在类型的默认文件夹）
  "reason": "string|null",
  "from": "来源对话的标题 | null",
  "sourceIds": ["记忆 id"]          // 只有迁移产生的建议有：确认写进页面后删除这些个人记忆
}
```

### PendingOp（开启「确认后保存」时等待确认的修改）

```json
{
  "id": "UUID",
  "batch": "UUID",           // 同一次提取/整理产生的修改共用一个 batch
  "ts": 1764800000000,
  "op": MemoryOp,
  "convID": "UUID 或 null",   // 定期整理、迁移产生的为 null
  "detail": "修改：用户住在杭州\n→ 用户住在上海",  // 服务端新增：给用户看的说明
  "kind": "memory" | "page",  // 新增；没有时按 memory
  // kind == "page" 时：op 为 {"op": "page", "content": 建议的文字}（旧客户端照常能解码），另有
  "page": PageSuggestion,
  "noteId": "笔记 id" | null,   // 新增：目标笔记（创建时解析，读的时候重新核对：记下的笔记删了、或页面后来才建都会更新；改名、移动不受影响）。找不到页面（包括要新建的）为 null
  "preview": {                 // 差异预览，按页面当前内容现算
    "path": "客户/华东机械.md" | null,   // 新建时是「标题.md」；找不到页面为 null；页面改过名时是现在的路径
    "noteId": "笔记 id" | null,
    "anchor": "联系人",
    "before": "## 联系人\n\n- 王总负责采购",          // 这一节现在的样子（新页面、新小节为 ""）
    "after": "## 联系人\n\n- 王总负责采购\n\n- 李经理负责售后（2026-12-07，来自对话「…」）",
    "newPage": false,
    "error": null | "没有找到页面「…」",           // 不能应用的原因（确认会返回 409）
    "anchorMissing": false,      // 新增：页面在、但 anchor 那一节（或块）已经不在了——接受后在页面末尾新建这一节。页面上把它显示在最上面并说明
    "rev": 12                    // 新增：预览按页面的哪个版本算的（页面不存在时没有）
  }
}
```

页面修改建议不在对话里提示（不插提示消息，`memoryNotifyInChat` 只管个人记忆；读过外部内容的一轮也一样，只是总进待确认）。它们在打开那一页时就地显示（见下面「页面上的建议」），记忆页的待确认列表是总览。

页面修改建议的 `detail`：`写进页面 [[页面#小节]]（新建）：<文字>`（replace 为「改写页面」）。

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
  "excludedVocabulary": ["旧项目"], // 已排除的自动热词，独立于生成结果保存
  "speechFixes": [{"wrong": "安德瓦", "right": "Ardelva", "at": 1765400000000}], // 确认过的语音识别纠错
  "status": "正在建立索引 32/120" | null,   // 后台任务进度
  "lastError": "提取记忆失败：…" | null,
  "lastConsolidation": 1764800000000 | null,  // 服务端新增：上次定期整理时间
  "knowledge": {                     // 新增：工作知识（知识缓存）的概况
    "items": 120, "stale": 2,        // 条数、更新中的条数
    "max": 300,                      // 上限
    "queued": 1,                     // 等待重新提炼的页面数
    "available": true                // 服务端能访问笔记库（false 时「重建」不可用）
  },
  "coreChars": 860,                  // 新增：常驻（核心资料）的总字数，超过约 1500 时提醒用户精简
  "migration": {                     // 新增：旧记忆迁移的进度
    "state": "none" | "running" | "done",
    "done": 40, "total": 52,         // 已处理 / 本次要处理的记忆条数
    "suggestions": 6,                // 生成的页面修改建议组数（累计）
    "at": 1764800000000 | null
  }
}
```

`memories` 里两种都有：「关于你」页签显示 `kind != "knowledge"` 的，「工作知识」页签显示 `kind == "knowledge"` 的（每条显示 `[[页面名#anchor]] · v{rev}`，`stale` 显示「更新中」，「编辑」打开来源页面）。

### POST /api/memory

手动新增一条记忆。

请求：`{"content": "用户是素食者", "category": "健康", "core": true, "expires": null}`（`category` 默认 `其他`，`core` 默认 false；核心资料已满 20 条时 `core` 会被忽略；`expires` 可以是毫秒数或 `"YYYY-MM-DD"`（那一天结束时到期））

响应：`200` + `MemoryItem`。内容与已有记忆完全相同时返回已有那条；与未到期个人记忆规范化后重复但原文不同，且找不到同文条目时返回 `409 {"error": …}`。`content` 为空返回 `400`。

### GET /api/memory/:id

响应：`MemoryItem`，不存在返回 `404`。

### PATCH /api/memory/:id

请求：`{"content"?: string, "category"?: string, "core"?: boolean, "expires"?: number | "YYYY-MM-DD" | null}`（只改传了的字段；空字符串的 content 忽略；`expires: null` 清除到期时间）

响应：`200` + 修改后的 `MemoryItem`（没有实际变化时返回原样，不记修改记录）。不存在返回 `404`；知识缓存返回 `409`（只能改来源页面）。

### DELETE /api/memory/:id?updated=…

传入确认时看到的 `updated`。缺失或过期返回 `409 memory_changed`，须重新读取并确认。

响应：`{"ok": true}`；不存在返回 `404`；知识缓存返回 `409`。

### GET /api/memory/logs?limit=300

响应：`[MemoryLogEntry]`，按 `seq` 倒序（最新的在前）。`limit` 默认 300，最多 1000。界面可按 `batch` 分组显示，每组一个「撤销」按钮（组内全部 `undone == true` 时显示为已撤销）。

### POST /api/memory/undo

撤销一批修改（反向执行：新增的删掉，修改/删除的恢复原样）。

请求：`{"batch": "UUID"}` → 响应：`{"ok": true, "undone": 3}`（撤销的条数）。`batch` 为空返回 `400`。

### POST /api/memory/pending/:id/approve

按待确认的修改执行（修改记录的 note 为「确认后保存」，batch 沿用待确认条目的 batch）。响应 `{"ok": true}`；不存在返回 `404`。

页面修改建议：写进页面（需要时按类型模板新建页面），同一步提炼这一节，新的工作知识立即生效；迁移来的建议写进去后删除 `sourceIds` 里的个人记忆（修改记录的 note 为「已写进页面「页面名」」，可以撤销）。页面找不到又没有 `newPage` 时返回 `409 {"error"}`，条目留在列表里。

### PATCH /api/memory/pending/:id

确认前修改一条页面修改建议。请求：`{"page"?, "anchor"?, "action"?: "append"|"replace", "text"?, "newPage"?: {"type","title"} | null}`。响应：修改后的 `PendingOp`（带新的 `preview`）；不是页面修改建议返回 `404`。

### POST /api/memory/pending/:id/reject

丢弃待确认的修改。响应 `{"ok": true}`；不存在返回 `404`。

### 页面上的建议

页面修改建议按目标笔记 id 建了索引，客户端打开一页时拉这一页的建议，显示在它要改的地方（网页：编辑器里那一节后面，replace 时放在标题下面并把原正文标成删除；小节不在了的放在最上面并说明。iPhone：页面顶上的「记忆建议」栏，点「定位」滚到那一节）。接受、忽略、修改用上面的 `POST /api/memory/pending/:id/approve`、`/reject`、`PATCH /api/memory/pending/:id`。接受时页面由服务器改写并保存（三方合并别处的修改，和其它服务器端的修改一样经 `notes_changed` 同步给各端）；网页接受前先把编辑器里没保存的修改存上去，iPhone 先同步笔记。

#### GET /api/memory/suggestions（也可以是 GET /api/notes/suggestions）

各页面上待确认的建议条数（笔记列表的小圆点）和要新建页面的建议（知识库首页 / 文件树最上面的「建议新建页面」）：

```json
{ "counts": { "笔记 id": 2 }, "newPages": [PendingOp] }
```

`counts` 只算页面存在的；`newPages` 是页面还不存在、带 `newPage` 的建议（用户自己建了同名页面后，它就挂到那一页上）。找不到页面又没有 `newPage` 的建议只在记忆页的待确认列表里。

#### GET /api/memory/suggestions/:noteId（也可以是 GET /api/notes/:noteId/suggestions）

```json
{ "noteId": "笔记 id", "path": "客户/华东机械.md" | null, "rev": 12 | null, "suggestions": [PendingOp] }
```

`suggestions` 按时间正序，`preview` 按页面当前内容现算（含 `anchorMissing`、`rev`）。页面不存在时 `path`、`rev` 为 null。

#### WebSocket：note_suggestions_changed

```json
{ "type": "note_suggestions_changed", "noteIds": ["笔记 id"], "counts": { "笔记 id": 1 }, "newPages": 0 }
```

建议新增、确认、忽略、修改时，以及建议指向的页面（或有还没找到页面的建议时任何页面）保存、删除时广播（不持久化）。打开着 `noteIds` 里某一页的客户端重新拉这一页的建议；`counts` 直接更新小圆点；`newPages` 是要新建页面的建议条数，变了（或不为 0）时重新拉 `GET /api/memory/suggestions`。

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

清除旧向量，按当前模型补算记忆和预算内片段。手动重建还会按已入库的附件 ID 和所属对话查找原件，刷新可用的全文索引。找不到原件或对应记录时保留现有文字，不重新导入已删除的文档。重建不会调用模型重新生成逐段上下文。仅切换向量模型时会自动补算向量。响应 `{"ok": true, "queued": true}`。

### POST /api/memory/consolidate → 202

立即做一次记忆整理（合并重复、修正矛盾、删除过期、调整核心资料）。开启「确认后保存」时结果进入待确认列表。响应 `{"ok": true, "queued": true}`。

### POST /api/memory/knowledge/rebuild → 202

「重建」：清空工作知识，从知识库的全部实体页重新提炼。响应 `{"ok": true, "queued": true}`；服务端访问不了笔记库时 `409`。

### POST /api/memory/migrate → 202

一次性迁移：由模型把现有个人记忆分成两类——个人记忆补上类别（近期状态补上到期时间，`core` 不变）；关于人、组织、项目的客观事实按目标页面分组，生成页面修改建议放进待确认列表（`sourceIds` 是来源记忆，确认写进页面后才删除；不确认的继续作为个人记忆保留）。

请求：`{"force"?: false}`。已经做过（`migration.state == "done"`）时不再执行，除非 `force: true`（只处理之前没处理过、也不在待确认建议里的记忆）。进度在 `GET /api/memory` 的 `migration`。响应 `{"ok": true, "queued": true, "migration": {...}}`。

### 语音识别纠错

用户在助理侧栏里告诉助理「转写里的 X → Y」这类识别错误时，每轮对话后的自动提取把它记成一条纠错（提取输出里的 `speech: [{ wrong, right }]`），进待确认列表：`kind: "speech"`、`speech: { wrong, right }`，`op` 写成 `{ "op": "speech", "content": "X → Y" }`、`detail` 是说明（旧客户端按普通条目显示，`approve` / `reject` 照常可用），并在对话里留一条说明。
待确认时正确写法已经放在识别热词最前面，整理会议纪要时也交给模型参考；`approve` 后进纠错表，会议转写（录音逐段转写和导入的转写）时把错误写法直接换成正确写法（英文字母、数字的只换整个词）。

- `POST /api/memory/speech-fixes`，`{ "wrong", "right" }`：手动添加（直接算确认过），返回 `{ "speechFixes": [...] }`。
- `DELETE /api/memory/speech-fixes/:wrong`：删除，返回 `{ "speechFixes": [...] }`；没有这一条时 404。

- Web 用 `PATCH /api/memory/speech-fixes` 提交 `{previous, next}`。新增时 previous 为 null，删除时 next 为 null。编辑和删除带回原记录（含 at），服务端核对后一次写入，冲突返回 409。next 只需 wrong 和 right。

### 个人语音词库

服务器按账号管理。Web 从 `GET /api/memory` 读取自动热词、排除名单和纠错规则，从 `GET /api/config` 读取开关与自定义词。修改设置走 `POST /api/config/ops` 的 settings 补丁，并附上同级 baseRev（配置版本），冲突返回 409。收到 memory_changed 或 config_changed 后刷新相应数据。

`PUT /api/memory/vocabulary/exclusions` 接收 `{"word":"旧项目","excluded":true}`。false 表示恢复。只有当前有效的自动热词可新增排除，恢复后仍需有效记忆来源。排除按 NFKC 和小写匹配，重新生成时保留，手工指定的热词和纠错独立生效。

`GET /api/speech-hints` 返回服务端按纠错正确写法、自定义词、自动热词顺序去重的个人提示（最多 100 个）。关闭 speechMemoryHints 时提示为空，已确认的替换仍生效。组织文档由服务器再合并组织词库，组织优先。

### POST /api/memory/vocabulary/refresh → 202

重新从记忆生成语音识别热词。响应 `{"ok": true, "queued": true}`。传 `{"wait":true}` 时等待完成，成功返回 200 和 `{vocabulary}`，失败保留之前的生成结果。

### POST /api/memory/documents → 202

客户端上传文件、服务端提取出文字后，按完整可提取文字建立关键词索引。仅在预算内生成向量和可选上下文，详见[文档预算](../docs/memory-rag/document-read.md)。同一个 `attachmentId` 已经入库时不重复处理。

请求：

```json
{ "attachmentId": "附件 id", "filename": "季度报告.pdf", "textKey": "R2 里提取文字的 key",
  "convId": "可选，所属对话 id", "wait": false }
```

响应：`202 {"ok": true, "queued": true}`。传 `"wait": true` 时等处理完成再返回 `200 {"ok": true, "queued": false, "document": DocumentSummary | null}`（没有可提取的文字时不入库，`document` 为 null）。`attachmentId` 或 `textKey` 为空返回 `400`。

说明：每轮对话结束后，服务端也会自动把这一轮用户消息里的非图片附件加入文档知识库，所以普通聊天里的附件不必再调用这个接口。

### DELETE /api/memory/documents/:id

从知识库删除一份文档的所有片段（`:id` 为附件 id）。响应 `{"ok": true}`。

### POST /api/memory/wipe

请求：`{"memories": true, "knowledge": false}`

- `memories: true`：删除所有记忆（个人记忆和工作知识）、修改记录、待确认条目，并清空语音热词
- `knowledge: true`：删除所有对话和文档片段

响应：`{"ok": true}`。

### GET /api/memory/mirror?since=<cursor>

手机镜像（只有旧版本 App 用：新版 App 去掉了本机模式，记忆全部直接调用上面的接口）：iPhone 在本机模式（Agent 在手机上运行）下也要用账号的记忆，记忆的正本在服务端，手机保存一份镜像（设计见 `docs/memory-cache.md`「手机上的镜像」）。

响应：

```json
{
  "cursor": "3f2a9c1d:128",   // 下一次带上；客户端不要解析
  "full": true,               // true：全量，用 upserts 替换整个镜像（本机还没发出去的修改除外）；false：since 之后的增量
  "upserts": [MemoryItem],    // 含 kind、source、stale、expires、hits、lastUsed；不含向量。到期的近期状态也在里面，客户端自己跳过
  "deletes": ["记忆 id"]       // 删除了的（全量时为空）
}
```

- 没有 `since`、`since` 属于别的库（库重建）、比服务端当前还新、或早于保留的删除记录（服务端只留最近约 2,000 条删除）时给全量。`POST /api/memory/wipe` 清空记忆后，旧游标一律拿全量。
- 每次改动（新增、修改、删除、撤销、工作知识的提炼、过期标记、来源改名）都会让那一条出现在下一次增量里；命中统计（`hits`、`lastUsed`）和向量的变化不算改动。

### POST /api/memory/ops

手机在本机模式下（包括离线时）改的个人记忆，以及本机提取出的页面修改建议：先在手机上生效（建议在页面上显示为「待同步」）并排队，联网后按顺序发上来。

请求：

```json
{
  "since": "上次镜像的游标（可选）",
  "ops": [{
    "clientOpId": "UUID",            // 客户端生成；同一条重发时原样返回上次的结果，不重复执行（保留 30 天）
    "op": "add" | "update" | "delete",
    "id": "记忆 id",                  // add：手机上生成的 id，服务端没有这个 id 时沿用；update / delete：目标
    "content": "string|null",
    "category": "string|null",       // 不认识的类别改成「其他」
    "core": "boolean|null",
    "expires": "毫秒 | \"YYYY-MM-DD\" | null",  // update 时没有这个键 = 不变，null = 清除
    "ts": 1764800000000              // 手机上的时间（目前只用于排查；按数组顺序执行，后到的为准）
  }, {
    "clientOpId": "UUID",
    "op": "page",                    // 本机提取出的页面修改建议（字段同 PageSuggestion）
    "page": "客户/华东机械.md",        // 路径或名字；要新建页面时可以为空，用 newPage.title
    "anchor": "联系人", "action": "append" | "replace", "text": "- 李经理负责售后",
    "newPage": { "type": "人", "title": "韩梅梅" } | null,
    "reason": "string|null",
    "from": "本机对话的标题",          // 写进页面时注明「来自对话「…」」
    "untrusted": false,              // 这一轮读过网页、搜索、MCP 等外部内容：总是先确认，不直接写
    "ts": 1764800000000
  }]
}
```

一次最多 500 条。add / update / delete 只动个人记忆，修改记录里记为「本机模式下修改」，可以照常撤销。`op: "page"` 变成待确认的页面修改建议（`convID` 为 null，不在对话里提示），设置了 `memoryPageEditsDirect` 且 `untrusted` 不为 true 时直接写进页面（写不进去的仍然进待确认）。

响应：

```json
{
  "results": [{ "clientOpId": "UUID", "status": "applied" | "unchanged" | "duplicate" | "missing" | "rejected", "id": "记忆 id|null", "error": "可选" }],
  "cursor": "…",                // 等于 mirror.cursor
  "mirror": { "cursor": "…", "full": false, "upserts": [], "deletes": [] }   // 执行后 since 之后的镜像（没有 since 时为全量）
}
```

- `applied`：已执行（add 的 `id` 是实际的 id，通常就是手机给的）。
- `unchanged`：update 没有变化。
- `duplicate`：add 和已有的个人记忆重复，没有保存；手机删掉本机那条。
- `missing`：目标已经不存在（在别处删了），当作完成。
- `rejected`：不能执行：目标是工作知识（只读）、内容为空、`op` 不认识、add 的 id 被别的记忆占用；`page` 的 page 和 text 为空、服务器没有笔记库。
- `pending`（只有 `op: "page"`）：进了待确认列表，`id` 是待确认条目的 id。`op: "page"` 直接写进页面时为 `applied`，`id` 是笔记 id。
- 客户端只在应用了 `mirror` 之后才换用新的 `cursor`。

## 相关设置（AppSettings，客户端同步）

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `memoryAuto` | true | 每轮对话后自动提取记忆 |
| `memoryConfirm` | false | 提取/整理的修改先进入待确认列表 |
| `memoryPageEditsDirect` | true | 默认直接写入页面和表格，关闭后先确认。读过网页等外部内容的一轮总是先确认 |
| `memoryProviderID` | 当前服务商 | 记忆整理用的模型 |
| `memoryDailyConsolidate` | true | 每天（间隔 ≥ 20 小时、个人记忆 ≥ 10 条）自动整理。每晚对账（删除到期的近期状态、核对工作知识的哈希、补进过去 7 天 `note_read` 读过 ≥ 3 次的实体页、淘汰 30 天没用到的、总量不超过 300 条）不受这个开关影响 |
| `memoryNotifyInChat` | true | 个人记忆有变化时在对话里插一条提示消息（页面修改建议从不在对话里提示，在页面上显示；直接写进页面时仍提示「已写进页面」） |
| `memoryContextualDocs` | true | 文档入库时先概括全文，再给每段写上下文说明 |
| `memoryIndexConversations` | true | 每轮对话存进对话知识库 |
| `memoryTopK` | 8 | 每轮最多带几条相关记忆 |
| `knowledgeTopK` | 6 | 每轮最多带几段相关资料 |
| `speechMemoryHints` | true | 语音识别使用记忆热词 |
| `speechCustomWords` | "" | 用户自定义热词，用 `,，、;；` 或换行分隔 |
| `memoryLastConsolidation` | — | 服务端只读：与服务端自己记录的时间取较新者。服务端整理后不会改写客户端的设置，以 `GET /api/memory` 的 `lastConsolidation` 为准 |

向量服务和重排服务取 `activeServiceIDs["embedding"]` / `activeServiceIDs["rerank"]` 指定的服务，没有指定时取该类第一个；`dimensions` 用于 MRL 截断，`qwenTemplate` 打开 Qwen3 的查询指令和重排模板。服务没有填 Key 时，仅能借用同源且属于同一管理方的模型服务商的 Key。

## 工作知识（知识缓存）的规则

- 只有大类为「实体」的页面（人、组织、项目及模板里定义的实体类型）参与提炼。提炼的单位是页面的二级标题（`##`）各一节；没有二级标题时整篇一节。每节 0 到 5 条，每条一句话。
- 小节哈希：这一节原文（标题到下一个同级标题，或 `^块ID` 那一段）规范化空白后 sha256 的前 16 位。iPhone 本机模式用同一个算法核对本机文件（`Ardelva/Memory/MemoryMirror.swift`），两边用 `test/fixtures/memory-section-hash.json` 对照。
- 笔记保存时（任何端、合并、从回收站恢复）立即核对引用它的小节：哈希不变的不动；变了或小节不在了的标为 `stale`，约 2 分钟没有新的修改后重新提炼（由 Durable Object 的 alarm 触发）。笔记删除时它的工作知识全部删除；从回收站恢复时整篇重新提炼。
- 召回时跳过 `stale` 的条目；本来会被召回的换成一行「关于「页面 · 小节」的记忆正在更新，需要时用 note_read 读 [[页面#小节]]。」交给模型的条目 `hits + 1`、更新 `lastUsed`。

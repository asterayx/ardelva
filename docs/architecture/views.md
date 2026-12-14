# Markdown 声明式视图

文档使用唯一的 `view` fenced code block，块体为严格 JSON。旧动态 `table` / `chart` 块和 `/tables/embed`、`/tables/chart` 接口已删除，无运行时兼容层；普通 Markdown 静态表格不变。

## 协议与调用

`server/src/views/protocol.ts` 是版本 1 的唯一协议定义与运行时校验器。`POST /api/tables/view` 接收 `{ spec, page?: { offset } }`，返回 `ViewResultV1`。用户身份来自既有认证和每用户 Durable Object，不接受内容指定租户或权限。

- `source`: `kind: table`，稳定 `tableId`，可选保存视图 `viewId`。
- `query.kind: rows`: 可选 `columns`、`filters`、`match`、`sorts`、`pageSize`（默认 20，最多 200）。分页 offset 不写回笔记。
- `query.kind: aggregate`: 一个 `groupBy`（日期可分桶）、1–4 个 `metrics`、可选 `seriesColumnId`、`filters`、`match`、`groupLimit`（默认 24，最多 100）。先对全部匹配数据聚合，再裁剪组数。
- `presentation.kind`: `table` 或 `chart`；图表支持 `bar/line/share`；可选标题，表格可选 `normal/compact` 密度。
- 筛选使用现有 `{ column: 字段ID, op, value }`；排序使用 `{ column: 字段ID, desc }`。
- 行查询只配表格，聚合只配图表。未知键、版本、引用和无效组合均报错；不回退为更宽的查询。

保存视图条件与块条件分别计算，再取交集：`(saved A OR B) AND (local C OR D)`。块内排序覆盖保存排序；块内列覆盖保存的显示列。隐藏列仅是布局，不是字段权限。个人表沿用每用户隔离；企业知识库通过请求作用域的 `AuthorizedTable` / `TeamEngine` 在查询和聚合前裁剪可见行、字段与关联数据。两者实现同一 `TableReader` 接口。企业视图由既有空间或目录路由下的 `POST renderView/<table-id>`（`POST view/<table-id>` 专用于保存个人或共享布局） 提供，来源不能越过路由授权边界。

## 实现边界

`src/views/service.ts` 解析引用、执行查询并裁剪行字段；复用 `src/tables` 的筛选、公式和聚合引擎。`src/views/chart.ts` 整理聚合数据，`snapshot.ts` 产生转义后的静态 Markdown。

`web/views/DataView.tsx` 统一加载、错误、重试、分页、刷新和固定渲染器选择。`TableRenderer` / `ChartRenderer` 不请求数据；关联导航由宿主回调提供。编辑器和普通阅读器均接入 DataView，WebView 沿用同一 `/api` bridge。企业文档通过 `ViewSource` 注入授权请求、订阅和导航；数据源切换后立即丢弃旧结果。

Demo 保留全局表格版本失效，覆盖关联和公式跨表依赖；不做持久缓存。异步请求只接受当前配置的结果，分页在配置/数据版本变化后回到首页。精确依赖、去重缓存和虚拟滚动可在测量后加入。

## 导出

网页打印和服务端 PDF 共用 `printableMarkdown`，在打印前调用同一视图服务，冻结为静态表格（图表导出聚合数据表）。快照显示生成时间及已显示数量/总量，沿用块的行数或组数限制。配置或访问失败显示占位说明；不复用历史数据。外层代码围栏中的示例不执行。

PDF 依赖指纹包含保守的表格总 seq 与笔记总 seq，覆盖关联笔记名称变化。表数据变化后重新导出，不复用旧 PDF。快照按生成时数据取数，不承诺跨多个视图的事务一致性。原始 Markdown 导出仍保留声明块。

## Demo

`server/test/fixtures/views/demo.ts` 创建三条销售记录、一个已付视图，以及表格和月度图表两个块。所有引用使用创建时返回的实际 ID。`test/views.test.ts` 执行此文档并验证导出；也可在开发演示工具中调用 `createViewDemo(service)`，把返回的 `markdown` 保存为笔记。该函数不会在生产启动时运行。

交互操作：表格页选择保存视图 → 嵌入到笔记；或打开图表弹窗 → 复制到笔记。两个入口生成的都是 v1 JSON。AI `table_chart` 工具解析名称后输出同样的稳定 ID 协议。

## 验证

`npm run typecheck`；`npm test`；`npm run embed:build && npm run core:build`；`npm run test:embed`。

## 块体示例

下例 ID 为示意值；实际使用时由表格页或 demo 创建函数生成，不能把名称当 ID。

````markdown
```view
{
  "version": 1,
  "source": { "kind": "table", "tableId": "t_orders", "viewId": "paid" },
  "query": { "kind": "rows", "columns": ["c_order", "c_amount"], "pageSize": 20 },
  "presentation": { "kind": "table", "title": "已付订单", "density": "compact" }
}
```

```view
{
  "version": 1,
  "source": { "kind": "table", "tableId": "t_orders", "viewId": "paid" },
  "query": {
    "kind": "aggregate",
    "groupBy": [{ "columnId": "c_date", "bucket": "month" }],
    "metrics": [{ "id": "sales", "fn": "sum", "columnId": "c_amount" }],
    "groupLimit": 12
  },
  "presentation": { "kind": "chart", "chartType": "bar", "title": "月度已付金额" }
}
```
````

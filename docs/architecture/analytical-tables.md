# 企业知识库的分析型表格

本功能默认关闭。Linux 私有化支持原生 VPS Node 24 和 Miniflare 两个入口，均使用只读快照。保留个人库和协作表的原有路径与上限。分析数据仍对应一个空间里的 `kind=table` 文档。已有成员、空间、文档授权以及企业模型策略继续由 Org 判定。

~~~mermaid
flowchart LR
  UI[TeamSheet / Markdown view] --> Org
  Agent[company_search] --> Org
  Org -->|协作表| TeamEngine
  Org -->|授权后的版本和结构化请求| Binding[Node 或 Miniflare 内部绑定]
  Binding -->|并发上限 4| Worker[只读子进程]
  Worker --> SQLite[(版本化 SQLite)]
  CLI[管理员 CSV / XLSX] --> Stage[临时库和索引]
  Stage -->|校验通过后原子链接| SQLite
  Org -->|事务发布版本指针| Library[space_items]
~~~

## 服务状态

分析查询错误体含 error 和 code。参数或数值错误返回 400，版本冲突返回 409，队列已满返回 429，快照缺失、资源耗尽和绑定失效返回 503，超时返回 504。不要自动重试格式错误的查询。429 可退避重试。503 应检查绑定启用状态、Python、临时磁盘和备份完整性。收到 SIGINT 或 SIGTERM 时，启动器会停止处理排队的查询并终止分析进程组，然后关闭宿主运行时。

## 原生 VPS 部署

按 [VPS 应用安装与导入](../../server/runtime/node/README.md) 启用。原生进程直接通过 Org 绑定使用分析进程池，不需要 Miniflare，也不依赖用户代码沙盒。数据根目录为 `DATA_DIR/node-v1`，容器中是 `/data/node-v1`。构建时将固定的 Python 文件放在 `dist/vps/analytics`，静态站点只服务 `dist/vps/client`。备份及恢复通过 catalog.db 的 ORG 条目找到组织数据库并检查引用。两种入口不共享数据卷。

## Miniflare 部署与发布

在 server 目录执行。需要 Python 3.11+ 和 SQLite 3.37+，使用 Python 标准库。Docker 镜像包含 Python，宿主机安装需自行配置。使用和服务相同的系统账号导入，数据库权限为 0400。为分析任务配置足够的本地临时空间。不要让非管理员写入 state 或 Web 静态目录。将 ardelva.env 的 ANALYTICAL_TABLES 设为 on，使用 Miniflare。下面的示例关闭 Python，同时运行两者请按[本地沙盒配置](../ardelva-knowledge-phase2.md#同时运行-python-和分析表)操作。云端和 Wrangler 不注册此绑定。

~~~sh
npm ci
npm run build
SANDBOX=off npm run selfhost:prepare
DATA_DIR=/var/lib/ardelva SELFHOST_RUNTIME=miniflare npm run selfhost:start
~~~

在已有企业空间打开页面，从地址栏取得 org 和 space。用服务器运维账号准备快照。以下命令任选一条，最后一条生成独立合成数据，仅供压测。

~~~sh
state=/var/lib/ardelva/state
python3 -B selfhost/analytics/stage.py "$state" "$org" "$space" schema.json orders.csv
python3 -B selfhost/analytics/retail.py "$state" "$org" "$space"
python3 -B selfhost/analytics/synthetic.py "$state" "$org" "$space" 1200000
~~~

标准输出仅打印 revision。标准错误每十万条报告进度及最终耗时，失败时给出数据行号。Ctrl+C 可中止。按 5000 条提交到临时库，失败后从源文件重跑。异常断电残留的 tmp 目录需要在确认没有导入任务后清理。源文件应在导入期间保持不变。revision 由文件 SHA-256、扩展名、schema 和格式版本计算，在 org、space 内幂等。目录为 state/analytics/ORG/SPACE/REVISION.sqlite。只允许服务端构建路径。

在授权客户端使用既有认证，向 /api/o/ORG/spaces/SPACE 下的路径发送 POST JSON。只有同时具备组织管理员和空间管理权限的成员可发布，发布前后复查身份。站点的访问令牌不得写入脚本或报告。

| 路径 | 请求体 |
|---|---|
| create | `{"kind":"table","title":"Transactions","revision":"新版本哈希"}` |
| publishSnapshot/TABLE | `{"revision":"新版本哈希","previous":"原版本哈希"}` |
| page/TABLE | `{"offset":0,"limit":50,"sort":"revenue","desc":true}` |
| analytics/TABLE | 下文查询对象 |
| renderView/TABLE | `{"spec":视图声明,"page":{"offset":0}}` |

相同版本重复发布返回原版本号。替换要求原版本仍匹配，字段 ID、类型、scale 和访问级别一致。历史快照保留，回退可重新发布旧哈希。行 ID 按导入顺序从 1 开始，在一个版本内稳定。引用必须同时保存表 ID、revision 和行 ID。禁止对分析表修改协作字段、行和审批设置。未实现原位追加、自动清理或行级授权。有行级限制的业务不能导入此模式。

## 数据契约

见 selfhost/analytics/retail.json。必需 source、license、count、columns。可选 indexes 为字段 ID 数组的数组，unique 为单列唯一键 ID 数组。最多 40 列，ID 为英文字母起始的短标识，SQL 列始终由服务端编号。日期索引的键可写为 {"columnId":"date","bucket":"month"}，支持 year、month、day。CSV 为 UTF-8，XLSX 按 workbook.xml 的标签顺序解析工作表关系，只读取工作表内的单元格。单元格没有地址时取下一列。所有页首行须与非派生列名完全一致。XLSX 导入器版本 2 参与 revision，避免重用按文件名排序的旧快照。已有快照不自动改写。如曾导入多页文件，请重新导入并核对行序，确认后用 publishSnapshot 发布。只接受值，不执行公式，1904 日期系统、超过 16 MiB 的共享字符串字典和超过 8 GiB 的解压总量会被拒绝。大字典请转 CSV。空单元格按 nullable 处理。

类型包括 string、boolean、integer、decimal、date 和 datetime。日期时间为无时区 ISO 8601，精度毫秒。数值用有符号 64 位整数，decimal 支持 0 到 12 位小数。精度或 SUM 越界返回错误。查询数值以十进制字符串传输。筛选时超出 JS 安全整数范围的值及高精度小数也要使用字符串。AVG 同时返回 12 位小数展示值和后缀 _ratio 的精确分子分母。图形坐标会转换成 JS Number，精确核算使用查询响应。multiply 可引用两个之前的数值列，结果 scale 等于二者之和。original 保留源单元格字符串。access 为 read 或 hidden，隐藏列仅空间管理员可见，派生列继承限制。只有整表读取权的用户才能访问可见字段，当前可读取的字段也可导出。

## 查询和视图

analytics 的 rows 复用 view v1 的 columns、filters、filterGroups、match、sorts，附加 search、limit、offset、cursor。默认 50 条，最多 100 条。只支持一个排序字段，再按 rowid 同向排序。连续请求需原样传递查询条件、cursor 和新的 offset。页面使用 after 传递同一游标。无筛选且未指定排序的随机跳页和上一页按连续 rowid 直接定位，其他情况用 OFFSET。版本或角色变化会重置翻页、筛选及排序。search 和 contains 使用 SQLite lower 和 instr，ASCII 忽略大小写，非 ASCII 按原文匹配。日期时间筛选使用完整 ISO 时间。空值用 empty 或 not_empty。过滤和投影都依据授权字段映射生成，未知表达式返回错误。

~~~json
{
  "kind":"aggregate",
  "filters":[{"column":"customer","op":"not_empty"}],
  "groupBy":[{"columnId":"country"},{"columnId":"date","bucket":"quarter"}],
  "metrics":[{"fn":"count","id":"transactions"},{"fn":"sum","columnId":"revenue","id":"sales"}],
  "sorts":[{"column":"sales","desc":true}],"limit":20
}
~~~

支持 5 个分组键和 10 个指标。周一为周开始。scores 可按指标在所有组内的升序 percent_rank 计算 1–5 分，相同值同分。按 AVG 排序使用 SQLite 自定义排序规则，以整数交叉相乘比较精确分数。scores 不支持 AVG。join 对象指定 tableId、left、right，在同空间内左连接一张有唯一索引的维表，维表字段加 right. 前缀。两表均按当前成员和字段范围校验。matched 是参与计算的原始行数，total 在聚合时为组数。truncated 标记部分展示。未知函数、任意 SQL 和跨空间连接被拒绝。

Markdown 沿用 view v1。推荐使用稳定的表 ID 和字段 ID，也支持当前空间的表名。分析明细视图至多 100 行、单列排序，超限返回 QUERY_LIMIT_EXCEEDED 并指明参数。图表支持单分组、多指标、无 seriesColumnId。日期分桶按时间升序，其他按首指标降序选前 N 组。超限显示已展示组数和总组数。静态 Markdown 带表 ID 和 revision。内置网页按现有构建方式打包，分析表需要在线。

~~~view
{"version":1,"source":{"kind":"table","tableId":"TABLE"},"query":{"kind":"aggregate","groupBy":[{"columnId":"date","bucket":"month"}],"metrics":[{"id":"sales","fn":"sum","columnId":"revenue"}]},"presentation":{"kind":"chart","chartType":"line","title":"月度交易金额（GBP）"}}
~~~

启用 ORG_SINGLE 的企业助理通过 company_search 的 analytics 参数传入 JSON 字符串。先用 {"list":true} 跨组织发现可见表。返回 tables、limit 和 truncated，最多 50 张表。可用 {"org":"ORG","list":true} 指定组织。再用 {"org":"ORG","space":"SPACE","tableId":"TABLE","query":{"limit":1}} 读字段和来源。只读成员可按个人可见范围检索，空间协作 AI 仍要求评论权限。检索在组织审计中记为 assistant.knowledge，管理员读取未加入的空间另记 space.admin.read。每次最多 20 行，输出最多 16000 个字符。工具沿用 enterprise 的外部内容和记忆策略。不得把交易明细整表提交给模型。

页面可导出当前页。完整导出从源码目录使用带 tsx 的命令行客户端，设置 ARDELVA_TOKEN，逐页鉴权、校验并写入临时文件，成功后原子生成目标文件。

~~~sh
node --import tsx selfhost/analytics/export.mjs https://example.org "$org" "$space" "$table" orders.csv
~~~

## 隔离、恢复与升级

原生 Node 和 Miniflare 的分析绑定均无公网监听。Node 排队最多 20 个请求，4 个预加载解释器，各自为每次请求 fork。只读连接，进程退出即释放，查询间无结果缓存。墙钟预算 15 秒含排队，子进程 CPU 12 秒，地址空间 256 MiB，单个临时文件限制 512 MiB，响应最多 1 MiB。不是总临时盘配额，生产需用独立卷或系统配额。慢请求只记录耗时。取消信号到达绑定后终止进程组。导入在独立 CLI 执行，建议低优先级运行。并行任务仍共享 CPU 和磁盘。

VPS 在停服后使用应用镜像里的 verify-volume.mjs 以只读方式检查快照。该脚本使用 Node 自带 SQLite，与写入组织库的版本一致。缺失组织数据库、快照文件、版本或行数不匹配都会阻止归档或恢复。恢复先解压到数据卷内临时目录，校验成功后才将整个目录移到 node-v1。升级使用原数据卷和密钥。

Miniflare 的 backup.sh 和 restore.sh 包含整个 state，并在已启用分析时用 analytics/verify.py 核对 Org 引用、数据库 quick_check、版本和行数。宿主机备份程序也需 Python。升级先备份，在隔离目录恢复演练后再替换。版本 1 使用独立文件，不修改旧协作表 schema。遇到不支持的数据库格式应保留原文件，从带哈希的输入重新构建。恢复时不可只恢复 Durable Objects。备份和离线数据的访问控制与服务器数据相同。

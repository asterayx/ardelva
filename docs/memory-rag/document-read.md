# 长文档的检索覆盖与原文读取

## 问答为什么反复读到开头

原先 `note_read` 先取前 30,000 个字符，运行器的 [truncate](../../server/src/tool.ts) 再保留前 20,000 个字符。工具没有续读位置，重复相同请求会再次返回开头。这里用 JavaScript 字符串长度计数，普通汉字占一个 UTF-16 代码单元，一个 emoji 可能占多个。20,000 个普通汉字的 UTF-8 编码约 60,000 字节。

现在 `note_read`、`read_attachment` 和 `fetch_webpage` 共用[分页逻辑](../../server/src/tools/pagination.ts)。每段正文最多 18,000 个代码单元，给标题、范围和下一次的 `offset` 留出空间。沿用相同的文档和筛选条件，按工具返回的偏移量续读。更换查询、页码或文档版本时从头开始。模型实际能读多少还取决于[请求预算](../../server/src/llm/budget.ts)、历史和任务步数。核对某项事实优先用 `query` 查位置，再按页、段落或行列读上下文。

## 入库覆盖和精读范围

| 路径 | 自动检索覆盖 | 核对原文 |
| --- | --- | --- |
| 个人笔记库中的附件 | [flushIndex](../../server/src/notes/index.ts) 取派生文字前 60,000 个字符 | 用 `note_read` 和文件路径 |
| 直接上传到对话的附件 | [buildDocument](../../server/src/memory/service.ts) 读取 `textKey`，由[解析器](../../server/src/attach/index.ts) 截至约 200,000 个字符 | 用 `read_attachment` 和当前对话中的附件 ID |
| 企业库 | 按原有组织权限、资料版本和检索配置 | 不通过个人附件 ID 扩大访问范围 |

Excel 派生预览还受每个工作表前 2,000 行限制。已知文件可直接查完整解析结果，包括预览以外的文字。扫描 PDF 依赖 OCR，工具会提示尚未识别的页面。确认关键词不存在之前需核对这些页。跨文件的语义检索仍可能漏掉只出现在未入库部分的证据。

## 成本与覆盖示例

在 server 目录用仓库的 [chunkText](../../server/src/memory/prompts.ts) 重放。默认块长约 1,200 个 Unicode 码点，重叠约 150 个。该样本是连续中文，真实分段、表格和标题会改变块数。

```sh
node --import tsx --input-type=module <<'JS'
import { chunkText } from './src/memory/prompts.ts';
const text = "甲".repeat(59990) + "首条约定" + "乙".repeat(50000) + "中段条款" + "丙".repeat(105000) + "尾款条款";
for (const limit of [60000, 200000, text.length]) {
  const chunks = chunkText(text.slice(0, limit));
  console.log(limit, chunks.length, ["首条约定", "中段条款", "尾款条款"].map(q => chunks.some(c => c.includes(q))));
}
JS
```

| 参与切块的字符数 | 片段数 | 首条约定 | 中段条款 | 尾款条款 |
| ---: | ---: | --- | --- | --- |
| 60,000 | 57 | 有 | 无 | 无 |
| 200,000 | 191 | 有 | 有 | 无 |
| 215,002 | 205 | 有 | 有 | 有 |

这是对切块输入的检查。检索排名、重排和模型回答仍需另外验证。对这个样本，把笔记附件的预算提高到 20 万会使片段数增至约 3.35 倍，仍然漏掉尾款。对话文档默认还会生成一次摘要和逐段上下文，额外成本随段数增加。笔记附件没有该逐段调用。

[容量分级](scale-load.md)按每个个人库、共享组织库的总片段量和并发验收。它没有测定单个文件的最优字符上限。若调整入库策略，应在相同片段预算下比较前缀、按章节或页分配、全文词法索引配合向量候选的方案。分别测首段、中段和尾部唯一编号的召回、权限撤回、增量重建、入库成本和查询 P95。保留完整解析结果可以支持定向查证，无法单独保证跨库召回率。

[调用示例](../../server/PROTOCOL.md#在对话里读取上传的附件) · [对话附件测试](../../server/test/chat-attachments.test.ts) · [笔记附件测试](../../server/test/notes.test.ts) · [个人检索与权限测试](../../server/test/memory.test.ts)

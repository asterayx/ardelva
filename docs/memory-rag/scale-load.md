# 隔离负载驱动和验收复核

2026-12-14 · [分区评审](index-scale-review.md) · [运行器](../../server/test/mrag-scale/load.mjs) · [日志复核](../../server/test/mrag-scale/load-check.mjs) · [故障测试](../../server/test/mrag-scale/load.test.mjs) · [测试记录](results/scale/load-unit.tap)

**驱动自测通过，单凭这份记录不能判定容量或 24 小时稳定性达标。** 测试通过进程内回调模拟成功、故障和中断，不连接托管服务，不使用真实用户或模型。运行器不负责建库、部署、HTTP 路由、密钥或计费。

## 分级和判定

| 档位 | 用户数 | 每个人对象 | 共享组织 | 同时入队 | 每域每档 |
|---|---:|---:|---:|---|---|
| smoke | 1 | 1,000 | 5,000 | 1 | 1 轮 × 10 问 |
| pilot | 10 | 10,000 | 50,000 | 1 / 10 | 1 轮 × 100 问 |
| full | 50 | 50,000 | 500,000 | 1 / 10 / 50 | 3 轮 × 100 问 |

数量均为合成片段。完整规模为 300 万段。由 `runLadder` 在上一档通过后才调用下一档的准备回调，默认只到 pilot。已建库的单档可用 `runLoad` 单独复验。小档支持覆盖参数，完整档固定人数、语料和负载矩阵。单域诊断即使成功也不会标记 `fullMatrix`。

1. 每个个人库、共享组织库逐一对数。每个个人对象及组织对象各测首次查询，分别单独记录，不计入热态。对数可能触发初始化，仅有运行端明确的 `cold:true` 计入已确认冷启动。初始撤权探针依次验证个人删除、组织撤权和恢复。
2. 每域独立编号，从 0 起单调递增，含首次查询。请求按 `index % users` 轮转，50 同时入队覆盖 50 个用户。组织请求应映射到同一个组织。每批有共同准入时间，逐个请求经事件循环实际派发，全部完成后才发下一批。每轮每档 100 问，完整双域合计 1,800 热问。两域轮流发压，不能据此判定双域并发叠加负载。
3. 用客户端单调时钟从共同入队计至适配器读取、解析和校验响应完成，包含排队与网络。按最近秩分别计算 P50、P95、P99。每轮个人 P95 ≤150 毫秒、组织 ≤500 毫秒。托管环境须另列服务内部计时并解释网络开销。服务自报耗时不能替换客户端时延。仅当该轮每条均提供有效数字时汇总服务和 CPU 毫秒。
4. 单问默认截止 4 秒，控制操作默认 30 秒。时间从入队起算，超时使用 AbortSignal 并停止新批次。同步阻塞返回时仍按总耗时判超时。客户端取消不能保证远端停止，不能自动重试。已派发批次保留全部结果，超时、传输失败、拒绝、漏召、越权、部分覆盖、异常格式、撤权失败或资源硬限均停止继续升压。P95 超限在当轮结束时停止，未跑的档不算通过。
5. `ok` 仅说明当前计划完成，`fullMatrix` 要求双域全规模热态矩阵通过，`complete24h` 还要求连续完成 86,400 秒的计划。另查冷启动证据、资源、读写行、费用、召回质量和双部署一致性。运行器不能独立证明传入的对象映射或金标正确。

## 接入合同

适配器接收 `{op,domain,user,index,size,phase,signal}`。域为 `personal` 或 `org`，用户从 0 起，size 为该域单对象的段数。适配器须绑定隔离环境及固定合成语料，将 signal 传给实际请求。返回对象不得包含需要写入测试记录的正文、凭据或真实标识。驱动只记录计数、数值和分类错误。任何操作均可用 `overLimit:true` 触发资源硬停，资源数据由部署侧监控。

| 操作 | 适配器责任和返回 |
|---|---|
| verify | 验证对象、租户、语料版本及索引就绪，从权威库实际读取数量，返回 `{ok:true,count}`。 |
| query | 按冻结序号独立求金标，核验返回项、范围与版本。必须返回布尔 `found`、`partial`，拒绝时设 `denied:true`，越权时设 `forbidden:true`。可提供 `cold`、`serviceMs` 和 `cpuMs`。查询阶段为 first、hot 或 soak。 |
| revoke | 用独立探针先验证可见，个人删除、组织撤权后确认原证据不可用，然后恢复并复读。返回 `{before:true,denied:true,restored:true,forbidden:false}` 才通过。超时或异常中断后的清理由适配器负责。 |
| write / rebuild | 稳定性阶段在查询批次启动的同时执行等量替换写入或索引重建，核对版本及可用水位后返回 `{ok:true}`。应使用与查询不冲突的独立素材，保留服务侧实际并发证据。 |

运行器不向适配器发送用户正文。不能把请求中的 size 原样当作实测数量，也不能把非空命中直接算正确。适配器需保证 50 个身份映射唯一，且同一组织内 ACL 不串用。

## 稳定性与证据

设置 `soakSeconds:86400` 显式启动一天稳定性阶段。默认每 60 秒一次固定时隙，单调时钟锚定首个时隙。每个时隙分别向两个域发送最高并发档，同时启动后台操作，并在各自批次后验证撤权。第一轮及其后每小时重建，其他轮次写入，用户按时隙轮换。完整规模每天 1,440 个时隙、144,000 次前台查询，另有后台、撤权及准备流量，需预估费用。此时序属于定时突发，未模拟随机用户到达。错过时隙、时隙超时、任务失败、主动中断或时长不足均不能通过。中断后重新完整运行，不能拼接两次短运行。

每行均需持久化。JSONL 单文件仅保存一次 `runLoad` 的 emit 数据，多个档位分文件。运行器依次输出 setup、控制结果、first、hot、可选 soak 与 heartbeat、end。每个热态和首问记录都保留逐问耗时，稳定性正常批次保留分位数和最大值。故障批次保留耗时。复核器检查逐库数目、控制步骤顺序、热态 P95 重算、时隙完整性与实际持续时间。进程被杀而缺失 end 会失败。它检查记录内部一致性，不能替代服务侧日志或防止伪造。

在 server 目录运行 Node 24。以下测试只运行模拟回调，覆盖 1 秒短循环与主动中断一天计划。最后两行用于检查实际适配器生成的单档完整证据。

```bash
node --test --test-isolation=none --test-reporter=tap test/mrag-scale/load.test.mjs
node test/mrag-scale/load-check.mjs --full "$MATRIX_JSONL"
node test/mrag-scale/load-check.mjs --soak "$SOAK_JSONL"
```

已准备对象的适配器可按下面的方式接入。每次使用新文件，避免混入旧档。

```js
import { appendFileSync, closeSync, openSync } from "node:fs";
import { runLoad } from "./load.mjs";

export async function measurePrepared(call, file, stage, soakSeconds = 0) {
  const fd = openSync(file, "wx", 0o600);
  try {
    const result = await runLoad({
      call, stage, soakSeconds,
      emit: row => appendFileSync(fd, JSON.stringify(row) + "\n"),
    });
    if (!result.ok) process.exitCode = 1;
    return result;
  } finally {
    closeSync(fd);
  }
}
```

## 先划清边界：Kafka 保证的不是“物理上只发一次”

网络重试、进程崩溃、Consumer Rebalance 都可能让消息被重新发送或重新处理。Kafka 所说的精确一次，通常指**在特定链路上，效果上不重、不漏**：生产端不因重试产生重复，事务内的多条写入要么全部可见、要么全部不可见，消费位点与处理结果一起提交。

它不等于业务天然只执行一次。只要处理结果写出 Kafka，写 MySQL、调支付接口、发短信，就必须另外做幂等。

## 幂等生产者：管住单个会话内的重试

开启 `enable.idempotence=true` 后，Producer 会获得一个 ProducerId（PID），并给每个分区的批次维护递增的 sequence。Broker 按 `<PID, 分区>` 校验序号：重试的旧批次直接承认成功但不重复追加，序号跳跃则报 `OutOfOrderSequenceException`。

```properties
enable.idempotence=true
acks=all
retries=2147483647
max.in.flight.requests.per.connection=5
```

后三项不是可选项。幂等开启时，`acks` 必须为 `all`，必须允许重试，每连接在途请求不能超过 5 个，否则客户端启动就会报配置错误。Kafka 3.0 起幂等默认为开启，但内部服务仍建议显式写全，避免私有化环境沿用老客户端默认值。

它的边界要记清：**只保单个 Producer 会话、单个分区**。进程重启后 PID 变化，应用自己构造两条相同业务消息也会被当成两条新消息；它更不保证跨分区原子写入。

## 事务与 `read_committed`：让一批写入要么全可见，要么全不可见

事务由稳定的 `transactional.id` 标识，典型流程是 `initTransactions`、`beginTransaction`、发送消息、`commitTransaction` 或 `abortTransaction`。Coordinator 把事务状态记入 `__transaction_state`，并在相关分区写入提交或中止标记。

消费者设置 `isolation.level=read_committed` 后，可见位置不再只看 High Watermark，还要看 **LSO（Last Stable Offset）**。LSO 位于第一个未完成事务的起始位置；没有未决事务时接近 LEO。因此，一个长时间不提交的事务会挡住其后已提交数据的消费。

真正有用的是 `sendOffsetsToTransaction`：在“读取 A、处理、写入 B”的作业中，把输出消息和 A 的消费位点放进同一个事务。崩溃恢复时，未提交事务的输出不可见，位点也不会前进；已提交事务的输出与位点一致。这就是 Kafka 能支持端到端精确一次的核心机制，而不是 `read_committed` 自行去重。

### 端到端精确一次成立的前提

- 链路最好是 **Kafka → 处理 → Kafka**，输出和输入位点都能纳入同一事务。
- 源头若在外部系统，Kafka 无法保证“读外部系统并写 Kafka”只发生一次，需要源端幂等或可恢复位点。
- 汇入 MySQL、Elasticsearch 或第三方 HTTP 时，Kafka 事务管不到这些系统，必须用唯一键、去重表或对账补偿。
- 事务不跨集群，也不是全局分布式事务；不同消费者看到事务结果的时间可以先后不同。

## 常见问题与取舍

| 问题 | 现象 | 判断与处理 |
|---|---|---|
| 以为幂等能去业务重 | 同一 `order_id` 出现多条消息 | 幂等只识别 Producer 重试；按业务键建唯一约束 |
| 以为 `read_committed` 会去重 | 已提交消息仍被重复处理 | 它只过滤未提交和已中止数据，重复消费仍要下游幂等 |
| 先提交位点再处理 | 崩溃后漏处理 | 位点必须后于处理结果提交，或与输出同事务提交 |
| 长事务阻塞消费 | Lag 突增但 Broker 写入正常 | 比较 LSO 与 LEO，检查未完成事务和 `transaction.timeout.ms` |
| 事务 ID 漂移 | 旧实例报 `ProducerFencedException` | 同 ID 会 fence 旧 epoch；保证稳定命名且同一时刻单写者 |

事务还要付性能账：每次提交有协调器 RPC、分区登记和控制消息开销，未完成事务还会影响 LSO。普通埋点、指标、日志若允许至少一次加下游去重，通常比全链路事务更划算。Kafka Streams 作业可按版本选择 `processing.guarantee`，新版本优先评估 `exactly_once_beta`，以减少事务协调开销。

## 在青岚的实践

### 选型与参数约定

李思财务主管定的原则很直接：对账链路宁可多查一次，不能重复入账。因此订单、支付、结算相关 Topic 走事务；林夏产品负责人评审后，埋点和运营指标仍走至少一次加唯一键，不为精确一次牺牲吞吐。

研发基线由陈澄负责，陆明封装进内部 Producer SDK：

```properties
# 交易域生产者
enable.idempotence=true
acks=all
retries=2147483647
max.in.flight.requests.per.connection=5
transactional.id=qianlan-{service}-{region}-{shard}
transaction.timeout.ms=120000

# 交易域消费者
isolation.level=read_committed
enable.auto.commit=false
```

`shard` 按输入分区稳定映射，发布时先停旧实例、再起新实例，禁止两个进程同时持有同一事务 ID。消费位点只通过 `sendOffsetsToTransaction(offsets, group.id)` 提交，异常分支必须 `abortTransaction`，不允许捕获异常后继续提交。

非事务链路落 MySQL 时，统一建 `uk_biz(biz_key, event_type)`，去重记录保留 7 天，覆盖内部规定的最大重放窗口 72 小时。上次在 3 Broker、副本因子 3、消息 1KB 的压测中，幂等生产约 8.5 万条/秒，事务生产约 5.6 万条/秒，端到端 p99 从 180ms 升到 420ms，这也是埋点链路不强制事务的原因。

### 踩过的三个坑

1. **把批量攒成五分钟大事务。** 曾有结算作业每 5 分钟提交一次，并将超时配到 600000ms。一次 Coordinator 抖动导致事务中止重试，`read_committed` 消费延迟从约 200 条涨到 180 万条。现约定单事务最多 500 条或 2 秒，超时统一不超过 120000ms。
2. **事务 ID 使用随机 UUID。** 每次重启都是新身份，旧事务残留和实例漂移时的 fence 异常很难对应。现在交付经理叶航会在私有化环境核对 ID 命名、Broker 的 `transaction.max.timeout.ms` 及客户端版本，缺任何一项都不放行。
3. **把可见性当成业务去重。** 有次消费者重复拉取已提交消息，结算表多出一笔记录。之后所有写库消费者都要求“业务唯一键 + 本地事务记录处理位点”，Kafka 事务只用于 Kafka 到 Kafka 的闭环。

### 验收与监控

每个交易作业上线前要做两次 `kill -9`：一次在 `commitTransaction` 前，一次在提交后。恢复后检查输出 Topic 没有中止事务的数据，同一输入位点重放不会产生第二笔业务记录。

赵欣运营主管接的告警包括：LSO 落后 LEO 超过 1000 条且持续 5 分钟、事务中止率超过 1%、事务提交 p99 超过 500ms。告警附带 `transactional.id`、Coordinator 和所属 Consumer Group，避免只报一个“消费延迟”就让值班同学从头抓起。

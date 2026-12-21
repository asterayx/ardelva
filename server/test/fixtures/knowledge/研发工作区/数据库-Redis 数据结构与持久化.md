## 先选数据结构：按访问模式，而不是按“像不像对象”

Redis 的 key 是二进制安全的字符串，value 的类型决定可用命令、内存编码和阻塞风险。所有类型都先放在内存里；持久化解决的是重启恢复，不解决容量上限。

| 类型 | 常用命令 | 合适场景 | 选择前先确认 |
|---|---|---|---|
| String | `GET/SET`、`INCR`、`SET NX PX` | 配置、序列化对象、计数器、锁的值 | 单值建议不超过 1 MB；`INCR` 只保证单命令原子，不等于业务事务 |
| Hash | `HSET`、`HGET`、`HGETALL` | 字段较少、经常整体读写的对象，如用户偏好 | 字段少时编码紧凑；字段多后内存和 `HGETALL` 成本上升，不能按字段设 TTL 的版本要拆 key |
| List | `LPUSH`、`LRANGE`、`BRPOP` | 最新 N 条、简单任务队列 | 下标访问和中间插入不擅长；没有消费组、ack 和死信机制 |
| Set | `SADD`、`SISMEMBER`、`SINTER` | 标签、去重、共同关注、抽奖去重 | 判断成员很快，但 `SMEMBERS`、大集合求交会阻塞 |
| ZSet | `ZADD`、`ZREVRANGE`、`ZREMRANGEBYSCORE` | 排行榜、按时间排序、延时任务、滑动窗口限流 | score 是双精度浮点数，不要存高精度金额；同分按 member 字典序返回 |
| Stream | `XADD`、`XREADGROUP`、`XACK` | 需要消费组、进度和待确认列表的短保留消息流 | 消息进入消费组 PEL 后要显式 `XACK`；`XACK` 不删除消息，仍需 `XDEL` 或裁剪 |

List 做可靠任务队列时，可让消费者用 `BLMOVE` 原子地把任务移到 processing 列表，处理成功再删除；消费者崩溃则需另一套扫描和重试逻辑。Stream 更适合多消费者，但要持续处理 PEL：用 `XPENDING` 查看积压，6.2 及以上可用 `XAUTOCLAIM` 把空闲过久的消息交给其他消费者。

几个共同机制值得先记牢：

- 过期删除结合惰性删除和定期抽查，所以“TTL 到点”不保证那一刻立即释放内存。
- 达到 `maxmemory` 后行为由淘汰策略决定：纯缓存可用 `allkeys-lru` 或 `allkeys-lfu`；数据不允许被删时用 `noeviction`，写入会报 OOM，因此必须提前告警。
- 命令执行仍是串行的。`KEYS`、大范围 `LRANGE`、`HGETALL`、`SMEMBERS` 和同步删除大 key，都可能让其他请求一起等待。

## 持久化：RDB 是快照，AOF 是命令日志

RDB 在满足保存点时 fork 子进程，把当前数据写入临时文件再改名替换旧文件。父进程继续服务，子进程依赖写时复制。优点是文件紧凑、恢复快、适合复制到异地；代价是两次快照之间可能丢数据，而且内存越大、写越频繁，fork 停顿和复制页的内存开销越明显。

AOF 追加记录写命令，恢复时重放。`appendfsync` 有三档：

- `always`：每条写命令后同步落盘，丢失窗口最小，但延迟取决于磁盘，必须实测。
- `everysec`：后台每秒同步一次，通常把丢失窗口控制在约 1 秒，是多数业务的折中。
- `no`：交给操作系统决定，性能较好，但故障时丢失量不可控。

AOF 会增长，`BGREWRITEAOF` 通过 fork 生成紧凑版本。开启 `aof-use-rdb-preamble yes` 后，重写文件先放 RDB 格式的数据，再接增量命令，兼顾文件体积和恢复速度。RDB 与 AOF 同时开启时，实例优先按 AOF 恢复，因为它通常更完整。

```conf
save 3600 1
save 300 100
save 60 10000
appendonly yes
appendfsync everysec
aof-use-rdb-preamble yes

# 纯缓存实例才使用淘汰；业务数据实例应为 noeviction
maxmemory 4gb
maxmemory-policy allkeys-lru
```

持久化不等于高可用，也不等于备份。主从复制默认异步，故障切换仍可能丢失已确认的写入；误删命令也会被 AOF 忠实记录。重要 RDB 文件应另存异地，并定期做恢复演练。

## 常见问题与取舍

**大 key 与阻塞。** 建议同时盯元素数量和字节数，而不是只看内存总量。线上遍历改用 `SCAN`、`HSCAN`、`SSCAN`、`ZSCAN`，例如 `SCAN 0 COUNT 200`；删除大 key 优先 `UNLINK`，让内存在后台释放。关注 `slowlog`、`used_memory_rss`、`mem_fragmentation_ratio`，以及 `rdb_last_bgsave_status`、`aof_last_write_status`。碎片率长期明显高于 1.5 时，要结合分配器和重启/碎片整理策略评估，不能只扩容掩盖。

**缓存一致性。** 常见 Cache Aside 顺序是“更新数据库，再删除缓存”，它仍不能保证强一致。读请求可能在删除和下次重建之间读到旧值，所以最终一致要靠短 TTL、重试和以数据库为准的对账。空值可缓存 30～60 秒防穿透；热点 key 重建可加互斥锁，TTL 增加随机抖动防雪崩。订单金额、库存扣减不能只依赖缓存删除顺序。

**锁、事务和消息。** 分布式锁至少要用随机 token、`NX`、`PX`，释放前用 Lua 比对 token，并考虑自动续期；主从切换仍可能丢锁，因此不适合替代数据库扣款。`MULTI/EXEC` 没有执行期回滚，复杂判断应放进 Lua 并控制脚本耗时。消息方面，List 适合简单队列，Stream 适合短保留和消费组；需要长期保留、任意回放和成熟运维时，仍应选择公司现有的专业消息队列。

## 在青岚的实践

### 选型与参数约定

缓存实例和业务数据实例分开部署。缓存实例单节点 `maxmemory 4gb`、`allkeys-lru`；会话、计数、排行榜等业务实例用 `noeviction`，开启 AOF `everysec` 和混合重写，RDB 每天另存一份并保留 7 天。Linux 主机按研发负责人陈澄的要求开启内存 overcommit，避免 bgsave 因 fork 失败而静默退化。

| 场景 | 青岚约定 |
|---|---|
| 登录态、配置、短文本 | String，必须带 TTL；单值超过 100 KB 走评审 |
| 用户资料 | 字段不超过 20 个用 Hash，超过则按模块拆 key |
| 简单异步任务 | List + processing 列表；需要 ack、多消费者和重试时升级 Stream 或 RabbitMQ |
| 标签、去重 | Set；排行榜、延时任务用 ZSet，延时精度按 1 秒设计 |
| 站内通知等短保留消息 | Stream，`MAXLEN ~ 100000`，保留目标 72 小时 |

统一告警阈值：String 超过 1 MB，或 Hash/List/Set/ZSet 超过 5000 个元素，记为大 key；慢查询阈值 `slowlog-log-slower-than 10000`（10 ms），`slowlog-max-len 128`。禁止线上 `KEYS`，大 key 删除使用 `UNLINK`。

### 踩过的坑与现在的检查项

- 活动排行榜最初由齐舟在移动端每次下拉执行 `ZREVRANGE 0 -1`，20 万条数据叠加高峰流量，p99 曾到 180 ms。现在只取前 50 名，客户端本地缓存 5 秒，榜单按日拆 key，TTL 设为 25 小时。
- 陆明曾把画像字段全部塞进一个 Hash，`HGETALL` 与 bgsave 叠加后内存 RSS 持续升高。现在按模块拆分，发布前检查 key 大小，下线时异步删除，而不是直接 `DEL`。
- 一次主从切换曾因只保留较稀疏的 RDB 丢失约 4 分钟计数，财务主管李思对账发现差额 1280 元。关键计数现改为 AOF `everysec`，但数据库仍是唯一账本；交付经理叶航把“恢复演练”加入每个季度检查，包含备份恢复、AOF 重放和主从切换后的数据核对。

## 原理与关键概念

### BGTaskScheduler：可延后的机会，不是闹钟

`BGTaskScheduler`（iOS 13+）让 App 申请两类后台机会：`BGAppRefreshTaskRequest` 适合短同步，`BGProcessingTaskRequest` 适合可延后、可拆分的处理。接入分三步：

1. 在 `Info.plist` 的 `BGTaskSchedulerPermittedIdentifiers` 中声明 identifier；同时使用两类任务时，`UIBackgroundModes` 需包含 `fetch`、`processing`。
2. 在启动流程尽早注册，同一 identifier 只能注册一次；注册方法不能被重复调用。
3. 在进入后台、任务执行结束后幂等提交下一次请求。

```swift
let request = BGProcessingTaskRequest(
    identifier: "com.qinglan.fieldsync.process"
)
request.earliestBeginDate = Date().addingTimeInterval(30 * 60)
request.requiresNetworkConnectivity = true
request.requiresExternalPower = true
try? BGTaskScheduler.shared.submit(request)
```

`earliestBeginDate` 只是“不早于”，不是触发时间。电量、网络、充电状态和用户使用习惯都会影响调度，延后数十分钟甚至数小时都正常。刷新任务按数十秒内完成设计；处理任务可获得更长机会，但仍可能随时到期。必须实现 `expirationHandler`，到期时停止新工作，并如实调用 `setTaskCompleted(success:)`。用户上滑杀掉 App、设备重启后，不能假定待执行请求仍有效，启动时应补调度。

### 后台上传：长传输交给 `URLSession`

需要在 App 挂起甚至被终止后继续的上传，优先使用带 identifier 的 background `URLSession`，由系统守护传输。App 因传输事件被唤醒时，会收到 `application(_:handleEventsForBackgroundURLSession:completionHandler:)`，必须保存该 closure，并在后台 Session 的事件处理完成后调用，否则唤醒生命周期无法正常收尾。

它与 `BGProcessingTask` 的分工应明确：Session 负责字节传输，处理任务负责生成清单、聚合本地数据、清理临时文件。不要在后台任务里用普通 Session 传大文件，App 一挂起就可能中断。

### APNs 与静默推送：唤醒提示，不是消息队列

设备 token 应在每次注册成功后上传服务端，并区分 sandbox 与 production；收到 `Unregistered` 等状态要清理失效 token。单条 payload 上限为 4KB，业务上只应放版本号、游标等少量字段。

静默推送使用 `content-available: 1`，通常配合：

```text
apns-push-type: background
apns-priority: 5
apns-topic: com.qinglan.fieldapp
```

它只能争取一次短暂后台运行，按约 30 秒设计，不能做大文件上传。系统可能合并、节流或延迟投递，离线、低电量模式、关闭后台刷新、用户强制退出 App 都会降低到达概率。因此静默推送适合说“可能有新数据，来按游标拉一次”，不适合保证“第 17 号事件必定执行一次”。

## 常见问题与取舍

| 需求 | 首选方案 | 判断标准 |
|---|---|---|
| 大文件、断网续传上传 | background `URLSession` | App 挂起后传输是否仍须继续 |
| 清理、聚合、生成上传清单 | `BGProcessingTask` | 是否可延后、可拆分、可限定网络与电源 |
| 提示拉取新数据 | 静默推送 + 游标同步 | 是否能容忍丢失、合并和延迟 |
| 准时、必达、影响交付承诺 | 前台同步或可见通知，加服务端兜底 | 后台通道是否根本不满足要求 |

高频故障通常是：identifier 未声明导致提交失败；把 `earliestBeginDate` 当定时器；忘记处理到期回调；后台 Session 的 completion handler 不成对；把静默推送当可靠队列。测试不能只看模拟器，至少覆盖锁屏、低电量、断网恢复、上滑杀进程和重启。lldb 可调用 `BGTaskScheduler` 的私有调试接口模拟启动与到期，但仅用于定位问题，验收仍以真机为准。

取舍核心是实时性、电量和复杂度。越追求后台“近实时”，越容易增加不可复现问题；可见通知能触达用户，但会打扰，且不代表业务数据已同步完成。

## 在青岚的实践

### 选型与参数

齐舟维护移动端约定，陆明维护推送网关，陈澄负责评审变更：

| 项目 | 内部约定 |
|---|---|
| 刷新任务 | `com.qinglan.fieldsync.refresh`，`earliestBeginDate` 设为 15 分钟后，仅作为下界 |
| 处理任务 | `com.qinglan.fieldsync.process`，30 分钟后，要求网络且接外部电源；只做聚合、建清单、清理 7 天前临时文件 |
| 上传 | background `URLSession`；图片长边压到 1600px，单包不超过 30MB；失败按 30 秒、2 分钟、10 分钟退避，最多 5 次，之后等前台 |
| 推送 | 只放 `syncVersion` 和 `cursor`，payload 控制在 1KB 内；静默推送用 `background`、优先级 5；同设备同游标在 60 秒内合并 |
| 兜底 | 每次前台激活和后台刷新都按游标拉取；服务端保留 7 天，端上按游标幂等 |
| 到期保护 | 处理任务预留最后 5 秒停止新分片；后台 Session 的完成 closure 必须成对调用 |

静默推送不计入同步时延 SLA。关键现场数据只承诺“打开 App 后一致，后台尽力同步”，这一句由林夏写入产品方案，叶航同步到交付材料。

### 踩过的坑与检查项

早期曾把处理任务当成 5 分钟定时上传，实测 P95 调度延迟达到 47 分钟，钟言对接的客户因此误以为现场单据丢失。后来把传输移交 background Session，并删除方案中的“后台近实时”表述。

另两类问题也很典型：注册逻辑被放进可重复调用的初始化方法，Debug 下触发重复注册崩溃；静默推送曾使用高优先级并短时间连发，部分机型唤醒不稳定。现在启动时自检 identifier 声明与注册结果，陆明在网关侧合并游标、降级优先级，端上保留前台拉取兜底。

每次相关版本发布前，齐舟按上述五种真机场景回归，并记录 P95 调度延迟、到期未完成率、上传最终成功率和 token 失效率；任一指标异常都先检查任务是否真正完成、Session 完成链路是否闭合，而不是直接增加推送频率。

## 原理与关键概念

JavaScriptCore（JSC）是 WebKit 的 JavaScript 引擎。App 嵌入它，通常不是为了显示网页，而是把优惠券规则、表达式计算等可版本化逻辑放进原生进程执行。以下以 iOS 的 `JavaScriptCore.framework` 为例，Android 或跨端方案还需单独确认引擎版本与线程模型。

核心对象有三个：

- `JSVirtualMachine`：管理一组上下文共享的堆和执行资源。需要显式控制生命周期、替换整组规则时应创建并持有它。
- `JSContext`：JavaScript 执行环境，持有全局对象，负责求值、注入原生函数和读取全局变量。
- `JSValue`：任意 JavaScript 值的引用，可转换成原生值，也可保存函数并通过 `callWithArguments:` 调用。

一个最小接入如下：

```objective-c
JSVirtualMachine *vm = [[JSVirtualMachine alloc] init];
JSContext *ctx = [JSContext contextWithVirtualMachine:vm];

ctx[@"ruleVersion"] = @"2025.03.18";
__weak typeof(self) weakSelf = self;
ctx[@"nativeLog"] = ^(NSString *message) {
    [weakSelf.logger info:message];
};

ctx.exceptionHandler = ^(JSContext *c, JSValue *e) {
    [weakSelf.reporter reportStack:e[@"stack"].toString
                           version:c[@"ruleVersion"].toString];
    c.exception = nil;
};

JSValue *fn = [ctx evaluateScript:
    @"(function(order) { return Rule.match(order); })"];
JSValue *result = [fn callWithArguments:@[orderJSON]];
if (ctx.exception || result.isUndefined) {
    // 使用包内规则兜底
}
```

`evaluateScript:` 返回最后一个表达式的值；重复执行时应缓存函数，而不是反复拼接并求值整段脚本。注入 Block 是最直接的桥接方式。复杂对象可遵守 `JSExport` 协议，并用 `JSExportAs` 固定导出名，避免 Objective-C 选择器与 JavaScript 方法名的转换规则造成歧义；不要把整个 Service 无差别暴露给脚本。

值转换建议显式完成：

| JavaScript 类型 | 常用读取方式 | 注意事项 |
|---|---|---|
| number、boolean | `NSNumber`、`toDouble`、`toBool` | number 是双精度，长整型、金额不能随意丢进去 |
| string | `NSString`、`toString` | 日期统一使用毫秒时间戳，不依赖 `Date` 解析 |
| Array、Object | `toArray`、`toDictionary` | 元素可能仍是 `JSValue`，需逐层检查 |
| null、undefined | `isNull`、`isUndefined` | 分别处理，不要统一当作业务上的“空” |
| function | `JSValue` 或注入 Block | 原生长周期持有时使用 `JSManagedValue`，并检查保留环 |

## 异常、线程与性能

JavaScript 异常不会自动变成 Objective-C 异常。每次求值或调用后，应同时检查返回值和 `context.exception`；在 `exceptionHandler` 中记录 `stack`、`line`、`column`，处理后清空异常，避免旧异常污染下一次判断。原生 Block 中的 `NSException` 不能依赖 JavaScript 的 `try/catch` 捕获，应在本地 `@try/@catch`，再返回 `{ok:false, code, message}` 之类的错误对象。

性能要拆成三段测量：脚本编译、函数执行、原生桥往返。统一使用真机 Release 包，连续执行至少 1000 次，比较平均值和 P95。iOS App 内嵌环境不能假定拥有与 Safari 相同的 JIT 条件，不能直接外推桌面端或 Node.js 的基准。

常见优化按收益排序：

1. 同一 `JSContext` 不并发求值，固定到独立串行队列；只把最终结果切回主线程。
2. 启动时加载并缓存函数，禁用运行时拼脚本和无必要的 `eval`。
3. 桥接接口批量传输。循环中逐条调用原生，容易让转换和调用开销超过计算本身。
4. 大脚本拆包、按需加载；不要在主线程解析数百 KB 的规则。
5. 检查 `JSContext`、Block、`JSValue` 的持有关系。Block 捕获 `self`、原生对象又长期持有回调，是典型保留环。

## 常见问题与选型取舍

| 对比项 | 嵌入 JavaScriptCore | WKWebView |
|---|---|---|
| 能力范围 | 只有 JS 执行，无 DOM、CSS、布局和渲染 | 完整 Web 页面与 Web API |
| 运行位置 | 在 App 进程内，可直接调用注入的原生能力 | 通常在独立 Web 内容进程，交互多为异步消息 |
| 适合场景 | 规则、表达式、轻量状态机、可配置计算 | 活动页面、复杂排版、动画、现有 H5 |
| 崩溃与安全边界 | 注入对象的原生问题可直接影响 App | 内容隔离更强，但 Bridge 仍可能暴露高权限 |
| 调试 | 更依赖自建日志、堆栈和版本上报 | 可配合 Safari Web Inspector 等成熟工具 |

选型判断可以很直接：需要 DOM 或渲染，选 WKWebView；只需要纯逻辑，且脚本有版本校验、本地兜底和明确性能预算，才考虑 JSC。不要为了“热更新”把任意未校验代码下发到客户端。脚本应带版本、签名或摘要、最低引擎版本和回退包。

另外有三类问题应提前约定：金额使用整数分，避免 `0.1 + 0.2` 类误差；跨语言接口只传 JSON 可表达的值；异常上报必须包含脚本版本和脱敏输入，否则线上堆栈很难定位到具体规则。

## 在青岚的实践

青岚的“岚集市”App 只把优惠券互斥、运费阶梯这类纯逻辑交给 JSC；商品详情和活动页面仍使用 WKWebView。陈澄规定的判断线是：无 DOM、可批量计算、失败后能执行包内规则，才进入 JSC。林夏对应要求降级时返回默认优惠，而不是白屏或阻断下单。

齐舟封装的 `RuleEngine` 使用独立串行队列，显式持有 VM；每个规则版本对应一组 VM 和 Context，热更新时整组替换。内部预算为：规则包 gzip 后不超过 128 KB，iPhone 12、Release 环境冷启动初始化 P95 不超过 120 ms，单次规则计算 P95 不超过 15 ms，常驻内存不超过 24 MB；任一项持续超标就回退内置版本。

接口约定也很具体：金额传整数分字符串，日期传毫秒时间戳，单次计算最多三次原生桥调用，超过就改批量接口。原生桥不向外抛 `NSException`，统一返回错误对象。异常上报保留规则版本、堆栈前 4 KB 和脱敏输入。陆明负责后端签名与下发，移动端校验 SHA-256 和最低引擎版本，失败使用包内脚本。赵欣运营只修改参数，叶航按 5%、25%、100% 灰度；脚本异常率超过 0.5% 或出现相关崩溃立即回滚。

踩过的坑主要有四次。早期 Block 捕获 `self`，Context 与 Service 形成保留环，一次灰度两小时内存上涨约 38 MB；改为弱引用、用 `JSManagedValue` 管理长期回调，并在替换版本时主动置空后恢复。另一次把 420 KB 未压缩脚本放到主线程求值，启动卡顿约 210 ms，拆包并迁移到串行队列后才达标。对账曾直接用 JS number 计算金额，李思发现分笔差异后，全部改为整数分字符串。最深的教训是曾以为 JavaScript 的 `try/catch` 能兜住原生异常，结果线上错误没有上报；现在所有桥接口都先捕获原生异常，再返回结构化错误。

## 先分清“拥有数据”和“使用数据”

SwiftUI 的视图是结构体，会频繁重建；状态管理要解决的是：重建之后数据还在不在、由谁修改、修改后哪些视图需要刷新。判断时先问三个问题：这份数据由哪个视图拥有？哪些子视图需要读或写？修改后是局部刷新，还是整页刷新？

数据流应保持单向：**状态自上而下传递，事件自下而上回传**。子视图可以接收值或 Binding，也可以通过回调表达“用户点了保存”，但不应绕过层级直接修改任意全局对象。`body` 只负责描述界面，不负责发请求、写文件或反复改状态；这些副作用放到按钮事件、`.task` 或模型方法中。

## 四类工具的分工

### `@State`：视图私有的本地状态

`@State` 适合输入框内容、展开状态、当前选中项等只属于当前视图的数据。它在视图身份不变时跨重建保留，建议声明为 `private`。`$keyword` 是投影值，即一个可读写的 Binding。

```swift
struct SearchView: View {
    @State private var keyword = ""
    @State private var onlyVip = false

    var body: some View {
        TextField("搜索客户", text: $keyword)
        FilterToggle(isOn: $onlyVip)
    }
}

struct FilterToggle: View {
    @Binding var isOn: Bool
    var body: some View {
        Toggle("仅看大客户", isOn: $isOn)
    }
}
```

要注意，`@State` 的初始值只在首次创建该状态时生效。父视图后来传入新参数，不会自动覆盖已经存在的 `@State`。如果外部参数必须同步进来，应显式在 `.task` 或 `.onChange` 中处理，或者把状态上移；不要靠不断修改初始化表达式解决。

### `@Binding`：不拥有数据，只持有读写通道

`@Binding` 适合父子视图共享一个简单值。它没有第二份存储，子视图读写的是上游同一份状态，因此不会造成“父视图一份、子视图一份”的数据不一致。复杂业务修改不要散落在多个 Binding 里，应收敛为父视图或模型中的明确操作。

### `@Observable`：让模型本身可被观察

iOS 17、macOS 14 引入的 Observation 框架用 `@Observable` 替代大量 `ObservableObject + @Published` 样板代码。它修饰类，不修饰结构体；视图通常用 `@State` 拥有模型，需要字段级双向绑定时，在子视图使用 `@Bindable`。

```swift
@Observable
final class SearchFilter {
    var keyword = ""
    var onlyVip = false
}

struct FilterPanel: View {
    @Bindable var filter: SearchFilter

    var body: some View {
        TextField("关键字", text: $filter.keyword)
        Toggle("仅看大客户", isOn: $filter.onlyVip)
    }
}
```

父视图写 `@State private var filter = SearchFilter()`，再传入 `FilterPanel(filter: filter)`。Observation 跟踪的是视图实际读取的属性，而不是模型任意属性变化都通知所有使用者。旧范式中，`@StateObject` 表示拥有可观察对象，`@ObservedObject` 表示使用上游对象；存量代码仍会遇到，但新代码不应再混用两套机制。

### 环境对象：只放真正跨层级的依赖

旧方式是 `ObservableObject` 搭配 `.environmentObject()` 和 `@EnvironmentObject`；新方式是 `@Observable` 搭配 `.environment(model)` 和 `@Environment(Model.self)`。环境适合登录会话、租户信息、只读配置等几乎所有页面都需要的依赖。

它属于隐式依赖：层级再深也能读取，但 Preview、测试和组件复用都必须补注入；未注入就读取可能在运行时崩溃。普通页面数据为了“少传几层参数”而塞进环境，会让数据流很难追踪。

## 常见问题与取舍

| 工具 | 适合 | 不适合 |
|---|---|---|
| `@State` | 当前视图私有、生命周期跟随视图的状态 | 多页面共享、需要独立测试的业务逻辑 |
| `@Binding` | 父子共享一个简单值或受控字段 | 跨无关页面传值、在子视图实现复杂业务 |
| `@Observable` | 多字段模型、带方法、需要细粒度观察 | 只想保存一个布尔值或字符串 |
| 环境 | 会话、配置等真正全局的依赖 | 普通列表、临时草稿、仅两个页面共享的数据 |

常见故障有五类：

1. **改了参数界面没变**：通常是把外部参数存进 `@State` 后没有同步。先确认状态是否应该上移；确实需要本地副本，再显式同步。
2. **引用对象属性变化不刷新**：旧代码里只用 `@State` 持有普通引用类，类内部属性变化不会自动通知。应改用可观察模型，而不是反复强制重建视图。
3. **出现“在视图更新中发布变化”警告**：多半是在 `body` 中直接改状态，形成更新循环。把修改移到事件或异步任务中。
4. **后台回调后界面不同步或触发线程检查**：模型修改统一回到主线程，异步请求优先用 `.task`，视图消失时随任务取消。
5. **列表删除后行状态错位**：不要用数组下标作 `ForEach` 的稳定身份，使用后端返回的不变 ID。

选型可按“影响范围”决定：只影响当前视图用 `@State`；父子共享用 Binding；多个兄弟视图共享且包含业务方法，就上移到最近共同父视图的 `@Observable` 模型；只有跨导航栈、几乎全局使用时才进入环境。

## 在青岚的实践

### 选型与代码约定

主 App 最低支持 iOS 16.0，因此陈澄定的基线是：**部署目标为 iOS 17 及以上的新模块统一使用 `@Observable`；仍需支持 iOS 16 的存量模块保留旧范式，但禁止新增 `@Published`。** 迁移按模块接触时顺带完成，不专门停业务做全量替换。

内部约定如下：

- 视图私有状态必须写 `@State private`，模型不在 `body` 中创建。
- 模型按职责命名为 `Store`、`Draft`、`Filter`；对外尽量 `private(set)`，修改收敛到模型方法，不在多个视图里直接改属性。
- 简单父子共享传 Binding；复杂模型显式传引用，需要双向字段绑定时才使用 `@Bindable`。
- 环境只允许放 `Session` 和 `AppConfiguration`，客户列表、编辑草稿、筛选条件不得进入环境。
- 模型修改统一在主线程进行；陆明负责的网络层通过主 actor 方法回写结果，不在后台线程直接改界面模型。
- 每个 Preview 必须注入可构造的假会话或假配置，交付经理叶航把“Preview 可一键启动”列入提测检查项。

### 页面状态与参数

列表页统一使用 `loading / content / empty / error` 四态，`pageSize` 为 20，搜索防抖 250 ms，请求超时 10 s，失败最多自动重试 2 次。非首屏刷新失败保留旧内容并显示轻提示，只有首屏且无缓存时才展示整页错误。提交按钮增加 `isSaving`，保存期间禁用重复点击，不能只依赖 300 ms 的点击间隔判断。

### 踩过的坑

齐舟曾在客户筛选页同时使用 `@State`、旧式 `@ObservedObject` 和 Binding 传递同一模型，输入后出现回跳；后来统一为 `@Observable + @State` 拥有模型、`@Bindable` 处理字段绑定。另一个问题是把会话加入环境后，Preview 忘记 `.environment(...)`，详情页直接崩溃；现在环境依赖必须在同一份 Preview 代码中可见。还有编辑页把网络返回直接写在 `body` 的条件分支里，触发状态更新循环；现要求请求只由 `.task` 或明确用户事件启动。最后，订单列表曾用下标作行身份，删除一行后展开状态错到下一行，已统一改为使用订单 ID。

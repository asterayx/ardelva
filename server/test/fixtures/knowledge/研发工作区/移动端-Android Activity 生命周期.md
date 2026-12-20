## 生命周期回调：先分清“可见”和“可交互”

Activity 不是简单地“创建—销毁”，而是有三层嵌套生命周期：`onCreate()` 到 `onDestroy()` 管理整个实例，`onStart()` 到 `onStop()` 管理是否可见，`onResume()` 到 `onPause()` 管理是否位于前台、能够接收输入。

典型后台切换顺序如下；返回前台时，若实例还在，会经过 `onRestart()`，而不是重新执行 `onCreate()`。

```text
onCreate → onStart → onResume
onPause → onSaveInstanceState → onStop → onDestroy（实例被销毁时）
返回：onRestart → onStart → onResume
```

| 回调 | 判断标准 | 适合放置的逻辑 |
|---|---|---|
| `onCreate()` | 实例创建，可收到恢复状态 | 初始化 ViewModel、恢复少量状态、设置内容视图 |
| `onStart()` / `onStop()` | 页面是否可见 | 可见性相关的观察、轻量资源绑定 |
| `onResume()` / `onPause()` | 页面是否位于前台 | 相机、麦克风、页面曝光等前后台敏感逻辑 |
| `onDestroy()` | 当前实例销毁 | 解除当前实例持有的引用；不要假定它一定会执行 |

有两个容易误判的点。第一，`onPause()` 不等于页面不可见：分屏、透明 Activity 或对话框样式页面都可能让页面暂停但仍可见。第二，系统不保证回调一定执行到 `onDestroy()`；页面进入 `onStop()` 后，实例和进程都可能被回收。因此，用户数据不能只在 `onDestroy()` 保存，耗时操作也不应放在 `onPause()`，否则会拖慢下一个页面进入前台。

## 配置变更与进程回收：两套恢复机制

### 配置变更通常销毁并重建 Activity

横竖屏、语言、字体缩放、深色模式、键盘可用状态等变化，默认会销毁当前 Activity 并重建。旧实例的成员变量、协程和监听器不能假定仍然有效；ViewModel 可以跨这次重建保留，因为它保存在独立的 `ViewModelStore` 中。

`onSaveInstanceState()` 适合保存少量、可序列化的瞬时 UI 状态，例如选中的 Tab、列表位置、尚未提交的短草稿。它不是数据库，也不适合保存 Bitmap、大 JSON 或完整列表。恢复时既可以从 `onCreate()` 的 `savedInstanceState` 读取，也可以依赖 `onRestoreInstanceState()`。

声明 `android:configChanges` 只是把部分变更交给 Activity 自处理，不会让布局、资源、深色模式等问题自动消失。除非页面有连续播放、相机预览等明确理由，否则默认重建通常比手工处理更稳。

### 进程回收会让 ViewModel 一起消失

系统优先回收空进程和后台缓存进程。用户从最近任务返回时，系统可能按任务栈重建 Activity，但原来的进程、静态变量和 ViewModel 都已不存在。此时能恢复页面，靠的是之前保存的实例状态以及 Room、DataStore、文件或服务端数据。

所以“旋转后数据还在”不能证明“进程被杀后数据还在”。ViewModel 解决配置变更，`SavedStateHandle` 和持久化存储共同覆盖进程恢复；两者不能互相替代。

## ViewModel 与状态保存的分工

建议按状态的生命周期选择位置，而不是全部塞进 ViewModel。

| 状态类型 | 推荐位置 | 配置变更 | 进程死亡 | 注意 |
|---|---|---|---|---|
| 网络数据、列表、加载状态 | ViewModel + Repository | 保留 | 需重新加载或读缓存 | 不持有 Activity/View |
| Tab、短草稿、筛选条件 | `SavedStateHandle` | 保留 | 可恢复 | 控制数量和体积 |
| 订单、工单等业务数据 | Room/DataStore/服务端 | 保留 | 保留 | 唯一副本不能只在内存 |
| Bitmap、大文件、长列表 | 文件或缓存，状态中只存键 | 间接保留 | 间接恢复 | 键要带版本，避免读到脏数据 |
| Toast、导航等一次性事件 | 事件流并带事件 ID | 不应重复消费 | 允许丢失非关键事件 | 避免观察者重建后重放 |

页面采集 UI 状态时，应绑定生命周期，避免后台更新视图；需要跨配置变更执行的任务则放入 `viewModelScope`。`viewModelScope` 会在 ViewModel 真正清理时取消，但进程被杀不会给它留出优雅收尾的时间。

```kotlin
class WorkViewModel(
    private val savedState: SavedStateHandle,
    private val repository: WorkRepository
) : ViewModel() {

    val uiState = repository.observeWork(
        savedState.get<String>("work_id")
    ).stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = WorkUiState.Loading
    )

    fun onQueryChange(value: String) {
        savedState["query"] = value.take(100)
    }
}
```

Activity 中可用 `repeatOnLifecycle(Lifecycle.State.STARTED)` 采集 `uiState`。`WhileSubscribed(5_000)` 中的 5 秒用于避免旋转等短暂重建立即取消上游任务，但它不是缓存时长，业务缓存策略仍应由 Repository 明确定义。

## 常见问题与取舍

1. **把 `onSaveInstanceState()` 当持久化。** 它可能很晚才执行，且保存内容受 Binder 事务缓冲限制。实务中把单页实例状态控制在几十 KB 内较稳妥；出现 `TransactionTooLargeException` 时，先检查是否传了图片、完整列表或深层嵌套 JSON，而不是扩大缓冲区幻想值。

2. **用 `configChanges` 解决所有旋转问题。** 短期少写恢复代码，长期容易漏掉深色模式、字体缩放和多窗口。判断标准是：如果自处理后仍需要重新测量、加载资源或调整布局，就应默认重建，而不是继续增加标志位。

3. **任务作用域选错。** 页面请求放在 `lifecycleScope` 中，旋转会取消；全局任务放在 ViewModel 却引用 Activity，又会泄漏旧实例。判断很简单：任务应跟随“本次页面实例”还是“本次业务页面”？前者用生命周期作用域，后者用 ViewModel/Repository。

4. **用“不保留活动”代替进程回收测试。** 该选项主要帮助暴露 Activity 状态恢复问题，但进程可能仍存活，ViewModel 不一定失效。完整验证应让应用进入后台，执行 `adb shell am kill com.qinglan.work`，再从最近任务返回，分别检查草稿、选中项、滚动位置和网络结果。

5. **所有事件都用普通 `StateFlow` 广播。** 页面重建后可能重复弹出同一个提示。关键操作应有业务幂等键；非关键一次性事件可使用事件 ID 或一次性流，并明确允许进程死亡后的丢失范围。

## 在青岚的实践

青岚科技移动端基线统一使用 Kotlin、Lifecycle 2.8.x、Activity 1.9.x，`minSdk 24`。陈澄规定的页面约束是：Activity 只处理窗口、导航和渲染；ViewModel 必须通过统一工厂注入 `SavedStateHandle`，禁止保存 Activity、View 或页面 Context。Repository 不返回生命周期对象，网络请求默认随 ViewModel 作用域管理。

状态体积采用内部预算：单页 `SavedStateHandle` 与 `onSaveInstanceState()` 合计不超过 **32KB**，单个 key 不超过 **4KB**。列表只保存筛选条件、位置和必要的 ID；超过预算时写入私有文件，状态中只保存文件键和版本号。林夏同时明确，金额、已选工单和超过 200 字的草稿属于关键状态，必须经 Repository 落盘或提交服务端，不能只依赖 Bundle。普通草稿防抖 **300ms**，离开页面时立即 flush。

采集约定也按资源类型区分：普通 UI 状态在 `STARTED` 采集；相机、麦克风和蓝牙扫描在 `RESUMED` 开启、`PAUSED` 释放。除播放器类页面外，不新增 `configChanges`；播放器自处理配置时必须附横竖屏、分屏和深色模式测试结果。

齐舟曾把约 3,000 条工单 JSON 放进实例状态，低端机旋转时出现 `TransactionTooLargeException`。整改后只保存筛选条件、位置和前 20 个 ID，详情按需加载。另一个坑是 ViewModel 为了方便弹窗持有 Activity，旋转后旧页面无法释放；现改为发送带 ID 的事件，由当前 Activity 渲染。还有页面在 `onPause()` 中序列化并压缩约 1.8MB JSON，主线程耗时达到 90–260ms，现已移入 Repository，且关键字段先落盘。

叶航已把以下检查加入交付清单：连续旋转 10 次、切换深色模式、将字体调到最大、进入分屏，以及后台执行 `am kill` 后返回。验收标准是关键草稿、金额和已选工单 **0 丢失**；Tab 和滚动位置允许降级恢复，但不能错位到另一条业务数据。任何线上 `TransactionTooLargeException` 都按 P1 处理，关键数据丢失或金额错乱按 P0 处理。

## 严格模式：先让编译器拒绝不确定的程序

TypeScript 的类型只在编译期存在，最终会被擦除；它采用的是**结构化类型系统**，只要对象结构兼容就允许赋值。因此，类型规范的第一目标不是“多写类型”，而是让非法数据尽早无法通过编译，并在系统边界补充运行时检查。

`strict` 是一组开关的集合，包含 `strictNullChecks`、`noImplicitAny`、`strictFunctionTypes`、`strictPropertyInitialization` 等，并非单一开关。新工程建议直接开启，并额外按需打开下面这些不属于 `strict` 的检查：

```jsonc
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true, // rows[0] 的类型成为 T | undefined
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "exactOptionalPropertyTypes": true // 新模块优先开启
  }
}
```

`noUncheckedIndexedAccess` 报错时，通常不是编译器“太严格”，而是数组确实可能为空。应先判断长度或处理 `undefined`，不要用 `rows[0]!` 掩盖问题。

`any` 会关闭检查，`unknown` 则要求先收窄再使用；外部输入优先用 `unknown`。`as` 和非空断言 `!` 只是向编译器作保证，本身不提供证明。确需暂时压制错误时，使用 `@ts-expect-error` 并写明原因：它比 `@ts-ignore` 多一层保护，问题消失后反而会报错，避免长期失效。

## 类型设计：把业务不变量写进类型

好的类型应排除非法状态，而不是单纯重复字段。例如，不要用 `isSubmitting`、`isAccepted`、`isRejected` 三个布尔值表示交付单，它们能组合出“同时提交且已拒绝”的无意义状态。可改用可辨识联合：

```ts
type DeliveryState =
  | { status: "draft" }
  | { status: "submitted"; submittedAt: string }
  | { status: "accepted"; acceptedAt: string; operator: string };
```

按 `status` 分支时，编译器就能收窄出对应字段；配合 `switch` 和 `never` 检查，还可以在新增状态后定位所有未处理分支。

对象形状优先用 `interface`，便于继承和声明合并；联合、映射及组合类型用 `type`。两者没有绝对优劣，同一模块不要反复迁移。`Partial<T>`、`Pick<T>` 等工具类型很有用，但 `Partial<T>` 会把必填字段变可选，不能直接冒充严谨的更新请求。

还要记住：类型不能校验网络响应、环境变量或配置文件。可在控制器、消息消费等边界用 Zod 等 schema 解析，再通过 `z.infer` 导出类型，避免“前端认为有字段，运行时却没有”。

## 错误处理：区分可恢复失败与意外异常

JavaScript 不会检查函数抛出什么异常，`catch` 变量也应按 `unknown` 对待。团队首先要统一两种机制的适用范围：

- **可预期、调用方能就地恢复的失败**：返回结果类型，例如 `{ ok: true; value: T } | { ok: false; error: AppError }`，适合参数校验、库存不足、重复提交。
- **真正意外或需要框架统一处理的失败**：抛出带稳定 `code` 的 `Error` 子类，适合数据库中断、深调用链中的基础设施故障。

不要让同一个函数有时返回 `null`、有时抛异常、有时返回 `Result`，调用方就只能靠阅读实现猜测。`catch` 中应通过 `instanceof` 或错误码收窄，禁止只记录日志后吞掉；保留原始错误作为 `cause`。Promise 必须 `await`、`return` 或显式处理拒绝，避免浮动 Promise。错误码用于程序判断并保持稳定，消息用于展示和排查；日志不应包含密钥、手机号或完整请求体。

## 模块组织与命名约定

模块组织的重点是依赖方向，而不是把文件拆得越细越好。可采用 `api → service → domain` 的单向依赖，数据库实现放在基础设施层，领域模型不反向依赖 HTTP 或 ORM。`shared` 只放无业务语义的通用能力，避免它逐渐成为另一个大杂烩。

循环依赖会造成初始化时拿到 `undefined`，可用 ESLint 的循环依赖规则，配合 `madge` 或 `dependency-cruiser` 在 CI 检查。`index.ts` 的集中再导出应克制，尤其不要让领域模块经由它反向引用。类型导入使用 `import type`，在开启 `isolatedModules` 或相关模块语法检查时尤其重要。业务文件建议维持在 150～300 行；超过 400 行先评估职责是否混杂，而不是机械按行数拆分。

命名上，变量和函数用 `camelCase`，类型、接口、类用 `PascalCase`，文件名统一为 `kebab-case`。布尔值使用 `isReady`、`hasPermission`、`canRetry` 等前缀；接口不加 `I` 前缀。领域词必须固定，“交付单”就统一使用 `delivery`，不要在同一链路混用 `order`、`ticket`。状态优先用字面量联合或 `as const` 对象，启用 `isolatedModules` 的工程应谨慎使用 `const enum`。

## 常见问题与取舍

| 现场 | 判断标准 | 推荐取舍 |
|---|---|---|
| 存量项目开启 `strict` | 是否有基线、分批计划和增量门禁 | 按目录分批开启；CI 拦截新增错误，不要求一次清零 |
| `any` 与 `unknown` | 是否已经完成运行时收窄 | 边界用 `unknown`；三方类型缺陷隔离在适配层，不扩散 `any` |
| `as` 与 `satisfies` | 是否既要检查，又要保留字面量推导 | 配置、路由表优先 `satisfies`；`as` 不代替校验 |
| 返回 `Result` 还是抛异常 | 调用方能否立即恢复 | 可恢复用 `Result`，意外故障抛异常，二者职责不混用 |
| 复杂泛型与条件类型 | 新同事能否在十分钟内理解错误信息 | 不能就简化；不要用类型体操炫技，也不要用 `any` 换编译速度 |

编译变慢时，先检查 `incremental`、项目引用、依赖版本和异常复杂的类型实例化，再考虑拆分工程。

## 在青岚的实践

青岚的“交付台”后端使用 Node.js 20 LTS、Fastify 和 TypeScript 5.x，模块解析采用 `NodeNext`；管理后台使用 Vite、React，模块解析采用 `Bundler`。仓库通过 pnpm workspace 管理，`typescript-eslint` 与 TypeScript 同步升级，Prettier 只负责格式。

研发负责人陈澄制定的公共配置开启 `strict`、`noUncheckedIndexedAccess` 和 `noImplicitOverride`；`exactOptionalPropertyTypes` 先在新模块开启。CI 依次执行 `tsc --noEmit`、ESLint 和单测，历史错误记录在基线文件中，PR 只允许减少、不允许增加。业务代码禁用显式 `any`；`!` 和 `@ts-expect-error` 必须附原因及 Issue，例如：`// @ts-expect-error 三方 SDK 漏标类型，见 PLAT-237`。

迁移中踩过几个具体坑：

1. 老订单模块直接打开 `strict`，一次出现 1,832 个错误。后端工程师陆明改为按 `model`、`service`、`api` 三批处理，迁移单独提 PR，六周清零，期间新增错误保持为零。
2. 产品负责人林夏要求增加“已验收但缺少验收时间”的校验，才发现原有三个布尔状态无法表达约束，随后统一改成上述可辨识联合。
3. 大客户经理钟言反馈导出字段偶发缺失，根因是后端直接把响应写成 `as UserDTO`。现在控制器边界统一用 schema 解析；财务主管李思同时规定金额只用整数“分”存储和计算，禁止浮点金额参与汇总。
4. 移动端工程师齐舟曾因公共 `index.ts` 形成 `service ↔ repository` 循环引用，运行时得到 `undefined`。现在 CI 用 `madge` 拦截循环，业务模块禁止经由公共桶文件反向引用领域实现。
5. 更新接口曾共用一个 `Partial` DTO，导致“不传”和“传空”不分。现在约定：`field?: T` 表示不修改，`field: T | null` 表示清空，分别定义 schema，避免把 `undefined` 的序列化行为当作业务语义。

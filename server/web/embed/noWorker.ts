// WebEmbed（iOS / macOS 内置页面）只通过 apiBridge 调用 executeLocal / syncNativeTables，
// 原生端持久化已在 Swift 侧独立 Actor 执行，无需在 App 安装包里额外打包一份 Web Worker 副本。
export const runInDeviceWorker: null = null;

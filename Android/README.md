# Ardelva Android 版

Capacitor 做的壳：App 里直接打开用户设置的服务器（云端版或私有化地址）上的网页版，只把网页做不到的事做成原生能力。网页代码不打进安装包，版本永远跟着服务器走；私有化客户只要填自己的服务器地址，数据不经过我们。做法和 [Windows 版](../Windows/README.md)一样，桥接接口也共用一套。

## 现在有什么

- **连接页**（`shell/index.html`）：第一次打开时填服务器地址，壳先请求 `/api/health` 确认是 Ardelva 服务器，保存后重新启动界面，把这个地址作为 Capacitor 的 `server.url` 直接打开服务器网页。长按桌面图标选「更换服务器」回到这一页。
- **连不上服务器**时显示提示页（`shell/offline.html`），可以重试或更换服务器。
- **登录**：内置网页里不能做 Google 等第三方登录，所以和 iOS、Windows 一样：网页的「登录 / 注册」调用壳的 `shell_login`，壳用 Custom Tab 打开 `/auth/login?client=android`（PKCE），服务器跳回 `ardelva://auth?code=…`，壳用 verifier 兑换设备令牌，在同源页面通过 `GET /api/me` 换取 HttpOnly 会话。登录期间 App 被系统回收也没关系，verifier 存在 SharedPreferences 里。设备列表里显示为 Android。
- **站外链接**交给系统浏览器（Capacitor 默认行为），App 里只打开服务器和内置页面。
- **返回键**先在网页里后退，退到头时把 App 放到后台（不结束）。
- **系统通知**：App 在后台时，任务完成、出错、需要确认以及计划页到期提醒都发系统通知，点通知回到对应页面。Android 13 起第一次连上服务器时申请通知权限。
- **文件下载与打印**：网页导出的 PDF、Office、CSV、轻应用成果通过 `shell_save_file` 保存到手机 `Downloads/Ardelva` 并弹出可点击打开的通知；直链下载交给系统 `DownloadManager`；笔记打印通过 `shell_print` 拉起系统打印（支持存为 PDF）。
- **系统分享**：分享链接页通过 `shell_share` 拉起 Android 系统分享面板。
- **会议录音保活**：网页开启会议录音时通过 `shell_recording` 启动 `FOREGROUND_SERVICE_MICROPHONE` 前台服务（[`RecordingService.java`](android/app/src/main/java/ai/ardelva/android/RecordingService.java)），锁屏或切后台时持续采集麦克风。
- **设备工具**：剪贴板读写、本地定时通知（AlarmManager，App 被关掉也会响，重启手机后失效）、打开链接（需要确认）。服务器把这些工具交给这台手机时自动执行；账号里关掉的内置工具不上报。
- 网页里的语音输入、拍照和文件附件用 WebView 自带的授权和文件选择。

桥接接口写在 [server/PROTOCOL.md](../server/PROTOCOL.md)「App 壳与网页的桥接」，网页那一侧在 `server/web/lib/shell.ts`，壳这一侧在 `android/app/src/main/java/ai/ardelva/android/`：

| 文件 | 作用 |
| --- | --- |
| `MainActivity.java` | 按保存的服务器地址生成 Capacitor 配置、注入 `window.ardelvaShell`、直链 `DownloadListener`、返回键、`ardelva://reload` / `change-server` |
| `ShellPlugin.java` | Capacitor 插件 `ArdelvaShell`：连接页的 `getServer` / `setServer`，服务器网页的 `invoke`（登录、通知、设备工具、文件保存、系统打印、系统分享、录音前台服务），登录回调、点通知打开页面 |
| `DeviceTools.java` | 设备工具、系统通知、文件保存（MediaStore / FileProvider）、系统分享与打印 |
| `RecordingService.java` | 会议录音麦克风前台服务（锁屏/后台保活） |
| `Shell.java` | 不依赖 Android 的小工具（地址规范化、PKCE、时间格式、文件名清洗、MIME 校验、分享载荷校验），有单元测试 |

安全上，插件每次调用都检查 WebView 当前页面的源：服务器网页只能用 `invoke`，连接页只能读写服务器地址；Capacitor 的桥脚本也只注入这两个源。

## 开发

需要 Node 24（Capacitor 9 的命令行要求）、JDK 21、Android SDK（compileSdk 37，用 Android Studio 装最方便）。

```sh
cd Android
npm install
npm run build      # cap sync 之后 gradlew assembleDebug，APK 在 android/app/build/outputs/apk/debug/
npm test           # 单元测试
npm run open       # 用 Android Studio 打开，连真机或模拟器调试
```

连本机开发服务器：`server/` 下 `npm run dev` 之后，模拟器里连接页填 `http://10.0.2.2:5173`（真机填电脑的局域网地址）。内网的 http 地址也能连（私有化部署常见），但建议用 https。

`.github/workflows/android.yml` 在改动 `Android/` 时跑单元测试并打调试版 APK（不签名发布），APK 在那次运行的构建产物里。

## 接下来

按评估报告的顺序：

1. **推送**：App 被关掉后任务完成也能收到通知。国内没有 FCM，要接厂商通道（华为、小米、OPPO、vivo、荣耀），服务器侧加推送注册和发送，并且做成可配置、可关闭（私有化客户自己决定用不用）。
2. **外部 App 分享入口**：从别的 App 分享文字、链接、图片、文件到 Ardelva（网页那边要先有接收分享的页面）。
3. **中文输入法**：真机上验证 CodeMirror 编辑器里的拼音输入（评估里的主要风险）。
4. **签名与上架**：配置发布 keystore 签名并上架各应用商店。

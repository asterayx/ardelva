# Ardelva Windows 版

Tauri 2（WebView2 + Rust）做的壳：窗口里直接打开用户设置的服务器（云端版或私有化地址）上的网页版，只把网页做不到的事做成原生能力。网页代码不打进安装包，版本永远跟着服务器走；私有化客户只要填自己的服务器地址，数据不经过我们。

## 现在有什么

- **连接页**（`shell/index.html`）：第一次打开时填服务器地址，壳先请求 `/api/health` 确认是 Ardelva 服务器，保存到 `%APPDATA%\ai.ardelva.windows\config.json`，之后启动直接打开服务器网页。托盘菜单「更换服务器…」回到这一页。
- **登录**：内置网页里不能做 Google 等第三方登录，所以和 iOS 一样：网页的「登录 / 注册」调用壳的 `shell_login`，壳用系统浏览器打开 `/auth/login?client=windows`（PKCE），服务器跳回 `ardelva://auth?code=…`，壳用 verifier 兑换设备令牌，写进网页的 `localStorage["ardelva.token"]`。设备列表里显示为 Windows。
- **站外链接**、`target=_blank` 和 `window.open` 都用系统浏览器打开，窗口里只留服务器和连接页。
- **托盘**：关窗口缩到托盘（网页照常运行，WebSocket 连接保持），托盘菜单里打开、重新载入、更换服务器、开机启动（开机时只在托盘，不弹窗口）、退出。
- **桌面适配**：关掉 WebView2 的浏览器快捷键（Ctrl+P 打印、Ctrl+L 等），网页的 Ctrl+P 命令面板、Ctrl+O、Ctrl+J、Ctrl+L 都能用；Ctrl +/- 缩放保留。界面上的快捷键提示在 Windows 上显示成 Ctrl / Alt / Shift（网页 `web/lib/i18n.ts` 的 `keys`，浏览器里用 Windows 打开网页版也一样）。记住窗口大小、位置和是否最大化。高 DPI 由 WebView2 按显示器缩放处理。
- **系统通知**：窗口不在前台时，任务完成、出错或需要确认都弹 Windows 通知，点通知回到那个对话。
- **设备工具**：剪贴板读写、本地定时通知、打开链接（需要确认）。服务器把这些工具交给这台电脑时自动执行；账号里关掉的内置工具不上报。定时通知只在 Ardelva 运行时（包括缩在托盘）有效。
- **会议录音**（移植 `Mac/` 录音助手）：会议笔记上「开始录音 → 麦克风 + 会议声音」在壳里录，麦克风记成「我」，电脑播放的声音（WASAPI 环回，飞书、腾讯会议、Zoom、Teams 等桌面版都能录到）记成「对方」；录不了电脑声音时只录麦克风，记成「现场」。转成 16 kHz 单声道，每 30 秒一段 WAV，静音段不传，先存进 `%APPDATA%\ai.ardelva.windows\meetings\queue` 再按时间顺序上传到 `/api/meetings/:id/chunks`，断网、退出都不丢。换耳机等改了默认输出设备时自动重新接上。用外放开会时有回声消除（WebRTC AEC3 的纯 Rust 移植 sonora，`src/echo.rs`）：电脑播放的声音就是参考信号，从麦克风里减掉，对方的话不会再记成「我」说的；只剩回声的段整段不传。网页刷新、窗口缩到托盘不影响录音，托盘菜单里可以「停止录音」。上传用开始录音时网页交来的设备令牌（存在 `config.json`）。
- **证书**：接口请求用系统 TLS（SChannel），WebView2 也用系统证书库，私有化部署的内网 CA 装进 Windows 证书库就能用。

桥接接口（`window.ardelvaShell`、壳的命令）写在 [server/PROTOCOL.md](../server/PROTOCOL.md)「Windows 版（桌面壳）与网页的桥接」，网页那一侧在 `server/web/lib/shell.ts`。

安全上，服务器网页只能调用 `shell_login`、`shell_notify`、`shell_device_tool` 和三个录音命令，连接页只能读写服务器地址（`src-tauri/build.rs` 声明命令，`capabilities/local.json` 和 `src/lib.rs` 的 `allow_server` 分别授权）。

## 开发

需要 Node 22、Rust stable；Windows 上还需要 Visual Studio C++ 生成工具和 WebView2（Windows 11 自带）。

```sh
cd Windows
npm install
npm run dev        # 调试运行（会在本机注册 ardelva:// 协议）
npm run build      # 打 NSIS 和 MSI 安装包，在 src-tauri/target/release/bundle/
cd src-tauri && cargo test
```

Linux 上也能编译运行（用来调试，需要 `libwebkit2gtk-4.1-dev` 等），但 `ardelva://` 回调和单实例依赖桌面环境，登录完整流程在 Windows 上测。

连本机开发服务器：`server/` 下 `npm run dev` 之后，连接页填 `http://localhost:5173`。

`.github/workflows/windows.yml` 在改动 `Windows/` 时于 Windows 上跑单元测试并打安装包（不签名），安装包在那次运行的构建产物里。

## 接下来

按评估报告的顺序：会议录音还差会议检测提醒（会议软件占用麦克风时提示开始录音）；然后是代码签名和自动更新。

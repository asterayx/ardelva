// 声明壳自己的命令，生成 allow-<命令> 权限。声明之后本地页面和服务器网页都只能调用 capability 里列出的命令
// （本地连接页见 capabilities/local.json；服务器网页的 capability 在运行时按用户设置的地址添加，见 src/lib.rs）。
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "shell_login",
            "shell_get_server",
            "shell_set_server",
            "shell_notify",
            "shell_call_alert",
            "shell_call_dismiss",
            "shell_change_server",
            "shell_busy",
            "shell_quit",
            "shell_device_tool",
            "shell_system_audio",
        ]),
    ))
    .expect("tauri-build 失败");
}

import Foundation

// 只在 Linux 上编译（仓库根目录的 Package.swift：不涉及界面的逻辑在 Linux 上编译、测试）。
// Apple 平台上这些都是系统自带的，这个文件是空的。
#if !canImport(Darwin)

extension String {
    /// Linux 上没有本地化资源：界面文字就用代码里写的中文原文
    init(localized key: String) { self = key }
}

// JSONSerialization 把布尔值也给成 NSNumber，代码里用这两个函数区分（Apple 平台是 CoreFoundation 的）。
// Linux 上按 NSNumber 记的类型认：布尔值是 "c"，JSON 里的数字是 "q"、"d"
func CFGetTypeID(_ n: NSNumber) -> Int { String(cString: n.objCType) == "c" ? 1 : 0 }
func CFBooleanGetTypeID() -> Int { 1 }

#endif

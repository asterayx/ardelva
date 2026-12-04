import Foundation

/// 生成的文件保存在 App 的 Documents/导出/ 下。
/// Info.plist 开了 UIFileSharingEnabled，用户在「文件」App 的「我的 iPhone > Ardelva」里也能看到。
enum ExportStore {
    static var dir: URL {
        let d = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("导出", isDirectory: true)
        if !FileManager.default.fileExists(atPath: d.path) {
            try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        }
        return d
    }

    /// 云端生成的文件下载后的位置：导出/云端/<文件 id>/<文件名>
    static func remoteURL(id: UUID, filename: String) -> URL {
        var name = filename.components(separatedBy: CharacterSet(charactersIn: "/\\:\n\r\t")).joined(separator: "_")
        if name.isEmpty || name == "." || name == ".." { name = "文件" }
        return dir.appendingPathComponent("云端", isDirectory: true)
            .appendingPathComponent(id.uuidString, isDirectory: true)
            .appendingPathComponent(name)
    }

    /// 去掉文件名里不能用的字符；重名时加序号
    static func save(_ data: Data, filename: String) throws -> OutputFile {
        let ext = (filename as NSString).pathExtension
        var base = (filename as NSString).deletingPathExtension
            .components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|\n\r\t")).joined()
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        if base.isEmpty { base = "文件" }
        base = String(base.prefix(80))
        var name = ext.isEmpty ? base : "\(base).\(ext)"
        var k = 2
        while FileManager.default.fileExists(atPath: dir.appendingPathComponent(name).path) {
            name = ext.isEmpty ? "\(base) \(k)" : "\(base) \(k).\(ext)"
            k += 1
        }
        try data.write(to: dir.appendingPathComponent(name), options: .atomic)
        return OutputFile(filename: name, size: data.count)
    }
}

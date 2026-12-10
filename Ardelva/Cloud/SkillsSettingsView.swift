import SwiftUI
import UniformTypeIdentifiers

// 知识库 > 技能（仅云端模式）：和网页的「知识库 → 技能」一样，接口 /api/skills（server/src/skills/index.ts）。
// 技能在笔记库「技能」文件夹里，每个子文件夹一个（SKILL.md + 脚本、模板、Logo）；助理需要时自己加载。
// 可以上传 zip（从「文件」选）或填 GitHub 地址导入，从 GitHub 导入的可以更新。
// 「内置技能」是随应用发布的技能（PPT、品牌规范），一键复制进技能文件夹，之后可以恢复成内置版本。

struct SkillInfo: Codable, Identifiable, Hashable {
    var folder: String
    var name: String
    var description: String
    var path: String
    var id: String
    var files: Int
    var size: Int
    var mtime: Double
    var source: String?
}

/// 随应用发布的技能（server/src/skills/builtin）
struct BuiltinSkillInfo: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var description: String
    var folder: String
    var installed: Bool
    var page: String?
}

private struct SkillList: Codable { var dir: String; var skills: [SkillInfo]; var builtin: [BuiltinSkillInfo]? }
private struct SkillImportResult: Codable { var imported: [SkillInfo]; var errors: [String]; var created: [String]? }
private struct SkillBuiltinBody: Encodable { var id: String }
private struct SkillURLBody: Encodable { var url: String }
private struct SkillFolderBody: Encodable { var folder: String }

struct SkillsSettingsView: View {
    @Environment(CloudSession.self) private var cloud
    @State private var list: SkillList?
    @State private var errorText: String?
    @State private var notice: String?
    @State private var busy = false
    @State private var pickingZip = false
    @State private var askingURL = false
    @State private var url = ""
    @State private var removing: SkillInfo?
    @State private var restoring: SkillInfo?

    var body: some View {
        Form {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
            if let notice {
                Section { Text(notice).appFont(.footnote).foregroundStyle(.secondary) }
            }
            Section {
                if let list {
                    if list.skills.isEmpty { Text("还没有技能。").foregroundStyle(.secondary) }
                    ForEach(list.skills) { s in row(s) }
                }
            } header: {
                Text("已装的技能")
            } footer: {
                Text("技能是一套做事的方法，加上要用到的文件（比如按公司模板做 PPT 的模板、Logo 和配色说明）。助理做相关的事时自己加载，脚本和模板放进代码沙盒里用。技能在笔记的「\(list?.dir ?? "技能")」文件夹里，每个子文件夹一个，可以直接打开 SKILL.md 修改。").appFont(.footnote)
            }
            if let builtin = list?.builtin?.filter({ !$0.installed }), !builtin.isEmpty {
                Section {
                    ForEach(builtin) { b in builtinRow(b) }
                } header: {
                    Text("内置技能")
                }
            }
            Section {
                Button { pickingZip = true } label: { Label("上传 zip", systemImage: "doc.zipper") }
                Button { url = ""; askingURL = true } label: { Label("从 GitHub 导入", systemImage: "link") }
            } footer: {
                Text("zip 或 GitHub 公开仓库里每个带 SKILL.md 的文件夹是一个技能（Anthropic Agent Skills 格式）。同名的技能会整个替换。").appFont(.footnote)
            }
            .disabled(busy)
        }
        .overlay {
            if list == nil && errorText == nil || busy { ProgressView() }
        }
        .navigationTitle("技能")
        .refreshable { await load() }
        .task { await load() }
        .fileImporter(isPresented: $pickingZip, allowedContentTypes: [.zip]) { result in
            if case .success(let u) = result { Task { await importZip(u) } }
            if case .failure(let e) = result { errorText = e.localizedDescription }
        }
        .alert("从 GitHub 导入", isPresented: $askingURL) {
            TextField("https://github.com/…", text: $url)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
            Button("取消", role: .cancel) {}
            Button("导入") { Task { await run { try await $0.request("POST", "/skills/import", body: SkillURLBody(url: url.trimmingCharacters(in: .whitespaces)), as: SkillImportResult.self, timeout: 180) } } }
        } message: {
            Text("公开仓库的地址，例如 github.com/anthropics/skills/tree/main/skills/pptx。指到仓库时导入里面所有的技能。")
        }
        .confirmationDialog(removing.map { String(localized: "删除技能「\($0.name)」？") } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                if let s = removing { Task { await run { try await $0.perform("DELETE", "/skills?folder=" + CloudAPI.segment(s.folder)); return nil } } }
            }
        } message: {
            Text("整个技能文件夹移进笔记回收站，可以恢复。")
        }
        .confirmationDialog(restoring.map { String(localized: "把「\($0.name)」恢复成内置版本？") } ?? "", isPresented: Binding(get: { restoring != nil }, set: { if !$0 { restoring = nil } }), titleVisibility: .visible) {
            Button(String(localized: "skills.restore", defaultValue: "恢复")) {
                if let s = restoring { Task { await run(added: true) { try await $0.request("POST", "/skills/update", body: SkillFolderBody(folder: s.folder), as: SkillImportResult.self, timeout: 60) } } }
            }
        } message: {
            Text("技能文件夹里的文件换成应用自带的最新版本，你对这些文件的修改会丢失（引用的知识库页面不受影响）。")
        }
    }

    private func builtinRow(_ b: BuiltinSkillInfo) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(b.name).appFont(.body, weight: .semibold)
                Text(b.description).appFont(.footnote).foregroundStyle(.secondary).lineLimit(4)
                if let page = b.page {
                    Text("资料写在笔记的「\(page)」页面，没有时添加会新建一篇模板").appFont(.caption).foregroundStyle(.tertiary)
                }
            }
            Spacer(minLength: 4)
            Button(String(localized: "skills.add", defaultValue: "添加")) {
                Task { await run(added: true) { try await $0.request("POST", "/skills/builtin", body: SkillBuiltinBody(id: b.id), as: SkillImportResult.self, timeout: 60) } }
            }
            .buttonStyle(.bordered)
            .disabled(busy)
        }
    }

    private func row(_ s: SkillInfo) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(s.name).appFont(.body, weight: .semibold)
            if !s.description.isEmpty {
                Text(s.description).appFont(.footnote).foregroundStyle(.secondary).lineLimit(3)
            }
            Text(meta(s))
                .appFont(.caption).foregroundStyle(.tertiary)
        }
        .swipeActions {
            Button(role: .destructive) { removing = s } label: { Label("删除", systemImage: "trash") }
            if s.source?.hasPrefix("builtin:") == true {
                Button { restoring = s } label: {
                    Label(String(localized: "skills.restore", defaultValue: "恢复"), systemImage: "arrow.uturn.backward")
                }.tint(.blue)
            }
            if s.source?.hasPrefix("https://github.com/") == true {
                Button { Task { await run { try await $0.request("POST", "/skills/update", body: SkillFolderBody(folder: s.folder), as: SkillImportResult.self, timeout: 180) } } } label: {
                    // 「更新」在别处是「更新时间」的意思，这里用独立的键
                    Label(String(localized: "skills.update", defaultValue: "更新"), systemImage: "arrow.clockwise")
                }.tint(.blue)
            }
        }
    }

    /// 「3 个文件 · 12 KB · 来自 anthropics/skills/…」
    private func meta(_ s: SkillInfo) -> String {
        let size = ByteCountFormatter.string(fromByteCount: Int64(s.size), countStyle: .file)
        var t = String(localized: "\(s.files) 个文件 · \(size)")
        if s.source?.hasPrefix("builtin:") == true {
            t += String(localized: " · 内置技能")
        } else if let src = s.source {
            let repo = src.replacingOccurrences(of: "https://github.com/", with: "")
            t += String(localized: " · 来自 \(repo)")
        }
        return t
    }

    private func load() async {
        guard let api = cloud.api else { errorText = String(localized: "请先开启云端模式"); return }
        do { list = try await api.request("GET", "/skills", as: SkillList.self) } catch { errorText = error.localizedDescription }
    }

    /// 执行一个操作；返回导入结果时显示导入了哪些
    private func run(added: Bool = false, _ f: @escaping (CloudAPI) async throws -> SkillImportResult?) async {
        guard let api = cloud.api else { return }
        busy = true; errorText = nil; notice = nil
        defer { busy = false }
        do {
            if let r = try await f(api) {
                let names = r.imported.map(\.name).joined(separator: String(localized: "、"))
                var text = added ? String(localized: "已添加「\(names)」") : String(localized: "已导入「\(names)」")
                if !r.errors.isEmpty {
                    let errs = r.errors.joined(separator: "；")
                    text += String(localized: "。\(errs)")
                }
                if let created = r.created, !created.isEmpty {
                    let pages = created.map { $0.hasSuffix(".md") ? String($0.dropLast(3)) : $0 }.joined(separator: String(localized: "、"))
                    text += " " + String(localized: "已在笔记里新建「\(pages)」，请打开填写（颜色、字体、Logo 和模板文件）。")
                }
                notice = text
            }
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func importZip(_ u: URL) async {
        let ok = u.startAccessingSecurityScopedResource()
        defer { if ok { u.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: u) else { errorText = String(localized: "读不了这个文件"); return }
        let name = u.lastPathComponent
        await run { api in
            let d = try await api.raw("POST", "/skills/import?filename=" + CloudAPI.segment(name), body: data, contentType: "application/zip", timeout: 180)
            return try JSONDecoder().decode(SkillImportResult.self, from: d)
        }
    }
}

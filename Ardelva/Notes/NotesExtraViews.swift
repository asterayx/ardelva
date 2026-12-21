import SwiftUI

// 标签浏览、选模板、属性编辑、笔记设置。

// MARK: - 标签

struct TagsView: View {
    let tag: String?
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes

    var body: some View {
        List { Group {
            if let tag {
                let children = childTags(of: tag)
                if !children.isEmpty {
                    Section("下级标签") {
                        ForEach(children, id: \.0) { t, n in tagRow(t, count: n, label: String(t.dropFirst(tag.count + 1))) }
                    }
                }
                let list = notes.notes(withTag: tag)
                Section("\(list.count) 篇笔记") {
                    ForEach(list) { it in
                        NavigationLink(value: NotesRoute.note(it.path)) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(it.displayName).appFont(.body, weight: .medium).foregroundStyle(Theme.ink)
                                Text(notes.tags(it.path).map { "#\($0)" }.joined(separator: " "))
                                    .appFont(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1)
                            }
                        }
                    }
                }
            } else {
                TopTagRows()
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .navigationTitle(tag.map { "#\($0)" } ?? String(localized: "标签"))
    }

    private func tagRow(_ t: String, count: Int, label: String) -> some View {
        NavigationLink(value: NotesRoute.tags(t)) {
            HStack {
                Label(label, systemImage: "number").appFont(.body)
                Spacer()
                Text("\(count)").appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
            }
        }
    }

    /// 直接下级标签（nil 为最上层），按篇数排
    private func childTags(of parent: String?) -> [(String, Int)] {
        let all = notes.allTags()
        let depth = parent.map { $0.split(separator: "/").count + 1 } ?? 1
        return all.filter { t, _ in
            t.split(separator: "/").count == depth && (parent == nil || t.lowercased().hasPrefix(parent!.lowercased() + "/"))
        }
        .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.localizedStandardCompare($1.0) == .orderedAscending }
    }
}

/// 最上层的标签（笔记页「标签」和标签页共用，放在 List 里）
struct TopTagRows: View {
    @Environment(NotesStore.self) private var notes

    var body: some View {
        let top = notes.allTags().filter { t, _ in !t.contains("/") }
            .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.localizedStandardCompare($1.0) == .orderedAscending }
        if top.isEmpty {
            Text("还没有标签。在笔记里写 #标签，或在属性里加 tags，就会出现在这里；用「项目/甲」这样的写法可以分层。")
                .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
        }
        ForEach(top, id: \.0) { t, n in
            NavigationLink(value: NotesRoute.tags(t)) {
                HStack {
                    Label(t, systemImage: "number").appFont(.body)
                    Spacer()
                    Text("\(n)").appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
                }
            }
        }
    }
}

// MARK: - 选模板

struct TemplatePickerSheet: View {
    let title: String
    /// 选中的模板路径；「空白」为 nil（只有新建时有这一项）
    var onPick: (String?) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let s = NoteTemplates.settings(store.settings)
        let list = notes.templates(s)
        NavigationStack {
            List { Group {
                if title.contains("新建") {
                    Button { onPick(nil) } label: { Label("空白", systemImage: "doc") }
                }
                if list.isEmpty {
                    Text("「\(s.templateFolder)」文件夹里还没有模板。在那里新建笔记就是模板，可以用 {{title}}、{{date}}、{{time}}、{{cursor}} 等变量。")
                        .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                }
                ForEach(list) { it in
                    Button { onPick(it.path) } label: {
                        Label(String(it.path.dropFirst(s.templateFolder.count + 1)).replacingOccurrences(of: ".md", with: ""), systemImage: "doc.on.doc")
                            .foregroundStyle(Theme.ink)
                    }
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - 笔记图标

/// 笔记图标：frontmatter 的 icon 属性，emoji 或内置图标名。名字表和网页一样（server/src/notes/icons.ts），网页用 lucide，这里用 SF Symbols
enum NoteIcon: Equatable {
    case symbol(String)
    case emoji(String)

    /// 内置图标名 → SF Symbol（顺序就是选择面板里的顺序）
    static let symbols: [(name: String, sf: String)] = [
        ("star", "star"), ("flag", "flag"), ("bookmark", "bookmark"), ("heart", "heart"),
        ("lightbulb", "lightbulb"), ("target", "target"), ("sparkles", "sparkles"), ("trophy", "trophy"),
        ("briefcase", "briefcase"), ("book", "book"), ("pencil", "pencil"), ("calendar", "calendar"),
        ("users", "person.2"), ("building", "building.2"), ("mail", "envelope"), ("phone", "phone"),
        ("code", "chevron.left.forwardslash.chevron.right"), ("chart", "chart.bar"), ("globe", "globe"), ("lock", "lock"),
        ("shield", "shield"), ("bell", "bell"), ("megaphone", "megaphone"), ("check", "checkmark.circle"),
        ("flame", "flame"), ("zap", "bolt"), ("coffee", "cup.and.saucer"), ("music", "music.note"),
        ("camera", "camera"), ("home", "house"), ("pin", "mappin.and.ellipse"), ("gift", "gift"),
        ("school", "graduationcap"), ("send", "paperplane"), ("tag", "tag"), ("cart", "cart"),
        ("money", "dollarsign.circle"), ("leaf", "leaf"), ("puzzle", "puzzlepiece"), ("plane", "airplane"),
        ("palette", "paintpalette"), ("wrench", "wrench.and.screwdriver"), ("cloud", "cloud"), ("sun", "sun.max"), ("moon", "moon"),
    ]
    private static let byName = Dictionary(uniqueKeysWithValues: symbols.map { ($0.name, $0.sf) })

    /// 选择面板里的常用 emoji（和网页一样）
    static let emojis = [
        "📄", "📝", "📌", "📎", "📚", "📖", "🗂️", "📁", "🗒️", "✅", "☑️", "⭐",
        "🚀", "💡", "🎯", "🔥", "⚡", "🏆", "🎉", "💼", "📈", "📊", "💰", "🧾",
        "🤝", "👥", "🧑‍💻", "🏢", "🏠", "🌏", "✈️", "🚗", "📅", "⏰", "📞", "✉️",
        "💬", "🔒", "🔑", "🛠️", "⚙️", "🧪", "🧠", "❤️", "🌱", "☕", "🎵", "📷",
    ]

    /// 属性值 → 图标：内置名字，否则取第一个字形（emoji 或一个字）
    static func parse(_ value: String?) -> NoteIcon? {
        let v = (value ?? "").trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        guard !v.isEmpty else { return nil }
        if let sf = byName[v.lowercased()] { return .symbol(sf) }
        return v.first.map { .emoji(String($0)) }
    }
}

/// 笔记名前面的图标：设了 icon 就显示它（内置图标用强调色），否则显示 fallback
struct NoteIconView: View {
    let icon: String?
    var font: Font = .subheadline
    var fallback = "doc.text"
    var tint: Color = Theme.tertiaryInk

    var body: some View {
        switch NoteIcon.parse(icon) {
        case .emoji(let t): Text(t).font(font).accessibilityHidden(true)
        case .symbol(let sf): Image(systemName: sf).font(font).foregroundStyle(Color.accentColor).accessibilityHidden(true)
        case nil: Image(systemName: fallback).font(font).foregroundStyle(tint).accessibilityHidden(true)
        }
    }
}

extension Notification.Name {
    /// 给打开着的那篇选了图标（object 是 NoteIconChange）：编辑器自己改内容，避免和正在输入的内容冲突
    static let noteIconPicked = Notification.Name("ardelva.noteIconPicked")
}

struct NoteIconChange { let path: String; let icon: String? }

extension NotesStore {
    /// 设置 / 去掉一篇笔记的图标：打开着的交给编辑器，其他的直接改文件
    func setIcon(_ path: String, _ icon: String?) throws {
        if let v = visiblePath, NotePaths.key(v) == NotePaths.key(path) {
            NotificationCenter.default.post(name: .noteIconPicked, object: NoteIconChange(path: path, icon: icon))
            return
        }
        let text = read(path)
        let next = NotePaths.withIcon(text, icon)
        if next != text { try write(path, next) }
    }
}

/// 选图标：内置图标、常用 emoji、自己输入任意 emoji，或者去掉
struct NoteIconPicker: View {
    let name: String
    let current: String?
    var onPick: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var custom = ""

    private let columns = [GridItem(.adaptive(minimum: 40), spacing: 6)]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("图标").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                    LazyVGrid(columns: columns, spacing: 6) {
                        ForEach(NoteIcon.symbols.indices, id: \.self) { i in
                            let s = NoteIcon.symbols[i]
                            cell(selected: current == s.name, label: s.name) {
                                Image(systemName: s.sf).iconFont(.xl)
                            } action: { pick(s.name) }
                        }
                    }
                    Text("Emoji").appFont(.caption).foregroundStyle(Theme.tertiaryInk).padding(.top, 6)
                    LazyVGrid(columns: columns, spacing: 6) {
                        ForEach(NoteIcon.emojis, id: \.self) { e in
                            cell(selected: current == e, label: e) {
                                Text(e).iconFont(.xxl)
                            } action: { pick(e) }
                        }
                    }
                    HStack {
                        TextField(String(localized: "其他 emoji：粘贴或用系统 emoji 键盘输入"), text: $custom)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit(useCustom)
                        Button("使用", action: useCustom).disabled(NoteIcon.parse(custom) == nil)
                    }
                    .padding(.top, 6)
                }
                .padding()
            }
            .navigationTitle(String(localized: "「\(name)」的图标"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                if current != nil {
                    ToolbarItem(placement: .destructiveAction) { Button("去掉图标") { pick(nil) } }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func useCustom() {
        switch NoteIcon.parse(custom) {
        case .emoji(let t): pick(t)
        case .symbol: pick(custom.trimmingCharacters(in: .whitespaces).lowercased())
        case nil: break
        }
    }

    private func pick(_ v: String?) {
        dismiss()
        onPick(v)
    }

    private func cell<L: View>(selected: Bool, label: String, @ViewBuilder content: () -> L, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            content()
                .frame(maxWidth: .infinity, minHeight: 40)
                .foregroundStyle(selected ? Color.accentColor : Theme.secondaryInk)
                .background(selected ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(selected ? Color.accentColor : .clear, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

// MARK: - 属性

struct PropertiesSheet: View {
    let text: String
    var onSave: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var props: [NoteProperties.Prop] = []
    @State private var raw = ""
    @State private var unsupported = false
    @State private var rawMode = false
    @State private var newKey = ""
    @State private var listInput: [UUID: String] = [:]

    var body: some View {
        NavigationStack {
            Form { Group {
                if rawMode || unsupported {
                    Section {
                        TextEditor(text: $raw)
                            .font(.system(.footnote, design: .monospaced))
                            .frame(minHeight: 220)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                    } footer: {
                        Text(unsupported ? String(localized: "这些属性用了表单不支持的写法（嵌套、多行文本等），直接改 YAML。") : String(localized: "直接改 YAML 原文（不含 --- 行）。"))
                    }
                } else {
                    Section {
                        ForEach($props) { $p in row($p) }
                            .onDelete { props.remove(atOffsets: $0) }
                    }
                    Section {
                        HStack {
                            TextField("添加属性（名字）", text: $newKey)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .onSubmit(add)
                            Button("添加", action: add).disabled(newKey.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    } footer: { Text("tags、aliases 默认是列表，date、due 等默认是日期；点左边的图标可以改类型。左滑删除。") }
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("属性")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { save() } }
                if !unsupported {
                    ToolbarItem(placement: .bottomBar) {
                        Button(rawMode ? String(localized: "用表单编辑") : String(localized: "编辑 YAML 原文")) { toggleRaw() }
                    }
                }
            }
        }
        .onAppear(perform: load)
    }

    @ViewBuilder private func row(_ p: Binding<NoteProperties.Prop>) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Menu {
                ForEach(NoteProperties.PropType.allCases) { t in
                    Button { p.wrappedValue.value = NoteProperties.convert(p.wrappedValue.value, to: t); p.wrappedValue.type = t; p.wrappedValue.raw = nil } label: {
                        Label(t.label, systemImage: t.icon)
                    }
                }
            } label: { Image(systemName: p.wrappedValue.type.icon).foregroundStyle(Theme.secondaryInk).frame(width: 22) }
            Text(p.wrappedValue.key).foregroundStyle(Theme.secondaryInk).frame(width: 90, alignment: .leading).lineLimit(1)
            editor(p)
        }
    }

    @ViewBuilder private func editor(_ p: Binding<NoteProperties.Prop>) -> some View {
        let set: (NoteProperties.Value) -> Void = { v in p.wrappedValue.value = v; p.wrappedValue.raw = nil }
        switch p.wrappedValue.value {
        case .checkbox(let b):
            Toggle("", isOn: Binding(get: { b }, set: { set(.checkbox($0)) })).labelsHidden()
        case .number(let n):
            TextField("数字", text: Binding(get: { n.map(NoteProperties.number) ?? "" }, set: { set(.number(Double($0))) }))
                .keyboardType(.decimalPad)
        case .date(let d):
            dateEditor(d, time: p.wrappedValue.type == .datetime, set: set)
        case .list(let items):
            VStack(alignment: .leading, spacing: 6) {
                if !items.isEmpty {
                    FlowChips(items: items) { i in set(.list(items.enumerated().filter { $0.offset != i }.map(\.element))) }
                }
                TextField("添加一项", text: Binding(get: { listInput[p.wrappedValue.id] ?? "" }, set: { listInput[p.wrappedValue.id] = $0 }))
                    .textInputAutocapitalization(.never)
                    .onSubmit {
                        let add = (listInput[p.wrappedValue.id] ?? "").components(separatedBy: CharacterSet(charactersIn: ",，"))
                            .map { $0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "#")) }
                            .filter { !$0.isEmpty && !items.contains($0) }
                        listInput[p.wrappedValue.id] = ""
                        if !add.isEmpty { set(.list(items + add)) }
                    }
            }
        case .text(let t):
            TextField("空", text: Binding(get: { t ?? "" }, set: { set(.text($0.isEmpty ? nil : $0)) }), axis: .vertical)
        }
    }

    private static func formatter(time: Bool) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = time ? "yyyy-MM-dd'T'HH:mm" : "yyyy-MM-dd"
        return f
    }

    @ViewBuilder private func dateEditor(_ d: String?, time: Bool, set: @escaping (NoteProperties.Value) -> Void) -> some View {
        let f = Self.formatter(time: time)
        if let d, let date = f.date(from: String(d.prefix(time ? 16 : 10))) {
            HStack {
                DatePicker("", selection: Binding(get: { date }, set: { set(.date(f.string(from: $0))) }), displayedComponents: time ? [.date, .hourAndMinute] : [.date])
                    .labelsHidden()
                Button { set(.date(nil)) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.tertiaryInk) }.buttonStyle(.plain)
            }
        } else {
            Button("选择日期") { set(.date(f.string(from: Date()))) }
        }
    }

    private func load() {
        let fm = NoteProperties.split(text)?.fm ?? ""
        raw = fm
        if let p = NoteProperties.parse(fm) { props = p } else { unsupported = true }
    }

    private func add() {
        let k = newKey.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ":", with: "")
        guard !k.isEmpty, !props.contains(where: { $0.key == k }) else { return }
        let t: NoteProperties.PropType = ["tags", "aliases", "cssclasses"].contains(k.lowercased()) ? .list
            : ["date", "created", "updated", "start", "due", "日期"].contains(k.lowercased()) ? .date : .text
        props.append(NoteProperties.Prop(key: k, type: t, value: NoteProperties.emptyValue(t)))
        newKey = ""
    }

    private func toggleRaw() {
        if rawMode {
            if let p = NoteProperties.parse(raw) { props = p; rawMode = false } else { unsupported = true }
        } else {
            raw = props.map(NoteProperties.serialize).joined(separator: "\n")
            rawMode = true
        }
    }

    private func save() {
        let out: String
        if rawMode || unsupported {
            let body = NoteProperties.split(text).map { (text as NSString).substring(from: $0.end) } ?? (text.isEmpty ? "" : "\n" + text)
            let trimmed = raw.trimmingCharacters(in: .newlines)
            out = trimmed.isEmpty ? String(body.drop(while: { $0 == "\n" })) : "---\n\(trimmed)\n---\n" + body
        } else {
            out = NoteProperties.setFrontmatter(text, props)
        }
        if out != text { onSave(out) }
        dismiss()
    }
}

/// 列表属性的一排小标签（点 × 删除）
struct FlowChips: View {
    let items: [String]
    var onRemove: (Int) -> Void
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, x in
                    HStack(spacing: 3) {
                        Text(x).appFont(.footnote)
                        Button { onRemove(i) } label: { Image(systemName: "xmark").iconFont(.xxs, weight: .bold) }
                            .buttonStyle(.plain).foregroundStyle(Theme.tertiaryInk)
                    }
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Capsule().fill(Theme.codeBackground))
                }
            }
        }
    }
}

// MARK: - 笔记设置

struct NoteSettingsSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var templateFolder = ""
    @State private var dailyFolder = ""
    @State private var dailyFormat = ""
    @State private var dailyTemplate = ""
    @State private var meetingFolder = ""
    @State private var retention = 0
    @State private var liveCaptions = false
    @State private var citations = true
    @State private var trashDays = 30

    var body: some View {
        NavigationStack {
            Form { Group {
                Section("模板") {
                    LabeledContent("模板文件夹") { TextField(lang.name(.templates), text: $templateFolder).multilineTextAlignment(.trailing) }
                }
                Section {
                    LabeledContent("文件夹") { TextField("留空放在最外层", text: $dailyFolder).multilineTextAlignment(.trailing) }
                    LabeledContent("文件名格式") { TextField(NoteTemplates.defaultDailyFormat, text: $dailyFormat).multilineTextAlignment(.trailing) }
                    LabeledContent("模板") { TextField(lang.name(.dailyTemplate), text: $dailyTemplate).multilineTextAlignment(.trailing) }
                } header: { Text("日记") } footer: {
                    Text("今天的日记：\(NoteTemplates.dailyPath(current, NoteTemplates.now()))\n格式里可以用 YYYY（年）MM / M（月）DD / D（日）dddd（星期六）ddd（周六）WW（周数），方括号里的原样保留；用斜杠可以按年、月分文件夹。")
                }
                Section {
                    LabeledContent("文件夹") { TextField(lang.name(.meetings), text: $meetingFolder).multilineTextAlignment(.trailing) }
                    Picker("录音保留", selection: $retention) {
                        Text("转写完就删").tag(0)
                        Text("7 天").tag(7)
                        Text("30 天").tag(30)
                        Text("永久").tag(-1)
                    }
                    Toggle("会议录音时显示实时字幕", isOn: $liveCaptions)
                    Toggle("整理笔记时在纪要里标出转写稿的时间和链接", isOn: $citations)
                } header: { Text("会议笔记") } footer: {
                    Text("转写稿放在「\(transcriptsPath)」里。录音只用来转写，保留期过后服务器自动删除；转写稿和笔记不受影响。")
                    + Text("\n") + Text("实时字幕边录边显示说的话（还在说的是灰字），只是方便看，转写稿照旧以逐段识别为准；会多占用识别服务。每个会议可以在录音条上单独打开或关闭。")
                }
                Section {
                    Picker("保留", selection: $trashDays) {
                        Text("7 天").tag(7)
                        Text("30 天").tag(30)
                        Text("90 天").tag(90)
                        Text("一直保留").tag(-1)
                    }
                } header: { Text("回收站") } footer: {
                    Text("登录云端时，删掉的笔记、附件和文件夹先放进服务器的回收站，保留期内可以恢复（笔记列表右上角的 + 菜单 → 回收站）。")
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle("笔记设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("保存") { save() } }
            }
            .onAppear {
                let s = store.settings
                templateFolder = s.notesTemplateFolder ?? ""
                dailyFolder = s.notesDailyFolder ?? lang.name(.daily)
                dailyFormat = s.notesDailyFormat ?? ""
                dailyTemplate = s.notesDailyTemplate ?? ""
                meetingFolder = s.notesMeetingFolder ?? ""
                retention = s.meetingAudioRetention ?? 0
                liveCaptions = s.meetingLiveCaptions ?? true
                citations = s.meetingCitations ?? true
                trashDays = s.notesTrashDays ?? 30
            }
        }
    }

    /// 笔记内容的语言（默认文件夹名用它）
    private var lang: NoteLang { NoteLang(store.settings) }

    /// 会议转写稿放在哪（会议文件夹下的「转写」，英文账号是 Transcripts，已有「转写」时接着用它）
    private var transcriptsPath: String {
        let mf = meetingFolder.trimmingCharacters(in: CharacterSet(charactersIn: " /"))
        let folder = mf.isEmpty ? lang.name(.meetings) : mf
        return "\(folder)/\(notes.folder(.transcripts, parent: folder))"
    }

    private var current: NoteTemplates.Settings {
        var s = store.settings
        s.notesTemplateFolder = templateFolder
        s.notesDailyFolder = dailyFolder
        s.notesDailyFormat = dailyFormat
        s.notesDailyTemplate = dailyTemplate
        return NoteTemplates.settings(s)
    }

    private func save() {
        func opt(_ v: String) -> String? { let t = v.trimmingCharacters(in: .whitespaces); return t.isEmpty ? nil : t }
        store.settings.notesTemplateFolder = opt(templateFolder)
        store.settings.notesDailyFolder = dailyFolder.trimmingCharacters(in: .whitespaces)
        store.settings.notesDailyFormat = opt(dailyFormat)
        store.settings.notesDailyTemplate = opt(dailyTemplate)
        store.settings.notesMeetingFolder = opt(meetingFolder)
        store.settings.meetingAudioRetention = retention == 0 ? nil : retention
        store.settings.meetingLiveCaptions = liveCaptions ? nil : false
        store.settings.meetingCitations = citations ? nil : false
        store.settings.notesTrashDays = trashDays == 30 ? nil : trashDays
        store.save()
        dismiss()
    }
}

/// 文件夹图标：和网页（lucide 的 Folder / FolderOpen）同一个细线条样子。收起的是灰色的文件夹，
/// 打开的是翻开的文件夹、强调色；不用系统的实心 folder.fill（打开时一大块颜色太重，系统也没有「打开的文件夹」）
struct FolderIcon: View {
    var open: Bool
    var size: CGFloat = 16

    var body: some View {
        FolderGlyph(open: open)
            .stroke(style: StrokeStyle(lineWidth: size * 2 / 24, lineCap: .round, lineJoin: .round))
            .foregroundStyle(open ? Color.accentColor : Theme.tertiaryInk)
            .frame(width: size, height: size)
            .animation(.snappy(duration: 0.15), value: open)
            .accessibilityHidden(true)
    }
}

/// 24×24 的路径（照 lucide 图标画），按给的大小缩放
struct FolderGlyph: Shape {
    var open: Bool

    func path(in rect: CGRect) -> Path {
        var p = Path()
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
        if open {
            // 前面翻开的一片
            p.move(to: pt(6, 14))
            p.addLine(to: pt(7.5, 11.1))
            p.addQuadCurve(to: pt(9.24, 10), control: pt(8.05, 10.02))
            p.addArc(tangent1End: pt(22.58, 10), tangent2End: pt(20.4, 18.5), radius: 2)
            p.addArc(tangent1End: pt(20.02, 20), tangent2End: pt(2, 20), radius: 2)
            // 后面的夹子
            p.addArc(tangent1End: pt(2, 20), tangent2End: pt(2, 3), radius: 2)
            p.addArc(tangent1End: pt(2, 3), tangent2End: pt(9, 3), radius: 2)
            p.addLine(to: pt(7.9, 3))
            p.addQuadCurve(to: pt(9.59, 3.9), control: pt(9.0, 3.05))
            p.addLine(to: pt(10.4, 5.1))
            p.addQuadCurve(to: pt(12.07, 6), control: pt(11.0, 5.95))
            p.addArc(tangent1End: pt(20, 6), tangent2End: pt(20, 10), radius: 2)
            p.addLine(to: pt(20, 10))
        } else {
            p.move(to: pt(11, 20))
            p.addArc(tangent1End: pt(22, 20), tangent2End: pt(22, 6), radius: 2)
            p.addArc(tangent1End: pt(22, 6), tangent2End: pt(2, 6), radius: 2)
            p.addLine(to: pt(12.1, 6))
            p.addQuadCurve(to: pt(10.41, 5.1), control: pt(11.2, 5.95))
            p.addLine(to: pt(9.6, 3.9))
            p.addQuadCurve(to: pt(7.93, 3), control: pt(9.0, 3.05))
            p.addArc(tangent1End: pt(2, 3), tangent2End: pt(2, 20), radius: 2)
            p.addArc(tangent1End: pt(2, 20), tangent2End: pt(22, 20), radius: 2)
            p.closeSubpath()
        }
        let s = min(rect.width, rect.height) / 24
        return p.applying(CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: s, y: s))
    }
}

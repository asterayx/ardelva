import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

// 设置 > 品牌（仅云端模式）：和网页的「设置 → 品牌」一样，改的是账号设置里的 brand（BrandSettings，各设备同步）。
// 导出 PDF（服务器、网页、手机离线三条路径）和「品牌」技能都用这里的颜色、字体、Logo、页眉页脚。
// 先在表单里改，点「保存」才写进设置；Logo 选好后马上上传（POST /api/brand/logo，按内容哈希存），保存时才引用它。
// 「从品牌规范页导入」读知识库里的「品牌规范」页面（GET /api/brand/import，服务器解析），填进表单，Logo 候选由用户挑。

private struct LogoUploadResult: Decodable { var logo: BrandSettings.Logo }

/// GET /api/brand/import 的结果（和网页导入一样：只给有的字段）
private struct BrandImportResult: Decodable {
    struct Candidate: Decodable { var path: String; var guess: String?; var id: String }
    var page: String
    var colors: BrandSettings.Colors
    var fonts: ImportFonts
    var footer: String?
    var company: String?
    var template: Bool?
    var logos: [Candidate]
    struct ImportFonts: Decodable { var heading: BrandSettings.Font?; var body: BrandSettings.Font? }
}

/// 一个 Logo 候选：知识库里的图片和打算用作哪一个
private struct LogoCandidate: Identifiable {
    enum Use: String, CaseIterable { case none, light, dark }
    var id: String
    var path: String
    var use: Use
}

struct BrandSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var draft = BrandSettings()
    @State private var loaded = false
    @State private var errorText: String?
    @State private var importing = false
    @State private var importMsg: String?
    @State private var candidates: [LogoCandidate]?
    @State private var confirmDiscard = false

    private var saved: BrandSettings { store.settings.brand ?? BrandSettings() }
    private var dirty: Bool { loaded && draft.normalized != (store.settings.brand ?? BrandSettings()).normalized }

    var body: some View {
        Form {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
            Section {
                Toggle("导出 PDF 时套用品牌", isOn: $draft.enabled)
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    Text("公司的品牌色、字体和 Logo：导出 PDF 时套用，「品牌」技能做 PPT、Word、Excel 和图表时也按这里来。关掉时导出的 PDF 和以前一样。")
                    Text(savedSummary.text).foregroundStyle(savedSummary.warn ? Color.orange : Color.secondary)
                }.appFont(.footnote)
            }
            Section {
                Button {
                    Task { await importPage() }
                } label: {
                    HStack {
                        Label("从品牌规范页导入", systemImage: "square.and.arrow.down")
                        if importing { Spacer(); ProgressView() }
                    }
                }
                .disabled(importing)
                if let candidates { candidateRows(candidates) }
            } footer: {
                if let importMsg { Text(importMsg).appFont(.footnote) }
            }
            BrandColorsSection(colors: $draft.colors)
            BrandFontsSection(fonts: $draft.fonts)
            BrandLogosSection(logos: $draft.logo, errorText: $errorText)
            BrandHeaderSection(header: $draft.header)
            BrandFooterSection(footer: $draft.footer)
            Section {
                TextField("公司全称", text: optionalText($draft.company))
            } header: {
                Text("公司")
            }
        }
        .navigationTitle("品牌")
        // 有没保存的修改时不让直接返回：换成「放弃」，确认后才丢掉
        .navigationBarBackButtonHidden(dirty)
        .interactiveDismissDisabled(dirty)
        .toolbar { saveButton }
        .confirmationDialog("放弃没保存的修改？", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { dismiss() }
        }
        .task { await load() }
    }

    @ToolbarContentBuilder
    private var saveButton: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button("保存") { save() }.disabled(!dirty)
        }
        if dirty {
            ToolbarItem(placement: .cancellationAction) {
                Button("放弃") { confirmDiscard = true }
            }
        }
    }

    // 已经保存的（不是表单里的草稿）：保存有没有生效、导出 PDF 会不会用，一眼能看到
    private var savedSummary: (text: String, warn: Bool) {
        let s = saved
        var parts: [String] = []
        let c = s.colors
        let n = [c.primary, c.heading, c.text, c.link, c.tint].compactMap { $0 }.count + (c.accents?.count ?? 0)
        if n > 0 { parts.append(String(localized: "颜色 \(n) 个")) }
        var fonts: [String] = []
        for f in [s.fonts.heading?.latin, s.fonts.heading?.cjk, s.fonts.body?.latin, s.fonts.body?.cjk] {
            if let f, !f.isEmpty, !fonts.contains(f) { fonts.append(f) }
        }
        if !fonts.isEmpty { parts.append(String(localized: "字体 \(fonts.joined(separator: " / "))")) }
        let logos = [s.logo.light != nil ? String(localized: "浅色") : nil, s.logo.dark != nil ? String(localized: "深色") : nil].compactMap { $0 }
        if !logos.isEmpty { parts.append(String(localized: "Logo \(logos.joined(separator: String(localized: "、")))")) }
        if !(s.footer.text ?? "").isEmpty { parts.append(String(localized: "页脚文字")) }
        if parts.isEmpty { return (String(localized: "已保存的品牌：还没有。"), false) }
        let list = parts.joined(separator: String(localized: "，"))
        let tail = s.enabled ? String(localized: "导出 PDF 时会套用。") : String(localized: "「导出 PDF 时套用品牌」是关着的，导出的 PDF 不会有品牌页眉、页脚和 Logo。")
        return (String(localized: "已保存的品牌：\(list)。") + " " + tail, !s.enabled)
    }

    @ViewBuilder
    private func candidateRows(_ list: [LogoCandidate]) -> some View {
        ForEach(list) { c in
            Picker(selection: Binding(get: { c.use }, set: { v in
                candidates = candidates?.map { $0.id == c.id ? LogoCandidate(id: $0.id, path: $0.path, use: v) : $0 }
            })) {
                Text("不用").tag(LogoCandidate.Use.none)
                Text("浅色背景用").tag(LogoCandidate.Use.light)
                Text("深色背景用").tag(LogoCandidate.Use.dark)
            } label: {
                Text((c.path as NSString).lastPathComponent).lineLimit(1).truncationMode(.middle)
            }
        }
        HStack {
            Button("用选中的 Logo") { Task { await useCandidates(list) } }
                .disabled(importing || !list.contains { $0.use != .none })
            Spacer()
            Button("不用", role: .cancel) { candidates = nil }.buttonStyle(.borderless)
        }
    }

    private func importPage() async {
        guard let api = cloud.api else { errorText = CloudError.notConfigured.localizedDescription; return }
        importing = true
        defer { importing = false }
        importMsg = nil
        do {
            let r = try await api.request("GET", "/brand/import", as: BrandImportResult.self)
            // 导入就是要用：顺手打开「导出 PDF 时套用品牌」
            draft.enabled = true
            let c = r.colors
            if let v = c.primary { draft.colors.primary = v }
            if let v = c.heading { draft.colors.heading = v }
            if let v = c.text { draft.colors.text = v }
            if let v = c.link { draft.colors.link = v }
            if let v = c.tint { draft.colors.tint = v }
            if let v = c.accents, !v.isEmpty { draft.colors.accents = v }
            if let f = r.fonts.heading { draft.fonts.heading = BrandSettings.Fonts.filled(f, BrandSettings.Fonts.defaultHeading) }
            if let f = r.fonts.body { draft.fonts.body = BrandSettings.Fonts.filled(f, BrandSettings.Fonts.defaultBody) }
            if let v = r.footer { draft.footer.text = v }
            if let v = r.company { draft.company = v }
            let list = r.logos.map { LogoCandidate(id: $0.id, path: $0.path, use: LogoCandidate.Use(rawValue: $0.guess ?? "") ?? .none) }
            candidates = list.isEmpty ? nil : list
            var found: [String] = []
            if [c.primary, c.heading, c.text, c.link, c.tint].contains(where: { $0 != nil }) { found.append(String(localized: "颜色")) }
            if r.fonts.heading != nil || r.fonts.body != nil { found.append(String(localized: "字体")) }
            if r.footer != nil { found.append(String(localized: "页脚文字")) }
            if r.company != nil { found.append(String(localized: "公司全称")) }
            var msg = String(localized: "已从「\(r.page)」填入：\(found.joined(separator: String(localized: "、")))。核对后点「保存」。")
            if !list.isEmpty { msg += " " + String(localized: "下面挑一下要用的 Logo。") }
            if r.template == true { msg += " " + String(localized: "这个页面开头还标着是模板，读到的可能是示例值。") }
            importMsg = msg
            errorText = nil
        } catch {
            importMsg = nil
            errorText = error.localizedDescription
        }
    }

    private func useCandidates(_ list: [LogoCandidate]) async {
        guard let api = cloud.api else { errorText = CloudError.notConfigured.localizedDescription; return }
        importing = true
        defer { importing = false }
        do {
            for c in list where c.use != .none {
                let d = try await api.raw("POST", "/brand/logo?note=" + CloudAPI.segment(c.id), body: nil, timeout: 120)
                let ref = try CloudAPI.decoder().decode(LogoUploadResult.self, from: d).logo
                if c.use == .light { draft.logo.light = ref } else { draft.logo.dark = ref }
            }
            await BrandLogos.sync(draft, api: api)
            candidates = nil
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func load() async {
        if !loaded {
            draft = store.settings.brand ?? BrandSettings()
            loaded = true
        }
        if let api = cloud.api { await BrandLogos.sync(store.settings.brand, api: api) }
    }

    private func save() {
        store.settings.brand = draft.normalized
        store.save()
        dismiss()
    }
}

/// String? 的文本框绑定：空字符串存成 nil
private func optionalText(_ b: Binding<String?>) -> Binding<String> {
    Binding(get: { b.wrappedValue ?? "" }, set: { b.wrappedValue = $0.isEmpty ? nil : $0 })
}

// MARK: 颜色

private extension Color {
    /// 6 位十六进制（不带 #）→ 颜色
    init?(brandHex: String?) {
        guard let h = brandHex.flatMap(BrandSettings.hex), let v = UInt32(h, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }

    /// 颜色 → 6 位大写十六进制
    var brandHex: String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(self).getRed(&r, green: &g, blue: &b, alpha: &a)
        let c = { (x: CGFloat) in Int((min(max(x, 0), 1) * 255).rounded()) }
        return String(format: "%02X%02X%02X", c(r), c(g), c(b))
    }
}

/// 一个颜色：取色器 + 十六进制输入（清空就是不设置）
private struct BrandColorRow: View {
    let title: LocalizedStringKey
    @Binding var hex: String?
    @State private var text = ""

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            TextField("未设置", text: $text)
                .font(.system(.body, design: .monospaced))
                .multilineTextAlignment(.trailing)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .frame(maxWidth: 96)
                .onChange(of: text) { _, v in commit(v) }
            ColorPicker("", selection: pickerBinding, supportsOpacity: false)
                .labelsHidden()
        }
        .onAppear { text = hex ?? "" }
        .onChange(of: hex) { _, v in if BrandSettings.hex(text) != v { text = v ?? "" } }
    }

    private var pickerBinding: Binding<Color> {
        Binding(get: { Color(brandHex: hex) ?? .white }, set: { hex = $0.brandHex })
    }

    private func commit(_ v: String) {
        if let h = BrandSettings.hex(v) { if h != hex { hex = h } }
        else if v.trimmingCharacters(in: .whitespaces).isEmpty { hex = nil }
    }
}

private struct BrandColorsSection: View {
    @Binding var colors: BrandSettings.Colors

    var body: some View {
        Section {
            BrandColorRow(title: "主色", hex: $colors.primary)
            BrandColorRow(title: "标题颜色", hex: $colors.heading)
            BrandColorRow(title: "正文颜色", hex: $colors.text)
            BrandColorRow(title: "链接颜色", hex: $colors.link)
            BrandColorRow(title: "浅色底纹", hex: $colors.tint)
            BrandAccentsRow(accents: $colors.accents, fallback: colors.primary)
        } header: {
            Text("颜色")
        } footer: {
            Text("主色用在标题下的线、表头和引用；浅色底纹是表头和引用的底色；强调色给图表用（按顺序，最多 6 个）。").appFont(.footnote)
        }
    }
}

private struct BrandAccentsRow: View {
    @Binding var accents: [String]?
    let fallback: String?

    private var list: [String] { accents ?? [] }

    var body: some View {
        HStack(spacing: 10) {
            Text("强调色")
            Spacer()
            ForEach(list.indices, id: \.self) { i in
                swatch(i)
            }
            if list.count < 6 {
                Button {
                    accents = list + [fallback ?? "1E3A5F"]
                } label: {
                    Image(systemName: "plus.circle")
                }
                .buttonStyle(.borderless)
            }
        }
    }

    private func swatch(_ i: Int) -> some View {
        let binding = Binding<Color>(
            get: { Color(brandHex: list.indices.contains(i) ? list[i] : nil) ?? .white },
            set: { c in
                var l = list
                if l.indices.contains(i) { l[i] = c.brandHex }
                accents = l
            })
        return ColorPicker("", selection: binding, supportsOpacity: false)
            .labelsHidden()
            .contextMenu {
                Button("删除", role: .destructive) {
                    var l = list
                    if l.indices.contains(i) { l.remove(at: i) }
                    accents = l.isEmpty ? nil : l
                }
            }
    }
}

// MARK: 字体

private struct BrandFontsSection: View {
    @Binding var fonts: BrandSettings.Fonts

    var body: some View {
        Section {
            fontField("标题（西文）", placeholder: "未设置", heading: true, \.latin)
            fontField("标题（中文）", placeholder: "未设置", heading: true, \.cjk)
            fontField("正文（西文）", placeholder: "未设置", heading: false, \.latin)
            fontField("正文（中文）", placeholder: "未设置", heading: false, \.cjk)
        } header: {
            Text("字体")
        } footer: {
            Text("默认字体规范：标题 Georgia + Noto Sans CJK SC，正文 Calibri + Noto Sans CJK SC。哪一格清空了，保存时就填回默认的。填字体在系统里的名字；导出 PDF 时没装的字体退回 Noto。").appFont(.footnote)
        }
    }

    private func fontField(_ title: LocalizedStringKey, placeholder: LocalizedStringKey, heading: Bool,
                           _ key: WritableKeyPath<BrandSettings.Font, String?>) -> some View {
        let binding = Binding<String>(
            get: { (heading ? fonts.heading : fonts.body)?[keyPath: key] ?? "" },
            set: { v in
                var f = (heading ? fonts.heading : fonts.body) ?? BrandSettings.Font()
                f[keyPath: key] = v.isEmpty ? nil : v
                let value: BrandSettings.Font? = f.isEmpty ? nil : f
                if heading { fonts.heading = value } else { fonts.body = value }
            })
        return LabeledContent(title) {
            TextField(placeholder, text: binding)
                .multilineTextAlignment(.trailing)
                .autocorrectionDisabled()
        }
    }
}

// MARK: Logo

private struct BrandLogosSection: View {
    @Binding var logos: BrandSettings.Logos
    @Binding var errorText: String?

    var body: some View {
        Section {
            BrandLogoRow(title: "浅色背景用", dark: false, logo: $logos.light, errorText: $errorText)
            BrandLogoRow(title: "深色背景用", dark: true, logo: $logos.dark, errorText: $errorText)
        } header: {
            Text("Logo")
        } footer: {
            Text("浅色背景用的印在 PDF 的白纸上；深色背景用的（通常是白色或反白版）给「品牌」技能做深色封面。支持 PNG、JPEG、WebP、SVG，不超过 2 MB。").appFont(.footnote)
        }
    }
}

private struct BrandLogoRow: View {
    let title: LocalizedStringKey
    let dark: Bool
    @Binding var logo: BrandSettings.Logo?
    @Binding var errorText: String?
    @Environment(CloudSession.self) private var cloud
    @State private var photo: PhotosPickerItem?
    @State private var pickingPhoto = false
    @State private var pickingFile = false
    @State private var busy = false
    @State private var image: UIImage?

    var body: some View {
        HStack(spacing: 12) {
            preview
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let name = logo?.name {
                    Text(verbatim: name).appFont(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer()
            menu
        }
        .task(id: logo?.hash) { image = BrandLogos.image(logo) }
        .photosPicker(isPresented: $pickingPhoto, selection: $photo, matching: .images)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            photo = nil
            Task { await uploadPhoto(item) }
        }
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.png, .jpeg, .webP, .svg]) { result in
            switch result {
            case .success(let u): Task { await uploadFile(u) }
            case .failure(let e): errorText = e.localizedDescription
            }
        }
    }

    private var preview: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 8)
                .fill(dark ? Color(red: 0.11, green: 0.15, blue: 0.2) : Color.white)
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(Color.secondary.opacity(0.25))
            previewContent
        }
        .frame(width: 96, height: 44)
    }

    @ViewBuilder
    private var previewContent: some View {
        if busy {
            ProgressView()
        } else if let image {
            Image(uiImage: image).resizable().scaledToFit().padding(8)
        } else if logo != nil {
            Image(systemName: "photo").foregroundStyle(.secondary)
        } else {
            Text("未上传").appFont(.caption).foregroundStyle(.secondary)
        }
    }

    private var menu: some View {
        Menu {
            Button { pickingPhoto = true } label: { Label("从照片选", systemImage: "photo") }
            Button { pickingFile = true } label: { Label("从文件选", systemImage: "folder") }
            if logo != nil {
                Button(role: .destructive) { logo = nil } label: { Label("删除", systemImage: "trash") }
            }
        } label: {
            Text(logo == nil ? LocalizedStringKey("上传") : LocalizedStringKey("更换"))
        }
        .disabled(busy)
    }

    private func uploadPhoto(_ item: PhotosPickerItem) async {
        guard let data = try? await item.loadTransferable(type: Data.self), let img = UIImage(data: data), let png = img.pngData() else {
            errorText = String(localized: "读不出这张图片")
            return
        }
        // 照片可能是 HEIC：统一转成 PNG（保留透明背景）
        await upload(png, name: "logo.png", mime: "image/png")
    }

    private func uploadFile(_ url: URL) async {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else {
            errorText = String(localized: "读不出这个文件")
            return
        }
        let type = UTType(filenameExtension: url.pathExtension)
        let mime = type?.preferredMIMEType ?? "application/octet-stream"
        await upload(data, name: url.lastPathComponent, mime: mime)
    }

    private func upload(_ data: Data, name: String, mime: String) async {
        guard let api = cloud.api else { errorText = CloudError.notConfigured.localizedDescription; return }
        busy = true
        defer { busy = false }
        do {
            let d = try await api.raw("POST", "/brand/logo?name=" + CloudAPI.segment(name), body: data, contentType: mime, timeout: 120)
            let ref = try CloudAPI.decoder().decode(LogoUploadResult.self, from: d).logo
            await BrandLogos.store(ref, data: data)
            errorText = nil
            logo = ref
            image = BrandLogos.image(ref)
        } catch {
            errorText = error.localizedDescription
        }
    }
}

// MARK: 页眉页脚

private extension BrandSettings.Slot {
    var label: LocalizedStringKey {
        switch self {
        case .logo: return "Logo"
        case .title: return "标题"
        case .date: return "导出日期"
        case .titleDate: return "标题 · 日期"
        case .text: return "自定义文字"
        case .hidden: return "不显示"
        }
    }
}

private struct BrandHeaderSection: View {
    @Binding var header: BrandSettings.Header

    var body: some View {
        Section {
            slotPicker("页眉左边", selection: $header.left)
            slotPicker("页眉右边", selection: $header.right)
            if header.left == .text || header.right == .text {
                TextField("页眉文字", text: optionalText($header.text))
            }
            Toggle("第一页也显示页眉", isOn: $header.firstPage)
        } header: {
            Text("页眉")
        } footer: {
            Text("默认从第二页开始；第一页标题上面放大的 Logo（有浅色背景用的 Logo 时）。").appFont(.footnote)
        }
    }

    private func slotPicker(_ title: LocalizedStringKey, selection: Binding<BrandSettings.Slot>) -> some View {
        Picker(title, selection: selection) {
            ForEach(BrandSettings.Slot.allCases) { s in
                Text(s.label).tag(s)
            }
        }
    }
}

private struct BrandFooterSection: View {
    @Binding var footer: BrandSettings.Footer

    var body: some View {
        Section {
            TextField("页脚文字（页脚中间）", text: optionalText($footer.text))
            Toggle("页脚左边显示文件夹", isOn: $footer.showFolder)
            Toggle("页脚右边显示页码", isOn: $footer.showPageNumber)
        } header: {
            Text("页脚")
        }
    }
}

import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

// 设置 > 品牌（仅云端模式）：和网页的「设置 → 品牌」一样，改的是账号设置里的 brand（BrandSettings，各设备同步）。
// 导出 PDF（服务器、网页、手机离线三条路径）和「品牌」技能都用这里的颜色、字体、Logo、页眉页脚。
// 先在表单里改，点「保存」才写进设置；Logo 选好后马上上传（POST /api/brand/logo，按内容哈希存），保存时才引用它。
// 从旧的「品牌规范」页面导入只在网页上有。

private struct LogoUploadResult: Decodable { var logo: BrandSettings.Logo }

struct BrandSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var draft = BrandSettings()
    @State private var loaded = false
    @State private var errorText: String?

    private var dirty: Bool { loaded && draft.normalized != (store.settings.brand ?? BrandSettings()).normalized }

    var body: some View {
        Form {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
            Section {
                Toggle("导出 PDF 时套用品牌", isOn: $draft.enabled)
            } footer: {
                Text("公司的品牌色、字体和 Logo：导出 PDF 时套用，「品牌」技能做 PPT、Word、Excel 和图表时也按这里来。关掉时导出的 PDF 和以前一样。").appFont(.footnote)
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
        .toolbar { saveButton }
        .task { await load() }
    }

    @ToolbarContentBuilder
    private var saveButton: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button("保存") { save() }.disabled(!dirty)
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

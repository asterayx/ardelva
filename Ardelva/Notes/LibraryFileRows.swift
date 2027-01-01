import SwiftUI

/// The header and every row switch layouts at the same width, regardless of
/// filename length. Keep room on personal rows for the attachment menu.
private struct LibraryColumns<Name: View, Modified: View, Size: View, Owner: View, Compact: View>: View {
    let enterprise: Bool
    let name: Name
    let modified: Modified
    let size: Size
    let owner: Owner
    @ScaledMetric(relativeTo: .subheadline) var dateWidth: CGFloat = 172
    @ScaledMetric(relativeTo: .subheadline) var sizeWidth: CGFloat = 92
    @ScaledMetric(relativeTo: .subheadline) var ownerWidth: CGFloat = 132
    @ViewBuilder var compact: () -> Compact

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                name.frame(minWidth: 160, idealWidth: 160, maxWidth: .infinity, alignment: .leading)
                modified.frame(width: dateWidth, alignment: .leading)
                size.frame(width: sizeWidth, alignment: .trailing)
                if enterprise { owner.frame(width: ownerWidth, alignment: .leading) }
            }
            compact()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.trailing, enterprise ? 0 : 40)
    }
}

struct LibraryFileHeader: View {
    @Environment(LibraryWorkspace.self) private var workspace
    var enterprise = false

    var body: some View {
        let name = heading("名称", .name)
        let modified = heading("修改日期", .modified)
        let size = heading("大小", .size)
        LibraryColumns(enterprise: enterprise, name: name, modified: modified, size: size,
                       owner: Text("所有者").help("空间所有者")) {
            HStack(spacing: 16) {
                name
                modified
                size
            }
        }
        .appFont(.footnote, weight: .medium)
        .foregroundStyle(Theme.secondaryInk)
        .lineLimit(1)
        .buttonStyle(.plain)
        .listRowSeparator(.visible, edges: .bottom)
    }

    private func heading(_ title: LocalizedStringKey, _ column: LibraryFileSort.Column) -> some View {
        let current = workspace.fileSort.column == column
        let ascending = workspace.fileSort.ascending
        return Button { workspace.fileSort.select(column) } label: {
            HStack(spacing: 4) {
                Text(title)
                if current {
                    Image(systemName: ascending ? "chevron.up" : "chevron.down")
                        .appFont(.caption2, weight: .semibold).accessibilityHidden(true)
                }
            }
            .foregroundStyle(current ? Theme.action : Theme.secondaryInk)
            .frame(minHeight: 30).contentShape(Rectangle())
        }
        .accessibilityValue(current ? (ascending ? Text("升序") : Text("降序")) : Text(""))
    }
}

struct LibraryFileRow: View {
    let name: String
    let symbol: String
    var icon: String?
    let modified: Date?
    let size: Int?
    var owner: String?
    var suggestion = false
    var count: Int?

    var body: some View {
        let date = modified?.formatted(date: .numeric, time: .shortened) ?? "—"
        let bytes = size.map { Int64($0).formatted(.byteCount(style: .file, spellsOutZero: false)) } ?? "—"
        LibraryColumns(enterprise: owner != nil, name: title, modified: Text(date), size: Text(bytes),
                       owner: Text(owner ?? "").help(owner ?? "")) {
            VStack(alignment: .leading, spacing: 3) {
                title
                Text([date, size == nil ? nil : bytes, owner].compactMap { $0 }.joined(separator: " · "))
                    .appFont(.caption).padding(.leading, 30)
            }
        }
        .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
        .monospacedDigit().lineLimit(1)
        .frame(minHeight: 34).contentShape(Rectangle())
        .help(name)
    }

    private var title: some View {
        HStack(spacing: 10) {
            NoteIconView(icon: icon, fallback: symbol, tint: symbol == "folder.fill" ? Theme.lake : Theme.secondaryInk)
                .frame(width: 20)
            Text(name).foregroundStyle(Theme.ink).truncationMode(.middle)
            if let count { Text(count, format: .number).appFont(.caption) }
            if suggestion {
                Circle().fill(Color.accentColor).frame(width: 7, height: 7)
                    .accessibilityLabel(Text("有记忆建议"))
            }
        }
    }
}

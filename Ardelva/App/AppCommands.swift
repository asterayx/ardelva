import SwiftUI
import UniformTypeIdentifiers

/// 菜单栏里的命令（Mac 的菜单栏、iPad 接键盘时按住 ⌘ 看到的那张表）。
/// 菜单只发命令，由最前面那个窗口的分栏根视图执行（SidebarRootView.run）
enum AppCommand {
    case newChat, newPage, newTable, daily, importFile, quickOpen, back, forward, settings
    case go(SidebarItem)
}

struct AppCommandHandler {
    let run: @MainActor (AppCommand) -> Void
}

extension FocusedValues {
    @Entry var appCommands: AppCommandHandler?
}

struct AppCommands: Commands {
    @FocusedValue(\.appCommands) private var handler

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            item("新对话", .newChat).keyboardShortcut("n", modifiers: [.command, .shift])
            item("新建页面…", .newPage).keyboardShortcut("n", modifiers: [.command, .option])
            item("新建表格", .newTable)
            item("今日手帐", .daily).keyboardShortcut("d", modifiers: [.command, .shift])
            Divider()
            item("快速打开…", .quickOpen).keyboardShortcut("k", modifiers: .command)
            item("导入 Markdown 文件…", .importFile).keyboardShortcut("o", modifiers: [.command, .shift])
        }
        CommandGroup(replacing: .appSettings) {
            item("设置…", .settings).keyboardShortcut(",", modifiers: .command)
        }
        CommandMenu("前往") {
            item("后退", .back).keyboardShortcut("[", modifiers: .command)
            item("前进", .forward).keyboardShortcut("]", modifiers: .command)
            Divider()
            item("知识库", .go(.notes)).keyboardShortcut("1", modifiers: [.command, .option])
            item("助理", .go(.chats)).keyboardShortcut("2", modifiers: [.command, .option])
            item("团队", .go(.team)).keyboardShortcut("3", modifiers: [.command, .option])
            item("计划", .go(.plan)).keyboardShortcut("4", modifiers: [.command, .option])
            Divider()
            item("记忆", .go(.memory))
            item("定时任务", .go(.tasks))
            item("运行统计", .go(.stats))
        }
    }

    private func item(_ title: LocalizedStringKey, _ command: AppCommand) -> some View {
        Button(title) { handler?.run(command) }.disabled(handler == nil)
    }
}

/// 把文件拖进来（Mac 从访达，iPad 从「文件」）。文件先复制到临时目录再交出去（系统给的地址过后可能读不到）
struct FileDrop: ViewModifier {
    let prompt: String
    let handle: @MainActor ([URL]) -> Void
    @State private var targeted = false

    func body(content: Content) -> some View {
        content
            .onDrop(of: [.fileURL], isTargeted: $targeted) { providers in
                let files = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
                guard !files.isEmpty else { return false }
                Task { @MainActor in
                    var urls: [URL] = []
                    for p in files { if let u = await Self.copy(p) { urls.append(u) } }
                    if !urls.isEmpty { handle(urls) }
                }
                return true
            }
            .overlay {
                if targeted {
                    RoundedRectangle(cornerRadius: Theme.cornerRadius)
                        .strokeBorder(Theme.action, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                        .background(Theme.actionBackground.opacity(0.85), in: RoundedRectangle(cornerRadius: Theme.cornerRadius))
                        .overlay { Label(prompt, systemImage: "square.and.arrow.down").appFont(.headline).foregroundStyle(Theme.action) }
                        .padding(8)
                        .allowsHitTesting(false)
                }
            }
    }

    private static func copy(_ p: NSItemProvider) async -> URL? {
        await withCheckedContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: UTType.data.identifier) { url, _ in
                guard let url else { c.resume(returning: nil); return }
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
                let target = dir.appendingPathComponent(url.lastPathComponent)
                do {
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    try FileManager.default.copyItem(at: url, to: target)
                    c.resume(returning: target)
                } catch {
                    c.resume(returning: nil)
                }
            }
        }
    }
}

extension View {
    func fileDrop(_ prompt: String, handle: @escaping @MainActor ([URL]) -> Void) -> some View {
        modifier(FileDrop(prompt: prompt, handle: handle))
    }
}

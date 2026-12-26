// swift-tools-version: 6.0
// 这个文件不是用来做 App 的（App 的工程由 project.yml 生成）。
// 它把 App 里不涉及界面的逻辑（Ardelva/ 下只用 Foundation 的那些文件）单独编成一个包，
// 这样这些代码可以在 Linux 上直接编译、跑测试（swift test），不需要 Mac 和模拟器：
//   - 测试就是 ArdelvaTests/ 里那一份（和服务器共用 server/test/fixtures 的对照用例）
//   - 规则本身在 ArdelvaCore.js 里（JSCore.swift 用 JavaScriptCore 运行），Linux 上用 WebKitGTK 自带的 JavaScriptCore
// Linux 上需要：apt install libjavascriptcoregtk-4.1-dev pkg-config
// 往 App 里加新的纯逻辑文件、想让它在这里也被测到时，把路径加进下面的 sources。
import PackageDescription

let package = Package(
    name: "ArdelvaLogic",
    defaultLocalization: "zh-Hans",
    platforms: [.iOS(.v17), .macOS(.v14)],
    targets: [
        .systemLibrary(name: "CJavaScriptCore", path: "swiftpm/CJavaScriptCore", pkgConfig: "javascriptcoregtk-4.1"),
        .target(
            name: "Ardelva",
            dependencies: [.target(name: "CJavaScriptCore", condition: .when(platforms: [.linux]))],
            path: "Ardelva",
            sources: [
                "Shared/CloudAccount.swift",
                "App/SidebarPages.swift",
                "Views/ChatHistory.swift",
                "Core/JSCore.swift",
                "Core/LinuxCompat.swift",
                "Notes/NotePaths.swift",
                "Notes/NoteIndex.swift",
                "Notes/NotePages.swift",
                "Notes/NotePageTypes.swift",
                "Notes/LibraryLevel.swift",
                "Notes/NoteLang.swift",
                "Notes/NoteTodo.swift",
                "Notes/NoteStructure.swift",
                "Notes/NoteProperties.swift",
                "Notes/NoteCalendarQuery.swift",
                "Notes/NoteTemplates.swift",
                "Notes/NoteJournal.swift",
                "Notes/LocalNotesAPI.swift",
                "Notes/NoteMerge.swift",
                "Notes/NoteSync.swift",
                "Memory/SectionHash.swift",
                "Notes/SpeechCutter.swift",
                "Services/CloudSpeechProtocol.swift",
                "Agent/Tools.swift",
                "Cloud/CloudModels.swift",
                "Cloud/ConfigSecretState.swift",
                "Design/ToolPresentation.swift",
                "Export/DocxWriter.swift",
                "Export/Markdown.swift",
                "Export/PptxWriter.swift",
                "Export/XlsxWriter.swift",
                "Export/ZipWriter.swift",
                "Memory/MemoryModels.swift",
                "Models/BrandSettings.swift",
                "Models/JSONValue.swift",
                "Models/Models.swift",
                "Models/Services.swift",
                "Notes/LineDiff.swift",
                "Notes/NoteAnchor.swift",
                "Notes/NoteBrand.swift",
                "Notes/NoteBrandSelection.swift",
                "Shared/AppGroup.swift",
                "Shared/AppLanguage.swift",
                "Shared/ExportStore.swift",
                "Shared/Inbox.swift",
                "Shared/SharedConfig.swift",
                "Shared/WidgetSnapshot.swift",
            ],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "ArdelvaTests",
            dependencies: ["Ardelva"],
            path: "ArdelvaTests",
            sources: [
                "CloudAccountTests.swift",
                "NoteBrandSelectionTests.swift",
                "ChatHistoryTests.swift",
                "SidebarPagesTests.swift",
                "FixtureSupport.swift",
                "ConfigSecretStateTests.swift",
                "TodoFixtureTests.swift",
                "StructureFixtureTests.swift",
                "PropertiesFixtureTests.swift",
                "CalendarQueryFixtureTests.swift",
                "TemplateFixtureTests.swift",
                "SectionHashFixtureTests.swift",
                "JournalTests.swift",
                "LibraryLevelTests.swift",
                "LocalNotesTests.swift",
                "NoteSyncTests.swift",
                "SpeechCutterFixtureTests.swift",
                "CloudSpeechProtocolTests.swift",
                "NoteIndexTests.swift",
                "PagesFixtureTests.swift",
                "SharedLogicTests.swift",
                "DesignTokenTests.swift",
            ],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)

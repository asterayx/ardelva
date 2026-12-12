import Foundation
#if canImport(JavaScriptCore)
import JavaScriptCore
#else
import CJavaScriptCore
#endif

/// 和服务器、网页共用的规则（待办、模板、查询等）：App 不再用 Swift 重写一遍，
/// 而是用系统自带的 JavaScriptCore 运行服务器那份 TypeScript 打包成的 ArdelvaCore.js（在 server/ 下 npm run core:build，
/// 源码在 server/core 和 server/src/notes）。文件打在 App 里，不联网，离线可用。
///
/// 调用方式：`JSCore.call("todo.parse", md)`，参数和返回值经过 JSON（Swift 这边是 Codable）。
/// 只用 JavaScriptCore 的 C 接口：Linux 上的 WebKitGTK 有一模一样的接口，
/// 所以这一层和上面的规则可以在 Linux 上直接编译、测试（仓库根目录的 Package.swift），不需要 Mac。
final class JSCore: @unchecked Sendable {
    static let shared = JSCore()
    /// 第二个引擎，给笔记同步用：同步在后台线程上跑、每一步都要核对整个笔记库，用同一个引擎的话
    /// 界面上的调用（待办、属性等）得排在它后面等，界面就卡了
    static let background = JSCore()

    /// ArdelvaCore.js 的位置。默认在 App 包里；测试时（Linux、swift test）用环境变量或仓库里的文件
    nonisolated(unsafe) static var scriptURL: URL? = {
        if let p = ProcessInfo.processInfo.environment["ARDELVA_CORE_JS"] { return URL(fileURLWithPath: p) }
        if let u = Bundle.main.url(forResource: "ArdelvaCore", withExtension: "js") { return u }
        #if canImport(Darwin)
        // 测试包里的 Bundle.main 不一定是 App：从所有包里找
        for b in Bundle.allBundles + Bundle.allFrameworks {
            if let u = b.url(forResource: "ArdelvaCore", withExtension: "js") { return u }
        }
        #endif
        // 从源码运行（swift test）：仓库里的 Ardelva/Resources/ArdelvaCore.js
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let local = repo.appendingPathComponent("Resources/ArdelvaCore.js")
        return FileManager.default.fileExists(atPath: local.path) ? local : nil
    }()

    enum Failure: Error, CustomStringConvertible {
        case missingScript
        case script(String)
        case method(String, String)
        var description: String {
            switch self {
            case .missingScript: return "ArdelvaCore.js not found"
            case .script(let m): return "ArdelvaCore.js: \(m)"
            case .method(let name, let m): return "\(name): \(m)"
            }
        }
    }

    // 一个引擎实例同一时间只能有一个线程在用：所有调用排队（可重入：规则回调 App 时还在同一个线程上）
    private let lock = NSRecursiveLock()
    private var context: JSGlobalContextRef?
    private var callFunction: JSObjectRef?
    private var loadError: Failure?

    deinit {
        if let context { JSGlobalContextRelease(context) }
    }

    // MARK: 调用

    /// 调用一个方法，返回值按 T 解码。出错（文件缺失、方法里抛错、结果对不上 T）时返回 nil 并记日志：
    /// 规则是确定的纯函数，出错只可能是打包或代码问题，由测试发现，不让界面崩溃
    static func call<T: Decodable>(_ name: String, _ args: (any Encodable)?..., as type: T.Type = T.self) -> T? {
        do { return try shared.invoke(name, args) }
        catch {
            report(name, error)
            return nil
        }
    }

    /// 同上，出错时抛出（测试、需要区分「结果是 null」和「出错」的地方用）
    static func tryCall<T: Decodable>(_ name: String, _ args: (any Encodable)?..., as type: T.Type = T.self) throws -> T? {
        try shared.invoke(name, args)
    }

    /// 最近一次出错（测试里检查没有静默失败）
    nonisolated(unsafe) private(set) static var lastError: String?

    private static func report(_ name: String, _ error: any Error) {
        let text = "JSCore \(name): \(error)"
        lastError = text
        #if DEBUG
        print(text)
        #endif
    }

    private struct Box: Encodable {
        let value: (any Encodable)?
        func encode(to encoder: any Encoder) throws {
            if let value { try value.encode(to: encoder) } else {
                var c = encoder.singleValueContainer()
                try c.encodeNil()
            }
        }
    }

    private struct Reply<T: Decodable>: Decodable {
        var ok: T?
        var error: String?
    }

    /// 在这个引擎上调用（JSCore.background 用）；出错时抛出
    func tryInvoke<T: Decodable>(_ name: String, _ args: (any Encodable)?..., as type: T.Type = T.self) throws -> T? {
        try invoke(name, args)
    }

    private func invoke<T: Decodable>(_ name: String, _ args: [(any Encodable)?]) throws -> T? {
        #if DEBUG
        // 在主线程上慢的调用记下来（界面卡顿时看日志找原因）
        let t0 = DispatchTime.now().uptimeNanoseconds
        defer {
            let ms = (DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000
            if ms >= 30, Thread.isMainThread { print("[Ardelva 慢] JSCore \(name) \(ms) ms（主线程）") }
        }
        #endif
        let data = try JSONEncoder().encode(args.map(Box.init))
        let out = try callRaw(name, argsJSON: String(decoding: data, as: UTF8.self))
        let reply = try JSONDecoder().decode(Reply<T>.self, from: Data(out.utf8))
        if let e = reply.error { throw Failure.method(name, e) }
        return reply.ok
    }

    /// 最底下的一层：方法名和 JSON 参数数组 → 结果 JSON（{"ok": …} 或 {"error": …}）
    func callRaw(_ name: String, argsJSON: String) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        try load()
        guard let context, let callFunction else { throw loadError ?? Failure.missingScript }
        let a = Self.jsString(name), b = Self.jsString(argsJSON)
        defer { JSStringRelease(a); JSStringRelease(b) }
        // 两个参数在交给引擎之前要先「保护」起来：垃圾回收只看得到栈上的值，看不到 Swift 数组（在堆上）里的。
        // 不保护的话，建第二个字符串（参数 JSON 可能很大）时触发回收，就会把刚建好的方法名收走，
        // 之后 ArdelvaCore.call 里的 hasOwnProperty(name) 读到的是已经释放的内存，App 崩溃
        // （EXC_BAD_ACCESS，JSRopeString::resolveToBuffer）
        guard let nameValue = JSValueMakeString(context, a) else { throw Failure.method(name, "no memory") }
        JSValueProtect(context, nameValue)
        defer { JSValueUnprotect(context, nameValue) }
        guard let argsValue = JSValueMakeString(context, b) else { throw Failure.method(name, "no memory") }
        JSValueProtect(context, argsValue)
        defer { JSValueUnprotect(context, argsValue) }
        var argv: [JSValueRef?] = [nameValue, argsValue]
        var exception: JSValueRef?
        let result = JSObjectCallAsFunction(context, callFunction, nil, argv.count, &argv, &exception)
        if let exception { throw Failure.method(name, Self.string(context, exception)) }
        guard let result else { throw Failure.method(name, "no result") }
        return Self.string(context, result)
    }

    // MARK: 规则向 App 要东西

    /// 规则包里用 host("名字", 参数…) 调过来的函数（server/core/host.ts）：读写笔记文件等和本机有关的事。
    /// 参数是 JSON 数组解出来的值，返回值会转成 JSON（nil 是 null）；抛错时规则那边收到同样的错。
    /// 调用是同步的，在发起 JSCore.call 的那个线程上执行
    static func provide(_ name: String, _ handler: @escaping ([Any]) throws -> Any?) {
        hostLock.lock()
        hostHandlers[name] = handler
        hostLock.unlock()
    }

    private static let hostLock = NSLock()
    nonisolated(unsafe) private static var hostHandlers: [String: ([Any]) throws -> Any?] = [:]

    private static func answerHost(_ name: String, _ argsJSON: String) -> String {
        hostLock.lock()
        let handler = hostHandlers[name]
        hostLock.unlock()
        func json(_ v: [String: Any]) -> String {
            guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed]) else { return "{\"error\":\"result is not JSON\"}" }
            return String(decoding: d, as: UTF8.self)
        }
        guard let handler else { return json(["error": "unknown host function: \(name)"]) }
        let args = (try? JSONSerialization.jsonObject(with: Data(argsJSON.utf8), options: [.fragmentsAllowed])) as? [Any] ?? []
        do { return json(["ok": try handler(args) ?? NSNull()]) }
        catch { return json(["error": "\(error)"]) }
    }

    /// globalThis.ArdelvaHost.call(名字, JSON 参数数组) → JSON 结果
    private static let hostCallback: JSObjectCallAsFunctionCallback = { ctx, _, _, argc, argv, _ in
        guard let ctx else { return nil }
        guard argc >= 2, let argv, let a = argv[0], let b = argv[1] else { return JSValueMakeUndefined(ctx) }
        let out = JSCore.jsString(JSCore.answerHost(JSCore.string(ctx, a), JSCore.string(ctx, b)))
        defer { JSStringRelease(out) }
        return JSValueMakeString(ctx, out)
    }

    private static func installHost(_ ctx: JSGlobalContextRef) {
        let hostName = jsString("ArdelvaHost"), callName = jsString("call")
        defer { JSStringRelease(hostName); JSStringRelease(callName) }
        let host = JSObjectMake(ctx, nil, nil)
        let fn = JSObjectMakeFunctionWithCallback(ctx, callName, hostCallback)
        JSObjectSetProperty(ctx, host, callName, fn, JSPropertyAttributes(kJSPropertyAttributeNone), nil)
        JSObjectSetProperty(ctx, JSContextGetGlobalObject(ctx), hostName, host, JSPropertyAttributes(kJSPropertyAttributeNone), nil)
    }

    // MARK: 加载

    private func load() throws {
        if context != nil { return }
        if let loadError { throw loadError }
        do {
            guard let url = Self.scriptURL, let source = try? String(contentsOf: url, encoding: .utf8) else { throw Failure.missingScript }
            guard let ctx = JSGlobalContextCreate(nil) else { throw Failure.script("cannot create context") }
            Self.installHost(ctx)
            let script = Self.jsString(source)
            defer { JSStringRelease(script) }
            var exception: JSValueRef?
            JSEvaluateScript(ctx, script, nil, nil, 1, &exception)
            if let exception {
                let message = Self.string(ctx, exception)
                JSGlobalContextRelease(ctx)
                throw Failure.script(message)
            }
            // globalThis.ArdelvaCore.call
            guard let core = Self.property(ctx, JSContextGetGlobalObject(ctx), "ArdelvaCore"),
                  let fn = Self.property(ctx, core, "call"), JSObjectIsFunction(ctx, fn) else {
                JSGlobalContextRelease(ctx)
                throw Failure.script("ArdelvaCore.call is missing")
            }
            JSValueProtect(ctx, fn)
            context = ctx
            callFunction = fn
        } catch let e as Failure {
            loadError = e
            throw e
        }
    }

    private static func property(_ ctx: JSContextRef, _ object: JSObjectRef?, _ name: String) -> JSObjectRef? {
        guard let object else { return nil }
        let key = JSStringCreateWithUTF8CString(name)
        defer { JSStringRelease(key) }
        guard let v = JSObjectGetProperty(ctx, object, key, nil), JSValueIsObject(ctx, v) else { return nil }
        return JSValueToObject(ctx, v, nil)
    }

    /// 按 UTF-16 传（和 JavaScript 的字符串一样），文字里有 U+0000 也不会被截断
    fileprivate static func jsString(_ s: String) -> JSStringRef {
        let units = Array(s.utf16)
        return units.withUnsafeBufferPointer { JSStringCreateWithCharacters($0.baseAddress, $0.count) }
    }

    fileprivate static func string(_ ctx: JSContextRef, _ value: JSValueRef) -> String {
        guard let s = JSValueToStringCopy(ctx, value, nil) else { return "" }
        defer { JSStringRelease(s) }
        guard let p = JSStringGetCharactersPtr(s) else { return "" }
        return String(decoding: UnsafeBufferPointer(start: p, count: JSStringGetLength(s)), as: UTF16.self)
    }
}

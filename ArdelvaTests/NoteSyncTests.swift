import XCTest
@testable import Ardelva

// 同步（Ardelva/Notes/NoteSync.swift）：规则是共用规则包里的（server/core/sync.ts，服务器那边的测试 test/note-sync.test.ts
// 对着真正的服务器逻辑跑各种离线、冲突的情况），这里检查 Swift 这一层：真的文件夹、真的 JavaScriptCore，
// 规则一步一步要请求，这里发给一个很简单的假服务器。
final class NoteSyncTests: XCTestCase {
    private var root: URL!
    private var files: NoteSync.Files!
    private let server = FakeServer()

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("ardelva-sync-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        files = .folder(root, sha256: sha256Hex)
    }

    func testAccountChangeRequiresEmptyFolder() throws {
        let backup = root.appendingPathExtension("backup")
        defer { try? FileManager.default.removeItem(at: backup) }
        try put("old.md", Data("old".utf8))
        let failure = CocoaError(.fileWriteNoPermission)
        XCTAssertThrowsError(try NoteSync.prepareFolder(root, backup: backup, list: { _ in throw failure }))
        XCTAssertThrowsError(try NoteSync.prepareFolder(root, backup: backup, move: { _, _ in throw failure }))
        XCTAssertThrowsError(try NoteSync.prepareFolder(root, backup: backup, create: { _ in throw failure }))
        XCTAssertEqual(files.data("old.md"), Data("old".utf8))
        XCTAssertTrue(try NoteSync.prepareFolder(root, backup: backup))
        XCTAssertTrue(files.list().isEmpty)
        XCTAssertEqual(try Data(contentsOf: backup.appendingPathComponent("old.md")), Data("old".utf8))
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        XCTAssertNil(JSCore.lastError)
    }

    private func put(_ path: String, _ data: Data) throws {
        let u = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: u)
    }
    private func put(_ path: String, _ text: String) throws { try put(path, Data(text.utf8)) }
    private func read(_ path: String) -> String? { try? String(contentsOf: root.appendingPathComponent(path), encoding: .utf8) }

    @MainActor private func sync(_ state: NoteSync.State = .init(), allow: Bool = false, transport: NoteSync.Transport? = nil) async throws -> NoteSync.Outcome {
        try await NoteSync.run(files: files, state: state, allowMassDelete: allow, transport: transport ?? server.transport)
    }

    @MainActor func testUploadsLocalFilesThenNothingToDo() async throws {
        try put("日记/今天.md", "# 今天\n\n- [ ] 买菜\n")
        try put("附件/图.png", Data([1, 2, 3, 250]))
        let r = try await sync()
        XCTAssertNil(r.error)
        XCTAssertEqual(Set(r.state.entries.values.map(\.path)), ["日记/今天.md", "附件/图.png"])
        XCTAssertEqual(server.text("日记/今天.md"), "# 今天\n\n- [ ] 买菜\n")
        XCTAssertEqual(server.note("附件/图.png")?.data, Data([1, 2, 3, 250]))
        XCTAssertEqual(server.note("附件/图.png")?.type, "image/png")
        XCTAssertEqual(r.state.entries.values.first { $0.path == "附件/图.png" }?.hash, sha256Hex(Data([1, 2, 3, 250])))
        let before = server.requests.count
        let again = try await sync(r.state)
        XCTAssertEqual(server.requests.count - before, 1, "没有变化时只问一次有没有新东西")
        XCTAssertEqual(again.written, [])
        XCTAssertTrue(again.massDeleteKnown)
        XCTAssertNil(again.pendingMassDelete)
    }

    @MainActor func testDownloadsServerNotesAndFollowsLocalEditsAndDeletes() async throws {
        server.add("项目/计划.md", Data("# 计划\n".utf8))
        server.add("附件/a.bin", Data([9, 8, 7]))
        var r = try await sync()
        XCTAssertEqual(read("项目/计划.md"), "# 计划\n")
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("附件/a.bin")), Data([9, 8, 7]))
        XCTAssertEqual(Set(r.written), ["项目/计划.md", "附件/a.bin"])
        // 本机改一篇、删一个
        try put("项目/计划.md", "# 计划\n\n新加的一行\n")
        try FileManager.default.removeItem(at: root.appendingPathComponent("附件/a.bin"))
        r = try await sync(r.state)
        XCTAssertNil(r.error)
        XCTAssertEqual(server.text("项目/计划.md"), "# 计划\n\n新加的一行\n")
        XCTAssertNil(server.note("附件/a.bin"))
        XCTAssertEqual(r.state.entries.values.first { $0.path == "项目/计划.md" }?.rev, 2)
        XCTAssertNil(r.state.entries.values.first { $0.path == "附件/a.bin" })
    }

    @MainActor func testRenameAndEditWithRestart() async throws {
        let original = server.add("old.md", Data("v1".utf8))
        let initial = try await sync()
        var pending = NoteSync.Pending()
        pending.record("old.md", to: "new.md", entries: initial.state.entries)
        XCTAssertTrue(files.move("old.md", "new.md"))
        try put("new.md", "v2")
        var snapshot = initial.state
        let sent = try JSONDecoder().decode(NoteSync.Pending.self, from: JSONEncoder().encode(pending))
        snapshot.identities = sent.identities
        let result = try await sync(snapshot)
        XCTAssertNil(result.error)
        XCTAssertEqual(server.note("new.md")?.id, original.id)
        XCTAssertEqual(server.text("new.md"), "v2")
        pending.record("new.md", entries: result.state.entries)
        pending.acknowledge(sent, previous: snapshot.entries, result: result, files: files)
        XCTAssertEqual(pending.items.count, 1)
    }

    @MainActor func testDeletionPreservesLocalDraftOutsideScan() async throws {
        let original = server.add("gone.md", Data("v1".utf8))
        let initial = try await sync()
        try put("gone.md", "offline")
        _ = try await server.transport.json("DELETE", "/notes/file?id=" + original.id, nil)
        let result = try await sync(initial.state)
        XCTAssertEqual(result.notices.first?.kind, "recovery")
        XCTAssertEqual(read(try XCTUnwrap(result.notices.first?.copy)), "offline")
        XCTAssertTrue(files.list().isEmpty)
        _ = try await sync(result.state)
        XCTAssertNil(server.note("gone.md"))
    }

    @MainActor func testOfflineKeepsWhatWasDone() async throws {
        try put("a.md", "甲\n")
        try put("b.md", "乙\n")
        final class Count: @unchecked Sendable { var n = 0 }
        let puts = Count()
        var t = server.transport
        let real = t.json
        t.json = { method, path, body in
            if method == "PUT" { puts.n += 1; if puts.n == 2 { throw URLError(.notConnectedToInternet) } }
            return try await real(method, path, body)
        }
        let r = try await sync(transport: t)
        XCTAssertNotNil(r.error)
        XCTAssertNil(r.error?.status)
        XCTAssertTrue(r.underlying is URLError)
        XCTAssertEqual(r.state.entries.count, 1, "已经传上去的那一篇记下了")
        let again = try await sync(r.state)
        XCTAssertNil(again.error)
        XCTAssertEqual(again.state.entries.count, 2)
        XCTAssertEqual(server.notes.count, 2)
    }

    @MainActor func testPartialSyncOnlyAcknowledgesConfirmedUnchangedItems() async throws {
        var pending = NoteSync.Pending()
        for i in 1...14 {
            let path = String(format: "%02d.md", i)
            try put(path, "v1")
            pending.record(path, entries: [:])
        }
        let sent = pending
        var transport = server.transport
        let real = transport.json
        transport.json = { method, path, body in
            if method == "PUT", body?.contains("14.md") == true { throw URLError(.timedOut) }
            return try await real(method, path, body)
        }
        let result = try await sync(.init(identities: sent.identities), transport: transport)
        XCTAssertNotNil(result.error)
        XCTAssertEqual(result.state.entries.count, 13)
        try put("01.md", "v2")
        pending.record("02.md", entries: result.state.entries)
        pending.acknowledge(sent, previous: [:], result: result, files: files)
        XCTAssertEqual(Set(pending.identities.keys), ["01.md", "02.md", "14.md"])

        var next = result.state
        next.identities = pending.identities
        let retry = try await sync(next)
        XCTAssertNil(retry.error)
        let retried = pending
        pending.acknowledge(retried, previous: next.entries, result: retry, files: files)
        XCTAssertTrue(pending.items.isEmpty)
        XCTAssertEqual(server.notes.count, 14)
        XCTAssertEqual(server.text("01.md"), "v2")
    }

    @MainActor func testRemoteUpdateRestoredAfterLocalDeleteSettlesPendingChange() async throws {
        let file = server.add("a.md", Data("v1".utf8))
        let initial = try await sync()
        var pending = NoteSync.Pending()
        pending.record("a.md", delete: true, entries: initial.state.entries)
        let sent = pending
        files.remove("a.md")
        server.add("a.md", Data("v2".utf8), id: file.id)
        let result = try await sync(initial.state)
        XCTAssertNil(result.error)
        XCTAssertEqual(read("a.md"), "v2")
        pending.acknowledge(sent, previous: initial.state.entries, result: result, files: files)
        XCTAssertTrue(pending.items.isEmpty)
        XCTAssertEqual(server.text("a.md"), "v2")
    }

    @MainActor func testServerErrorCarriesStatus() async throws {
        var t = server.transport
        t.json = { _, _, _ in (401, Data(#"{"error":"登录已过期"}"#.utf8)) }
        let r = try await sync(transport: t)
        XCTAssertEqual(r.error, NoteSync.Failure(status: 401, message: "登录已过期"))
        XCTAssertFalse(r.massDeleteKnown)
    }

    @MainActor func testForgetMissing() throws {
        try put("在.md", "x")
        let state = NoteSync.State(seq: 9, entries: [
            "A": .init(id: "A", path: "在.md", kind: "md", rev: 1, hash: "h"),
            "B": .init(id: "B", path: "不在了.md", kind: "md", rev: 1, hash: "h"),
        ])
        let s = NoteSync.forgetMissing(files: files, state: state)
        XCTAssertEqual(s.seq, 0)
        XCTAssertEqual(Array(s.entries.keys), ["A"])
    }

    func testMerge() {
        let base = "一\n\n二\n\n三\n"
        XCTAssertEqual(NoteMerge.merge3(base: base, ours: base.replacingOccurrences(of: "一", with: "一改"), theirs: base.replacingOccurrences(of: "三", with: "三改")), "一改\n\n二\n\n三改\n")
        XCTAssertNil(NoteMerge.merge3(base: "时间：周一\n", ours: "时间：周二\n", theirs: "时间：周三\n"))
        let d = NoteMerge.diff(["a", "b", "c"], ["a", "x", "c"])
        XCTAssertEqual(d.count, 1)
        XCTAssertEqual(d.first?.start, 1)
        XCTAssertEqual(d.first?.end, 2)
        XCTAssertEqual(d.first?.lines, ["x"])
        XCTAssertEqual(NoteMerge.absorbCopies("# 稿\n\n第一句\n", [("稿（冲突副本 手机 12-10 0930）.md", "# 稿\n\n第一句\n\n副本里多的一句\n")]), "# 稿\n\n第一句\n\n副本里多的一句\n")
    }
}

/// 很简单的假服务器：按路径存内容，记版本号和变化序号（不做合并，合并在服务器那边的测试里测）
private final class FakeServer: @unchecked Sendable {
    struct Note { var id: String; var path: String; var kind: String; var rev: Int; var seq: Int; var data: Data; var type: String; var deleted = false }
    var notes: [String: Note] = [:]
    var seq = 0
    var requests: [String] = []

    func note(_ path: String) -> Note? { notes.values.first { $0.path == path && !$0.deleted } }
    func text(_ path: String) -> String? { note(path).map { String(decoding: $0.data, as: UTF8.self) } }

    @discardableResult
    func add(_ path: String, _ data: Data, id: String? = nil, type: String = "") -> Note {
        seq += 1
        var n = id.flatMap { notes[$0] } ?? note(path) ?? Note(id: id ?? UUID().uuidString, path: path, kind: path.hasSuffix(".md") ? "md" : "file", rev: 0, seq: 0, data: data, type: type)
        n.rev += 1; n.seq = seq; n.data = data; n.path = path; n.type = type; n.deleted = false
        notes[n.id] = n
        return n
    }

    private func meta(_ n: Note) -> [String: Any] {
        ["id": n.id, "path": n.path, "kind": n.kind, "rev": n.rev, "seq": n.seq, "hash": sha256Hex(n.data), "size": n.data.count,
         "mtime": 0, "deleted": n.deleted, "title": "", "tags": [String]()]
    }
    private func json(_ v: Any, _ status: Int = 200) -> (status: Int, body: Data) { (status, try! JSONSerialization.data(withJSONObject: v)) }
    private func query(_ path: String) -> [String: String] {
        var out: [String: String] = [:]
        for q in URLComponents(string: "http://x" + path)?.queryItems ?? [] { out[q.name] = q.value }
        return out
    }

    var transport: NoteSync.Transport {
        NoteSync.Transport(
            json: { [self] method, path, body in
                requests.append("\(method) \(path)")
                let q = query(path)
                let route = String(path.split(separator: "?")[0])
                let b = body.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] } ?? [:]
                switch (method, route) {
                case ("GET", "/notes"):
                    let since = Int(q["since"] ?? "") ?? 0
                    return json(["seq": seq, "changes": notes.values.filter { $0.seq > since }.sorted { $0.seq < $1.seq }.map(meta)])
                case ("PUT", "/notes/file"):
                    let n = add(b["path"] as? String ?? "", Data((b["content"] as? String ?? "").utf8), id: b["id"] as? String)
                    return json(["note": meta(n)])
                case ("POST", "/notes/move"):
                    guard let id = b["id"] as? String, let n = notes[id], let dest = b["to"] as? String,
                          n.rev == b["baseRev"] as? Int, n.path == b["from"] as? String else { return json(["error":"stale"],409) }
                    return json(["moved":[meta(add(dest, n.data, id: id))], "relinked":[]])
                case ("POST", "/notes/dir"):
                    var n = add(b["path"] as? String ?? "", Data())
                    n.kind = "dir"
                    notes[n.id] = n
                    return json(["note": meta(n)])
                case ("GET", "/notes/file"):
                    guard let n = notes[q["id"] ?? ""], !n.deleted else { return json(["error": "笔记不存在"], 404) }
                    return json(["note": meta(n), "content": String(decoding: n.data, as: UTF8.self)])
                case ("DELETE", "/notes/file"):
                    guard var n = notes[q["id"] ?? ""], !n.deleted else { return json(["error": "笔记不存在"], 404) }
                    seq += 1
                    n.deleted = true; n.seq = seq
                    notes[n.id] = n
                    return json(["deleted": [meta(n)]])
                default:
                    return json(["error": "not found"], 404)
                }
            },
            download: { [self] path in
                requests.append("GET \(path)")
                guard let n = notes[query(path)["id"] ?? ""], !n.deleted else { return json(["error": "文件不存在"], 404) }
                return (200, n.data)
            },
            upload: { [self] path, data, type in
                requests.append("PUT \(path)")
                let q = query(path)
                return json(["note": meta(add(q["path"] ?? "", data, id: q["id"], type: type))])
            })
    }
}

/// SHA-256（测试用：Linux 上没有 CryptoKit；App 里用系统的）
func sha256Hex(_ data: Data) -> String {
    let k: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]
    var h: [UInt32] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    var m = [UInt8](data)
    let bits = UInt64(m.count) * 8
    m.append(0x80)
    while m.count % 64 != 56 { m.append(0) }
    for i in (0..<8).reversed() { m.append(UInt8((bits >> (UInt64(i) * 8)) & 0xff)) }
    func rotr(_ x: UInt32, _ n: UInt32) -> UInt32 { (x >> n) | (x << (32 - n)) }
    for chunk in stride(from: 0, to: m.count, by: 64) {
        var w = [UInt32](repeating: 0, count: 64)
        for i in 0..<16 {
            w[i] = UInt32(m[chunk + i * 4]) << 24 | UInt32(m[chunk + i * 4 + 1]) << 16 | UInt32(m[chunk + i * 4 + 2]) << 8 | UInt32(m[chunk + i * 4 + 3])
        }
        for i in 16..<64 {
            let s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3)
            let s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10)
            w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
        }
        var a = h
        for i in 0..<64 {
            let s1 = rotr(a[4], 6) ^ rotr(a[4], 11) ^ rotr(a[4], 25)
            let ch = (a[4] & a[5]) ^ (~a[4] & a[6])
            let t1 = a[7] &+ s1 &+ ch &+ k[i] &+ w[i]
            let s0 = rotr(a[0], 2) ^ rotr(a[0], 13) ^ rotr(a[0], 22)
            let maj = (a[0] & a[1]) ^ (a[0] & a[2]) ^ (a[1] & a[2])
            let t2 = s0 &+ maj
            a = [t1 &+ t2, a[0], a[1], a[2], a[3] &+ t1, a[4], a[5], a[6]]
        }
        for i in 0..<8 { h[i] = h[i] &+ a[i] }
    }
    return h.map { String(format: "%08x", $0) }.joined()
}

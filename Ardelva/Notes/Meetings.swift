import AVFoundation
import EventKit
import Foundation
import UniformTypeIdentifiers
import Network
import UIKit
import UserNotifications

// 会议笔记（iOS）：和网页一样，一场会议 = 会议笔记 + 转写稿，由服务器建、转写、整理（见 server/PROTOCOL.md「会议笔记」）。
// 手机上录的是现场的声音（一轨，不分「我 / 对方」）：在停顿处切段（15～30 秒，见 SpeechCutter，和网页、Mac 录音助手同一套），
// 每段一个 m4a（Mac/TrackWriter.swift，和录音助手共用），先存到磁盘队列，再按顺序上传；
// 断网、被杀掉都不丢，下次打开接着传。录音在后台、锁屏时继续（UIBackgroundModes: audio）；
// 来电等打断时这一段先存下，提示用户回来继续。

struct CloudMeeting: Codable, Identifiable, Hashable {
    /// retryable：没转写成、录音还在、可以重新转写的段（旧服务器没有）
    struct Chunks: Codable, Hashable { var pending: Int; var done: Int; var failed: Int; var recordedMs: Int; var retryable: Int? }
    var id: String
    var eventKey: String?
    var title: String
    var start: Double?
    var noteId: String
    var notePath: String?
    var transcriptId: String
    var transcriptPath: String?
    var chunks: Chunks
    /// 导入的音频：还在切分的个数、切分失败的文件（旧服务器没有）
    struct Imports: Codable, Hashable {
        struct Failed: Codable, Hashable { var name: String; var error: String }
        var pending: Int
        var failed: [Failed]
    }
    var imports: Imports?
    /// 这个会议录音时显示不显示实时字幕：nil 跟着设置（旧服务器没有）
    var captions: Bool?
}

enum MeetingAPI {
    /// 中文的默认会议文件夹（各语言的默认名见 NoteLang.name(.meetings)）
    static let defaultFolder = NoteLang.zh.name(.meetings)

    struct Input: Encodable {
        var eventKey: String?
        var noteId: String?
        var expectedRev: Int?
        var notePath: String?
        var title: String?
        var start: Double?
        var end: Double?
        var allDay: Bool?
        var calendar: String?
        var location: String?
        var attendees: [String]?
        /// 参会人的名字和邮箱：服务器用来认出知识库里的人页、组织页，写成 [[链接]]
        var people: [Person]?
        struct Person: Encodable { var name: String?; var email: String? }
    }
    struct Opened: Decodable { var meeting: CloudMeeting; var created: Bool }
    private struct List: Decodable { var meetings: [CloudMeeting] }
    private struct One: Decodable { var meeting: CloudMeeting }
    private struct Imported: Decodable { var lines: Int }

    static func list(_ api: CloudAPI) async throws -> [CloudMeeting] {
        try await api.request("GET", "/meetings", as: List.self).meetings
    }
    static func open(_ api: CloudAPI, _ input: Input) async throws -> Opened {
        let result = try await api.request("POST", "/meetings", body: input, as: Opened.self)
        guard let current = ServerAssist.current(), CloudAccount.endpoint(current.base) == api.base,
              current.token == api.token else { throw CancellationError() }
        return result
    }
    static func get(_ api: CloudAPI, _ id: String) async throws -> CloudMeeting {
        try await api.request("GET", "/meetings/\(CloudAPI.segment(id))", as: One.self).meeting
    }
    static func importText(_ api: CloudAPI, _ id: String, text: String) async throws -> Int {
        try await api.request("POST", "/meetings/\(CloudAPI.segment(id))/import", body: ["text": text], as: Imported.self).lines
    }
    static func importFile(_ api: CloudAPI, _ id: String, data: Data, name: String) async throws -> Int {
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "name", value: name)]
        let type = name.lowercased().hasSuffix(".docx")
            ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "text/plain"
        let d = try await api.raw("POST", "/meetings/\(CloudAPI.segment(id))/import?" + (q.percentEncodedQuery ?? ""), body: data, contentType: type, timeout: 120)
        return try CloudAPI.decoder().decode(Imported.self, from: d).lines
    }

    /// 导入音频文件：直接从文件上传（大文件不读进内存），服务器切成 30 秒一段，和录音一样转写进转写稿
    static func importAudio(_ api: CloudAPI, _ id: String, file: URL, name: String) async throws {
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "name", value: name)]
        let type = UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        var req = try api.authorizedRequest("POST", "/meetings/\(CloudAPI.segment(id))/audio?" + (q.percentEncodedQuery ?? ""), contentType: type)
        req.timeoutInterval = 900
        let (data, resp) = try await URLSession.shared.upload(for: req, fromFile: file)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
                ?? (code == 413 ? String(localized: "文件太大") : String(data: data.prefix(300), encoding: .utf8) ?? "")
            throw CloudError.http(code, msg)
        }
    }
    private struct CaptionsBody: Encodable { var captions: Bool? }
    /// 这个会议显示不显示实时字幕（nil：跟着设置）
    static func setCaptions(_ api: CloudAPI, _ id: String, _ on: Bool?) async throws -> CloudMeeting {
        try await api.request("PATCH", "/meetings/\(CloudAPI.segment(id))", body: CaptionsBody(captions: on), as: One.self).meeting
    }
    /// 重新转写没转写成的段
    static func retry(_ api: CloudAPI, _ id: String) async throws {
        try await api.perform("POST", "/meetings/\(CloudAPI.segment(id))/retry", body: [String: String]())
    }
    static func clearAudioErrors(_ api: CloudAPI, _ id: String) async throws {
        try await api.perform("DELETE", "/meetings/\(CloudAPI.segment(id))/audio")
    }

    /// 手机日历里的日程 → 会议（日程 ID 加开始时间，重复日程的每一次各算一场）
    static func input(for e: EKEvent) -> Input {
        let start = e.startDate.timeIntervalSince1970 * 1000
        let attendees = (e.attendees ?? []).compactMap { p -> String? in
            if let n = p.name, !n.isEmpty { return n }
            let s = p.url.absoluteString.replacingOccurrences(of: "mailto:", with: "")
            return s.split(separator: "@").first.map(String.init)
        }
        let people = (e.attendees ?? []).map { p -> Input.Person in
            let s = p.url.absoluteString
            let email = s.lowercased().hasPrefix("mailto:") ? String(s.dropFirst(7)).removingPercentEncoding : nil
            return Input.Person(name: p.name?.isEmpty == false ? p.name : nil, email: email?.contains("@") == true ? email : nil)
        }
        return Input(eventKey: "ek:\(e.calendarItemIdentifier):\(Int64(start))", title: e.title ?? (AppLanguage.current == .en ? "Meeting" : "会议"),
                     start: e.isAllDay ? nil : start, end: e.isAllDay ? nil : e.endDate.timeIntervalSince1970 * 1000,
                     allDay: e.isAllDay, calendar: e.calendar?.title, location: e.location, attendees: attendees, people: people)
    }
}

// MARK: - 会议列表

@MainActor @Observable
final class MeetingStore {
    static let shared = MeetingStore()
    private(set) var meetings: [CloudMeeting] = []
    /// 收到 meeting_changed 时加一（录音条据此刷新进度）
    private(set) var version = 0
    @ObservationIgnored private var refreshing = false

    var api: CloudAPI? {
        guard let s = ServerAssist.current() else { return nil }
        return CloudAPI(base: s.base, token: s.token)
    }

    func resetForAccountChange() {
        meetings.removeAll()
        version += 1
        MeetingRecorder.shared.accountChanged()
    }

    var recordingOwner: String? {
        guard let api, let identity = Keychain.account, identity.token(for: api.base) == api.token else { return nil }
        return identity.scope
    }

    func refresh() async {
        guard let api, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        if let l = try? await MeetingAPI.list(api), self.api?.base == api.base, self.api?.token == api.token { meetings = l }
    }

    func changed() {
        version += 1
        Task { await refresh() }
    }

    /// 这篇笔记（会议笔记或转写稿）属于哪场会议
    func meeting(forPath p: String) -> CloudMeeting? {
        meetings.first { $0.notePath == p || $0.transcriptPath == p }
    }

    func meeting(forEvent e: EKEvent) -> CloudMeeting? {
        let key = MeetingAPI.input(for: e).eventKey
        return meetings.first { $0.eventKey == key }
    }

    func upsert(_ m: CloudMeeting) {
        if let i = meetings.firstIndex(where: { $0.id == m.id }) { meetings[i] = m } else { meetings.insert(m, at: 0) }
    }
}

// MARK: - 录音

@MainActor @Observable
final class MeetingRecorder {
    static let shared = MeetingRecorder()

    /// helper：Mac 上交给了 Ardelva 录音助手在录（App 自己不录）
    enum State: Equatable { case idle, recording, interrupted, helper }
    private(set) var state: State = .idle
    private var captureOwner: String?
    private(set) var meetingID: String?
    private(set) var title = ""
    /// 这次录音开始的时间（打断后继续算新的一次）
    private(set) var startedAt = Date()
    /// 麦克风音量 0–1
    private(set) var level: Float = 0
    var error: String?

    /// 实时字幕：定稿的最近几句（黑字）、还在说的（灰字）、识别出的错
    private(set) var caption = ""
    private(set) var captionLive = ""
    private(set) var captionError: String?
    /// 这次录音字幕开着没有（录音中可以切换）
    private(set) var captionsOn = false
    /// 设置里的实时字幕（默认开；App 启动、设置改了时由 ArdelvaApp 设置）。每个会议可以单独开关（CloudMeeting.captions）
    @ObservationIgnored var liveCaptions = true
    /// 这次录音开始时要不要字幕（打断后继续录时沿用）
    @ObservationIgnored private var wantCaptions = false
    /// 录音线程把每帧交给当前的字幕（录音中途开关字幕不用重建录音）
    @ObservationIgnored private let captionTap = CaptionTap()

    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var writer: TrackWriter?
    @ObservationIgnored private var captions: MeetingCaptions?
    @ObservationIgnored private var session = ""
    @ObservationIgnored private var sessionStart = Date()
    @ObservationIgnored private var meterTimer: Timer?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    /// 整段都低于这个音量（最大值，0–1，约 -50 dB）就不上传
    private static let silencePeak: Float = 0.003

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    func isRecording(_ meetingID: String) -> Bool { state != .idle && self.meetingID == meetingID }

    /// from：在哪篇笔记上点的录音（Mac 上交给录音助手时，录音助手里点「会议笔记」回到这篇）
    func start(_ m: CloudMeeting, from notePath: String? = nil) async throws {
        if state == .recording || state == .helper { return }
        guard let owner = MeetingStore.shared.recordingOwner else { throw Failure(message: String(localized: "请重新登录后录音")) }
        captureOwner = owner
        // Mac 上先交给录音助手（能分出「我 / 对方」）；没装、没登录同一个账号、开不了时 App 自己录
        if Self.onMac, await startInHelper(m, from: notePath ?? m.notePath) { return }
        guard await AVAudioApplication.requestRecordPermission() else {
            throw Failure(message: String(localized: "没有麦克风权限：请在「设置 > Ardelva」里允许使用麦克风"))
        }
        guard captureOwner == owner, MeetingStore.shared.recordingOwner == owner else { throw CancellationError() }
        try await AudioSessionQueue.activate()
        meetingID = m.id
        title = m.title
        session = String(UUID().uuidString.prefix(8)).lowercased()
        sessionStart = Date()
        startedAt = sessionStart
        error = nil
        wantCaptions = m.captions ?? liveCaptions
        do { try await beginEngine(owner: owner) } catch {
            AudioSessionQueue.deactivate()
            meetingID = nil
            throw error
        }
        state = .recording
        let mt = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.meter() }
        }
        RunLoop.main.add(mt, forMode: .common)
        meterTimer = mt
        observe()
    }

    /// 打断后继续（算新的一次录音，时间接着会议的时间轴）
    func resume() async {
        guard state == .interrupted, let id = meetingID else { return }
        guard let captureOwner, captureOwner == MeetingStore.shared.recordingOwner else { stop(); return }
        let m = MeetingStore.shared.meetings.first { $0.id == id }
            ?? CloudMeeting(id: id, eventKey: nil, title: title, start: nil, noteId: "", notePath: nil, transcriptId: "", transcriptPath: nil,
                            chunks: .init(pending: 0, done: 0, failed: 0, recordedMs: 0))
        state = .idle
        do { try await start(m) } catch { self.error = error.localizedDescription; stop() }
    }

    func accountChanged() {
        if state != .idle { stop() }
        captureOwner = nil
    }

    func stop() {
        captureOwner = nil
        if state == .helper {
            if let id = meetingID, let url = URL(string: "ardelva-recorder://stop?meeting=\(id)") { UIApplication.shared.open(url) }
            state = .idle
            meetingID = nil
            return
        }
        endEngine()
        meterTimer?.invalidate(); meterTimer = nil
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        state = .idle
        meetingID = nil
        level = 0
        AudioSessionQueue.deactivate()
    }

    // MARK: Mac：交给录音助手

    static var onMac: Bool { ProcessInfo.processInfo.isMacCatalystApp || ProcessInfo.processInfo.isiOSAppOnMac }

    @ObservationIgnored private var helperWaiter: (id: String, done: CheckedContinuation<Bool, Never>)?

    /// 打开 ardelva-recorder://record，等录音助手回话（ardelva://recorder?event=…，见 Mac/AppHandoff.swift）。
    /// 开始了返回 true；没装、回了失败、20 秒没回话返回 false
    private func startInHelper(_ m: CloudMeeting, from notePath: String?) async -> Bool {
        var c = URLComponents()
        c.scheme = "ardelva-recorder"
        c.host = "record"
        c.queryItems = [URLQueryItem(name: "meeting", value: m.id), URLQueryItem(name: "t", value: String(Int64(Date().timeIntervalSince1970 * 1000)))]
        // 录音助手里点「会议笔记」时回到这篇（ardelva://note?path=…）
        if let notePath {
            var back = URLComponents()
            back.scheme = "ardelva"
            back.host = "note"
            back.queryItems = [URLQueryItem(name: "path", value: notePath)]
            if let b = back.url?.absoluteString { c.queryItems?.append(URLQueryItem(name: "return", value: b)) }
        }
        guard let url = c.url, UIApplication.shared.canOpenURL(url) else { return false }
        helperWaiter?.done.resume(returning: false)
        let ok = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            helperWaiter = (m.id, c)
            Task { @MainActor in
                guard await UIApplication.shared.open(url) else { return self.finishWaiting(m.id, false) }
                try? await Task.sleep(for: .seconds(20))
                self.finishWaiting(m.id, false)
            }
        }
        guard ok, captureOwner == MeetingStore.shared.recordingOwner, captureOwner != nil else { return false }
        meetingID = m.id
        title = m.title
        startedAt = Date()
        error = nil
        state = .helper
        return true
    }

    private func finishWaiting(_ id: String, _ ok: Bool) {
        guard let w = helperWaiter, w.id == id else { return }
        helperWaiter = nil
        w.done.resume(returning: ok)
    }

    /// ardelva://recorder?event=started|failed|stopped&meeting=…（录音助手回话）
    func handleHelperURL(_ url: URL) {
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let id = q.first { $0.name == "meeting" }?.value ?? ""
        switch q.first(where: { $0.name == "event" })?.value {
        case "started": finishWaiting(id, true)
        case "failed": finishWaiting(id, false)
        case "stopped":
            if state == .helper, meetingID == id { state = .idle; meetingID = nil }
        default: break
        }
    }

    /// 开录音引擎：麦克风的声音交给 TrackWriter（转成 16 kHz、在停顿处切段、写 m4a）；打开了实时字幕时每帧也交给字幕
    private func beginEngine(owner: String) async throws {
        guard captureOwner == owner, MeetingStore.shared.recordingOwner == owner else { throw CancellationError() }
        guard let id = meetingID else { return }
        let session = self.session, start = Int64(sessionStart.timeIntervalSince1970 * 1000)
        let tap = captionTap
        let onFrame: (([Float], SpeechCutter.Step) -> Void)? = { frame, _ in tap.current?.push(frame) }
        let writer = TrackWriter(track: "room", directory: MeetingUploader.shared.directory, onFrame: onFrame) { seg in
            Task { @MainActor in
                if seg.peak < Self.silencePeak || seg.duration < 0.5 { try? FileManager.default.removeItem(at: seg.url); return }
                MeetingUploader.shared.enqueue(file: seg.url, meta: .init(
                    owner: owner, meetingId: id, session: session, track: "room", seq: seg.seq,
                    at: Int64(seg.at.timeIntervalSince1970 * 1000), start: start, duration: Int(seg.duration * 1000)))
            }
        }
        // 建录音引擎、第一次取麦克风会卡一两秒：放到录音会话的队列上做（同听写）
        let box: MeetingEngineBox
        do {
            box = try await AudioSessionQueue.perform { () throws -> MeetingEngineBox in
                let engine = AVAudioEngine()
                let input = engine.inputNode
                let format = input.outputFormat(forBus: 0)
                guard format.sampleRate > 0, format.channelCount > 0 else { throw Failure(message: "") }
                input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in writer.append(buffer) }
                do {
                    engine.prepare()
                    try engine.start()
                } catch {
                    input.removeTap(onBus: 0)
                    throw error
                }
                return MeetingEngineBox(engine: engine)
            }
        } catch {
            throw Failure(message: String(localized: "无法开始录音（麦克风可能正被其他 App 占用）"))
        }
        // Starting the engine suspends on the audio queue. Never attach live
        // captions to the new login if the session changed in the meantime.
        guard captureOwner == owner, MeetingStore.shared.recordingOwner == owner, self.session == session else {
            AudioSessionQueue.later { box.engine.inputNode.removeTap(onBus: 0); box.engine.stop() }
            writer.finish()
            throw CancellationError()
        }
        engine = box.engine
        self.writer = writer
        if wantCaptions { startCaptions() }
    }

    /// 录音中打开、关掉实时字幕
    func setCaptions(_ on: Bool) {
        guard engine != nil else { return }
        wantCaptions = on
        if on { startCaptions() } else { stopCaptions() }
    }

    private func startCaptions() {
        guard captions == nil else { return }
        let c = MeetingCaptions(onText: { [weak self] text, live in
            self?.caption = text
            self?.captionLive = live
        }, onError: { [weak self] message in self?.captionError = message })
        captions = c
        captionTap.current = c
        captionsOn = true
        captionError = nil
        c.start()
    }

    private func stopCaptions() {
        captionTap.current = nil
        captions?.stop()
        captions = nil
        captionsOn = false
        caption = ""
        captionLive = ""
        captionError = nil
    }

    /// 停录音引擎，把最后一段收尾交给上传队列
    private func endEngine() {
        if let engine {
            let e = MeetingEngineBox(engine: engine)
            AudioSessionQueue.later { e.engine.inputNode.removeTap(onBus: 0); e.engine.stop() }
        }
        engine = nil
        writer?.finish()
        writer = nil
        stopCaptions()
    }

    private func meter() {
        guard let w = writer else { return }
        level = w.level
    }

    private func observe() {
        guard observers.isEmpty else { return }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let opts = n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt
            Task { @MainActor in self?.interrupted(raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)), resume: opts.map { AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume) } ?? false) }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.interrupted(.began, resume: false) }
        })
    }

    private func interrupted(_ type: AVAudioSession.InterruptionType?, resume: Bool) {
        switch type {
        case .began:
            guard state == .recording else { return }
            endEngine()
            meterTimer?.invalidate(); meterTimer = nil
            level = 0
            state = .interrupted
            Self.notify(String(localized: "录音被打断了"), String(localized: "「\(title)」的录音已暂停，回到 Ardelva 点「继续录音」。"))
        case .ended:
            if state == .interrupted && resume { Task { await self.resume() } }
        default:
            break
        }
    }

    private static func notify(_ title: String, _ body: String) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "meeting-interrupted", content: c, trigger: nil))
    }
}

// MARK: - 上传队列（磁盘 + 系统后台上传）

/// 录好的段先存在磁盘上，交给系统的后台 URLSession 上传：锁屏、切到别的 App、App 被系统回收后，系统也会接着传完
/// （传完时在后台唤醒 App，删掉已经传上去的文件）。服务器按 session + seq 去重、按时间排序，所以并行、乱序、重传都没关系
@MainActor @Observable
final class MeetingUploader {
    static let shared = MeetingUploader()
    nonisolated static let sessionID = (Bundle.main.bundleIdentifier ?? "ardelva") + ".meeting-upload"

    struct Meta: Codable {
        let owner: String
        var meetingId: String
        var session: String
        var track: String
        var seq: Int
        var at: Int64
        var start: Int64
        var duration: Int
    }

    /// 还没传上去的段数
    private(set) var pending = 0
    private(set) var lastError: String?
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private let dir: URL
    @ObservationIgnored private let delegate = MeetingUploadDelegate()
    @ObservationIgnored private lazy var session: URLSession = {
        let c = URLSessionConfiguration.background(withIdentifier: Self.sessionID)
        c.sessionSendsLaunchEvents = true
        c.isDiscretionary = false
        c.allowsCellularAccess = true
        c.timeoutIntervalForResource = 7 * 86400
        return URLSession(configuration: c, delegate: delegate, delegateQueue: nil)
    }()
    /// 已经交给系统在传的文件名
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var sessionMade = false
    @ObservationIgnored private var scanning = false
    @ObservationIgnored private var queued: [(URL, Meta)] = []
    @ObservationIgnored private var deferredNames = Set<String>()
    private static let maxUploads = 4
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    /// 系统在后台传完、唤醒 App 处理时给的回调：处理完调用
    @ObservationIgnored private var backgroundCompletion: (() -> Void)?
    @ObservationIgnored private var observer: NSObjectProtocol?

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        dir = base.appendingPathComponent("MeetingQueue", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        monitor.pathUpdateHandler = { p in
            if p.status == .satisfied { Task { @MainActor in MeetingUploader.shared.kick() } }
        }
        monitor.start(queue: DispatchQueue(label: "meeting.uploader.path"))
        observer = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in MeetingUploader.shared.kick() }
        }
        pending = items().count
    }

    func newFileURL() -> URL { dir.appendingPathComponent("\(UUID().uuidString).m4a") }
    /// 录好的段放在这里（TrackWriter 直接写进来）
    var directory: URL { dir }

    func enqueue(file: URL, meta: Meta) {
        do { try JSONEncoder().encode(meta).write(to: file.appendingPathExtension("json"), options: .atomic) }
        catch { lastError = error.localizedDescription; return }
        // 马上算进「还没传」：整理笔记要等它传完，不能等扫描完才知道（kick 是异步的）
        pending = items().count
        kick()
    }

    /// 系统在后台传完后唤醒 App（AppDelegate 转过来）：接上同一个后台会话，处理完事件后调用 completion
    func handleBackgroundEvents(_ completion: @escaping () -> Void) {
        backgroundCompletion = completion
        sessionMade = true
        _ = session
    }

    fileprivate func finishedBackgroundEvents() {
        let c = backgroundCompletion
        backgroundCompletion = nil
        c?()
    }

    /// 有网、App 回到前台、录完一段时调用：还没交给系统的段都交出去
    func kick() {
        guard !scanning else { return }
        // 没有要传的就不建后台上传的 URLSession（第一次建要加载系统组件，在主线程上会卡一两秒）；
        // 队列里有文件（包括系统在后台传着、还没回来删的）才需要它
        guard sessionMade || !items().isEmpty else { pending = 0; return }
        sessionMade = true
        scanning = true
        session.getAllTasks { tasks in
            let busy = Set(tasks.filter { $0.state == .running || $0.state == .suspended }.compactMap(\.taskDescription))
            Task { @MainActor in
                let me = MeetingUploader.shared
                me.scanning = false
                me.schedule(busy: busy)
            }
        }
    }

    private func schedule(busy: Set<String>) {
        inFlight.formUnion(busy)
        guard let owner = MeetingStore.shared.recordingOwner else { pending = 0; return }
        let files = items()
        pending = files.count
        queued = files.filter {
            let name = $0.0.lastPathComponent
            return !inFlight.contains(name) && !deferredNames.contains(name)
        }.sorted { $0.1.at > $1.1.at }
        drain(owner: owner)
    }

    // Refill slots from the snapshot. A failure goes to the next retry round,
    // so even an unreadable oldest segment cannot starve newer recordings.
    private func drain(owner: String) {
        guard let api = MeetingStore.shared.api else { lastError = String(localized: "没有登录云端，录音先存在手机上"); return }
        while inFlight.count < Self.maxUploads, let (file, m) = queued.popLast() {
            let name = file.lastPathComponent
            guard m.owner == owner, !inFlight.contains(name), !deferredNames.contains(name) else { continue }
            guard FileManager.default.isReadableFile(atPath: file.path) else {
                deferredNames.insert(name)
                lastError = String(localized: "上传失败，稍后自动重试")
                retryLater()
                continue
            }
            var q = URLComponents()
            q.queryItems = [
                URLQueryItem(name: "session", value: m.session), URLQueryItem(name: "track", value: m.track),
                URLQueryItem(name: "seq", value: String(m.seq)), URLQueryItem(name: "at", value: String(m.at)),
                URLQueryItem(name: "start", value: String(m.start)), URLQueryItem(name: "duration", value: String(m.duration)),
            ]
            guard let req = try? api.authorizedRequest("POST", "/meetings/\(CloudAPI.segment(m.meetingId))/chunks?" + (q.percentEncodedQuery ?? ""), contentType: "audio/mp4") else {
                deferredNames.insert(name)
                retryLater()
                continue
            }
            let t = session.uploadTask(with: req, fromFile: file)
            t.taskDescription = file.lastPathComponent
            inFlight.insert(file.lastPathComponent)
            t.resume()
        }
    }

    /// 一段传完（成功、服务器不收、或者失败要重试）
    fileprivate func finished(name: String, status: Int, body: Data, error: Error?) {
        inFlight.remove(name)
        let file = dir.appendingPathComponent(name)
        if error == nil, (200..<300).contains(status) {
            remove(file)
            if deferredNames.isEmpty { lastError = nil }
            failures = 0
        } else if error == nil, (400..<500).contains(status), status != 401, status != 408, status != 429 {
            struct ErrorBody: Decodable { var error: String? }
            lastError = (try? JSONDecoder().decode(ErrorBody.self, from: body))?.error ?? "HTTP \(status)"
            do {
                // 服务器不收（权限、大小、格式等）：录音不能丢，挪到「未能上传」文件夹留着，不再自动重试
                let failed = dir.appendingPathComponent("failed", isDirectory: true)
                try? FileManager.default.createDirectory(at: failed, withIntermediateDirectories: true)
                try? FileManager.default.moveItem(at: file, to: failed.appendingPathComponent(name))
                try? FileManager.default.moveItem(at: file.appendingPathExtension("json"), to: failed.appendingPathComponent(name + ".json"))
            }
        } else if FileManager.default.fileExists(atPath: file.path) {
            deferredNames.insert(name)
            failures += 1
            lastError = String(localized: "上传失败，稍后自动重试")
            retryLater()
        }
        if !FileManager.default.fileExists(atPath: file.path) { pending = max(0, pending - 1) }
        if let owner = MeetingStore.shared.recordingOwner { drain(owner: owner) }
        if inFlight.isEmpty && queued.isEmpty { pending = items().count }
    }

    private func retryLater() {
        guard retryTask == nil else { return }
        let delay = min(60, 3 * pow(2, Double(min(failures, 5))))
        retryTask = Task {
            try? await Task.sleep(for: .seconds(delay))
            retryTask = nil
            deferredNames.removeAll()
            kick()
        }
    }

    private func items() -> [(URL, Meta)] {
        guard let owner = MeetingStore.shared.recordingOwner else { return [] }
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "m4a" }.compactMap { u -> (URL, Meta)? in
            guard let d = try? Data(contentsOf: u.appendingPathExtension("json")),
                  let m = try? JSONDecoder().decode(Meta.self, from: d), m.owner == owner else { return nil }
            return (u, m)
        }
        .sorted { $0.1.at < $1.1.at }
    }

    private func remove(_ u: URL) {
        try? FileManager.default.removeItem(at: u)
        try? FileManager.default.removeItem(at: u.appendingPathExtension("json"))
    }
}

/// 后台 URLSession 的回调（在它自己的串行队列上），结果交回主线程
final class MeetingUploadDelegate: NSObject, URLSessionDataDelegate {
    private var bodies: [Int: Data] = [:]

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        bodies[dataTask.taskIdentifier, default: Data()].append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        let name = task.taskDescription ?? ""
        Task { @MainActor in MeetingUploader.shared.finished(name: name, status: status, body: body, error: error) }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Task { @MainActor in MeetingUploader.shared.finishedBackgroundEvents() }
    }
}

/// 0:03:12
func meetingElapsed(_ seconds: Double) -> String {
    let s = max(0, Int(seconds))
    return String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
}

/// 录音引擎从录音会话的队列交回主线程
private struct MeetingEngineBox: @unchecked Sendable { let engine: AVAudioEngine }

/// 录音线程读、主线程换的当前字幕
private final class CaptionTap: @unchecked Sendable {
    private let lock = NSLock()
    private var value: MeetingCaptions?
    var current: MeetingCaptions? {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

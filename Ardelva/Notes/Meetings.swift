import AVFoundation
import EventKit
import Foundation
import Network
import UserNotifications

// 会议笔记（iOS）：和网页一样，一场会议 = 会议笔记 + 转写稿，由服务器建、转写、整理（见 server/PROTOCOL.md「会议笔记」）。
// 手机上录的是现场的声音（一轨，不分「我 / 对方」）：每 30 秒切一段 m4a，先存到磁盘队列，再按顺序上传；
// 断网、被杀掉都不丢，下次打开接着传。录音在后台、锁屏时继续（UIBackgroundModes: audio）；
// 来电等打断时这一段先存下，提示用户回来继续。

struct CloudMeeting: Codable, Identifiable, Hashable {
    struct Chunks: Codable, Hashable { var pending: Int; var done: Int; var failed: Int; var recordedMs: Int }
    var id: String
    var eventKey: String?
    var title: String
    var start: Double?
    var noteId: String
    var notePath: String?
    var transcriptId: String
    var transcriptPath: String?
    var chunks: Chunks
}

enum MeetingAPI {
    /// 中文的默认会议文件夹（各语言的默认名见 NoteLang.name(.meetings)）
    static let defaultFolder = NoteLang.zh.name(.meetings)

    struct Input: Encodable {
        var eventKey: String?
        var notePath: String?
        var title: String?
        var start: Double?
        var end: Double?
        var allDay: Bool?
        var calendar: String?
        var location: String?
        var attendees: [String]?
    }
    struct Opened: Decodable { var meeting: CloudMeeting; var created: Bool }
    private struct List: Decodable { var meetings: [CloudMeeting] }
    private struct One: Decodable { var meeting: CloudMeeting }
    private struct Imported: Decodable { var lines: Int }

    static func list(_ api: CloudAPI) async throws -> [CloudMeeting] {
        try await api.request("GET", "/meetings", as: List.self).meetings
    }
    static func open(_ api: CloudAPI, _ input: Input) async throws -> Opened {
        try await api.request("POST", "/meetings", body: input, as: Opened.self)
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

    /// 手机日历里的日程 → 会议（日程 ID 加开始时间，重复日程的每一次各算一场）
    static func input(for e: EKEvent) -> Input {
        let start = e.startDate.timeIntervalSince1970 * 1000
        let attendees = (e.attendees ?? []).compactMap { p -> String? in
            if let n = p.name, !n.isEmpty { return n }
            let s = p.url.absoluteString.replacingOccurrences(of: "mailto:", with: "")
            return s.split(separator: "@").first.map(String.init)
        }
        return Input(eventKey: "ek:\(e.calendarItemIdentifier):\(Int64(start))", title: e.title ?? (AppLanguage.current == .en ? "Meeting" : "会议"),
                     start: e.isAllDay ? nil : start, end: e.isAllDay ? nil : e.endDate.timeIntervalSince1970 * 1000,
                     allDay: e.isAllDay, calendar: e.calendar?.title, location: e.location, attendees: attendees)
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

    func refresh() async {
        guard let api, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        if let l = try? await MeetingAPI.list(api) { meetings = l }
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

    enum State: Equatable { case idle, recording, interrupted }
    private(set) var state: State = .idle
    private(set) var meetingID: String?
    private(set) var title = ""
    /// 这次录音开始的时间（打断后继续算新的一次）
    private(set) var startedAt = Date()
    /// 麦克风音量 0–1
    private(set) var level: Float = 0
    var error: String?

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var segmentStart = Date()
    @ObservationIgnored private var segmentPeak: Float = -160
    @ObservationIgnored private var session = ""
    @ObservationIgnored private var sessionStart = Date()
    @ObservationIgnored private var seq = 0
    @ObservationIgnored private var rotateTimer: Timer?
    @ObservationIgnored private var meterTimer: Timer?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    static let segmentSeconds: TimeInterval = 30
    /// 整段都低于这个音量（分贝）就不上传
    private static let silenceDB: Float = -50

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    func isRecording(_ meetingID: String) -> Bool { state != .idle && self.meetingID == meetingID }

    func start(_ m: CloudMeeting) async throws {
        if state == .recording { return }
        guard await AVAudioApplication.requestRecordPermission() else {
            throw Failure(message: String(localized: "没有麦克风权限：请在「设置 > Ardelva」里允许使用麦克风"))
        }
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .allowBluetooth, .defaultToSpeaker])
        try s.setActive(true)
        meetingID = m.id
        title = m.title
        session = String(UUID().uuidString.prefix(8)).lowercased()
        sessionStart = Date()
        startedAt = sessionStart
        seq = 0
        error = nil
        try beginSegment()
        state = .recording
        let t = Timer(timeInterval: Self.segmentSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.rotate() }
        }
        RunLoop.main.add(t, forMode: .common)
        rotateTimer = t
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
        let m = MeetingStore.shared.meetings.first { $0.id == id }
            ?? CloudMeeting(id: id, eventKey: nil, title: title, start: nil, noteId: "", notePath: nil, transcriptId: "", transcriptPath: nil,
                            chunks: .init(pending: 0, done: 0, failed: 0, recordedMs: 0))
        state = .idle
        do { try await start(m) } catch { self.error = error.localizedDescription; stop() }
    }

    func stop() {
        finishSegment()
        rotateTimer?.invalidate(); rotateTimer = nil
        meterTimer?.invalidate(); meterTimer = nil
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        state = .idle
        meetingID = nil
        level = 0
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func beginSegment() throws {
        let url = MeetingUploader.shared.newFileURL()
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000, AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        let r = try AVAudioRecorder(url: url, settings: settings)
        r.isMeteringEnabled = true
        guard r.record() else { throw Failure(message: String(localized: "无法开始录音（麦克风可能正被其他 App 占用）")) }
        recorder = r
        segmentStart = Date()
        segmentPeak = -160
    }

    /// 结束当前这一段，交给上传队列（整段静音的不传）
    private func finishSegment() {
        guard let r = recorder, let id = meetingID else { return }
        r.stop()
        recorder = nil
        let duration = Date().timeIntervalSince(segmentStart)
        defer { seq += 1 }
        if segmentPeak < Self.silenceDB || duration < 0.5 {
            try? FileManager.default.removeItem(at: r.url)
            return
        }
        MeetingUploader.shared.enqueue(file: r.url, meta: .init(
            meetingId: id, session: session, track: "room", seq: seq,
            at: Int64(segmentStart.timeIntervalSince1970 * 1000), start: Int64(sessionStart.timeIntervalSince1970 * 1000),
            duration: Int(duration * 1000)))
    }

    private func rotate() {
        guard state == .recording else { return }
        finishSegment()
        do { try beginSegment() } catch {
            self.error = error.localizedDescription
            stop()
        }
    }

    private func meter() {
        guard let r = recorder else { return }
        r.updateMeters()
        let db = r.averagePower(forChannel: 0)
        segmentPeak = max(segmentPeak, db)
        level = max(0, min(1, (db + 55) / 50))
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
            finishSegment()
            rotateTimer?.invalidate(); rotateTimer = nil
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

// MARK: - 上传队列（磁盘）

@MainActor @Observable
final class MeetingUploader {
    static let shared = MeetingUploader()

    struct Meta: Codable {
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
    @ObservationIgnored private var running = false
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private let dir: URL

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        dir = base.appendingPathComponent("MeetingQueue", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        monitor.pathUpdateHandler = { p in
            if p.status == .satisfied { Task { @MainActor in MeetingUploader.shared.kick() } }
        }
        monitor.start(queue: DispatchQueue(label: "meeting.uploader.path"))
        pending = items().count
    }

    func newFileURL() -> URL { dir.appendingPathComponent("\(UUID().uuidString).m4a") }

    func enqueue(file: URL, meta: Meta) {
        if let d = try? JSONEncoder().encode(meta) { try? d.write(to: file.appendingPathExtension("json"), options: .atomic) }
        pending = items().count
        kick()
    }

    /// 有网、App 回到前台、录完一段时调用
    func kick() {
        guard !running else { return }
        running = true
        Task {
            await run()
            running = false
        }
    }

    private func items() -> [(URL, Meta)] {
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "m4a" }.compactMap { u -> (URL, Meta)? in
            guard let d = try? Data(contentsOf: u.appendingPathExtension("json")),
                  let m = try? JSONDecoder().decode(Meta.self, from: d) else { return nil }
            return (u, m)
        }
        .sorted { $0.1.at < $1.1.at }
    }

    private func remove(_ u: URL) {
        try? FileManager.default.removeItem(at: u)
        try? FileManager.default.removeItem(at: u.appendingPathExtension("json"))
    }

    private func run() async {
        var tries = 0
        while let item = items().first {
            let (file, m) = item
            guard let api = MeetingStore.shared.api else { lastError = String(localized: "没有登录云端，录音先存在手机上"); return }
            guard let data = try? Data(contentsOf: file) else { remove(file); continue }
            var q = URLComponents()
            q.queryItems = [
                URLQueryItem(name: "session", value: m.session), URLQueryItem(name: "track", value: m.track),
                URLQueryItem(name: "seq", value: String(m.seq)), URLQueryItem(name: "at", value: String(m.at)),
                URLQueryItem(name: "start", value: String(m.start)), URLQueryItem(name: "duration", value: String(m.duration)),
            ]
            do {
                _ = try await api.raw("POST", "/meetings/\(CloudAPI.segment(m.meetingId))/chunks?" + (q.percentEncodedQuery ?? ""),
                                      body: data, contentType: "audio/mp4", timeout: 120)
                remove(file)
                lastError = nil
                tries = 0
            } catch {
                if let code = (error as? CloudError)?.statusCode, (400..<500).contains(code), code != 408, code != 429 {
                    remove(file)   // 服务器不收（会议被删了等）：丢掉这段
                    lastError = error.localizedDescription
                } else {
                    tries += 1
                    lastError = String(localized: "上传失败，稍后自动重试")
                    if tries >= 6 { pending = items().count; return }   // 等网络恢复或下次打开再传
                    try? await Task.sleep(for: .seconds(min(60, 3 * pow(2, Double(tries)))))
                }
            }
            pending = items().count
        }
        pending = 0
    }
}

/// 0:03:12
func meetingElapsed(_ seconds: Double) -> String {
    let s = max(0, Int(seconds))
    return String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
}

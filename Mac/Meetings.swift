import Foundation

// 会议和日程：和网页一样，日程来自服务器同步的日历（eventKey = cal:<事件 id>），
// 同一场会议在网页、iPhone、Mac 上录的都进同一篇转写稿。

struct Meeting: Codable, Identifiable, Hashable {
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
    /// 最后一段录音结束的时间（毫秒；没录过或旧服务器为 nil）
    var lastAt: Double?

    /// 最后一次录音（没录过时用会议开始时间）
    var lastActivity: Date? {
        (lastAt ?? start).map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    /// 刚录过（2 小时内）：多半是中途停了还要接着录，「接着录」放在明面上；更早的会议当作已经结束
    var recentlyRecorded: Bool {
        guard let t = lastActivity else { return false }
        return Date().timeIntervalSince(t) < 2 * 3600
    }
}

struct CalEvent: Decodable, Identifiable, Hashable {
    struct Attendee: Decodable, Hashable { var email: String; var name: String? }
    var id: String
    var calendar: String
    var meetingKey: String?
    var start: Double
    var end: Double
    var allDay: Bool
    var title: String
    var location: String
    var status: String
    var selfStatus: String?
    var attendees: [Attendee]
    var url: String?

    var startDate: Date { Date(timeIntervalSince1970: start / 1000) }
    var endDate: Date { Date(timeIntervalSince1970: end / 1000) }
}

struct MeetingInput: Encodable {
    var eventKey: String?
    var title: String?
    var start: Double?
    var end: Double?
    var allDay: Bool?
    var calendar: String?
    var location: String?
    var attendees: [String]?

    init(title: String) {
        self.title = title
        start = Date().timeIntervalSince1970 * 1000
    }

    init(event e: CalEvent, calendarName: String?) {
        eventKey = "cal:\(e.meetingKey ?? e.id)"
        title = e.title.isEmpty ? String(localized: "会议") : e.title
        start = e.allDay ? nil : e.start
        end = e.allDay ? nil : e.end
        allDay = e.allDay
        calendar = calendarName
        location = e.location.isEmpty ? nil : e.location
        attendees = e.attendees.compactMap { a in
            if let n = a.name, !n.isEmpty { return n }
            return a.email.split(separator: "@").first.map(String.init)
        }
    }
}

@MainActor @Observable
final class MeetingStore {
    static let shared = MeetingStore()
    private(set) var meetings: [Meeting] = []
    private(set) var events: [CalEvent] = []
    private(set) var calendarNames: [String: String] = [:]
    private(set) var loadedAt: Date?
    var error: String?

    func resetForAccountChange() {
        meetings.removeAll()
        events.removeAll()
        calendarNames.removeAll()
        loadedAt = nil
        error = nil
    }

    func refresh() async {
        guard let api = Account.shared.api else { return }
        struct List: Decodable { var meetings: [Meeting] }
        struct Cal: Decodable { var id: String; var name: String; var enabled: Bool? }
        struct Events: Decodable { var events: [CalEvent]; var calendars: [Cal]? }
        do {
            let list = try await api.get("/meetings", as: List.self)
            guard Account.shared.matches(api) else { return }
            meetings = list.meetings
            error = nil
        } catch {
            guard Account.shared.matches(api) else { return }
            self.error = error.localizedDescription
        }
        // 今天还没结束的日程和明天的（没连日历就是空的）
        let now = Date()
        let from = Calendar.current.startOfDay(for: now)
        let to = Calendar.current.date(byAdding: .day, value: 2, to: from)!
        let fromMs = Int64(from.timeIntervalSince1970 * 1000), toMs = Int64(to.timeIntervalSince1970 * 1000)
        let cutoff = now.addingTimeInterval(-15 * 60)
        do {
            let r = try await api.get("/calendar/events?from=\(fromMs)&to=\(toMs)", as: Events.self)
            guard Account.shared.matches(api) else { return }
            calendarNames = Dictionary((r.calendars ?? []).map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
            let upcoming = r.events.filter { e in
                guard !e.allDay, e.status.uppercased() != "CANCELLED", e.selfStatus != "DECLINED" else { return false }
                return cutoff < e.endDate
            }
            events = upcoming.sorted { x, y in x.start < y.start }
        } catch {
            // 没连日历或日历出错：只是不显示日程
        }
        if Account.shared.matches(api) { loadedAt = now }
    }

    func meeting(for e: CalEvent) -> Meeting? { meetings.first { $0.eventKey == "cal:\(e.meetingKey ?? e.id)" } }

    /// 正在进行（或 10 分钟内开始）的日程
    var current: CalEvent? {
        let now = Date()
        return events.first { e in
            let soon = e.startDate.addingTimeInterval(-10 * 60)
            return soon <= now && now < e.endDate
        }
    }

    func openMeeting(_ input: MeetingInput) async throws -> Meeting {
        guard let api = Account.shared.api else { throw API.Failure.http(0, String(localized: "请先登录")) }
        struct Opened: Decodable { var meeting: Meeting }
        let m = try await api.post("/meetings", input, as: Opened.self).meeting
        guard Account.shared.matches(api) else { throw CancellationError() }
        if let i = meetings.firstIndex(where: { $0.id == m.id }) { meetings[i] = m } else { meetings.insert(m, at: 0) }
        return m
    }

    /// 最近几场（继续录、打开笔记）
    var recent: [Meeting] { Array(meetings.prefix(5)) }
}

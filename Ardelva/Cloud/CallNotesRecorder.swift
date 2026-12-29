import AVFoundation
import Foundation

#if canImport(LiveKit)
import LiveKit
#endif

/// 通话纪要的录音：旁听通话里的两路声音，自己的麦克风和其他人的声音（不另开录音引擎，不和通话抢麦克风），
/// 用和会议录音同一套切段（TrackWriter）、上传队列（MeetingUploader），断网、退出 App 都不丢。
/// 静音时通话不采集声音，纪要里也就没有自己这一段。
@MainActor
final class CallNotesRecorder {
    #if canImport(LiveKit)
    private let mine: Tap
    private let others: Tap

    init?(noteMeetingId: String) {
        guard let owner = MeetingStore.shared.recordingOwner else { return nil }
        let session = String(UUID().uuidString.prefix(8)).lowercased()
        let start = Int64(Date().timeIntervalSince1970 * 1000)
        func tap(_ track: String) -> Tap {
            Tap(writer: TrackWriter(track: track, directory: MeetingUploader.shared.directory) { seg in
                Task { @MainActor in
                    if seg.peak < MeetingRecorder.silencePeak || seg.duration < 0.5 { try? FileManager.default.removeItem(at: seg.url); return }
                    MeetingUploader.shared.enqueue(file: seg.url, meta: .init(
                        owner: owner, meetingId: noteMeetingId, session: session, track: track, seq: seg.seq,
                        at: Int64(seg.at.timeIntervalSince1970 * 1000), start: start, duration: Int(seg.duration * 1000)))
                }
            })
        }
        mine = tap("me")
        others = tap("others")
        AudioManager.shared.add(localAudioRenderer: mine)
        AudioManager.shared.add(remoteAudioRenderer: others)
    }

    func finish() {
        AudioManager.shared.remove(localAudioRenderer: mine)
        AudioManager.shared.remove(remoteAudioRenderer: others)
        mine.writer.finish()
        others.writer.finish()
    }

    private final class Tap: NSObject, AudioRenderer, @unchecked Sendable {
        let writer: TrackWriter
        init(writer: TrackWriter) { self.writer = writer }
        func render(pcmBuffer: AVAudioPCMBuffer) { writer.append(pcmBuffer) }
    }
    #else
    init?(noteMeetingId: String) { return nil }
    func finish() {}
    #endif
}

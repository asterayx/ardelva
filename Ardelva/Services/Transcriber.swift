import Foundation

/// 录音交给服务器识别（POST /api/speech/transcribe；Key 和热词都在服务器上）
enum Transcriber {
    static func transcribe(_ file: URL, cfg: ServiceConfig) async throws -> String {
        let audio = try Data(contentsOf: file)
        return try await ServerAssist.required().transcribe(audio, contentType: "audio/m4a", serviceID: cfg.id)
    }
}

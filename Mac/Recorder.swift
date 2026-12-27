import AVFoundation
import AppKit
import Foundation
import os
import UserNotifications

// 录音：麦克风（「我」）和系统声音（「对方」）各一路，各自在停顿处切段（15～30 秒）上传。
// 系统声音录不了（系统太旧、没给权限）时只录麦克风，这一路记成「现场」（不分说话人）。
// 戴耳机开会最好；用外放时打开「回声消除」，免得对方的话从麦克风再录一遍、记成「我」说的。

@MainActor @Observable
final class Recorder {
    static let shared = Recorder()

    private(set) var meeting: Meeting?
    private(set) var startedAt = Date()
    private(set) var now = Date()
    private(set) var micLevel: Float = 0
    private(set) var systemLevel: Float = 0
    /// 这次在录系统声音
    private(set) var withSystem = false
    /// 一直没收到系统声音（多半是没给权限）
    private(set) var systemSilent = false
    var error: String?
    /// 不影响录音的说明（回声消除没开成等），灰色显示，只在录音时显示
    private(set) var notice: String?
    var busy = false

    var isRecording: Bool { meeting != nil }
    var elapsedText: String { Self.elapsed(now.timeIntervalSince(startedAt)) }

    /// 回声消除（用外放时打开）
    var echoCancellation: Bool {
        get { access(keyPath: \.echoCancellation); return UserDefaults.standard.object(forKey: "echoCancellation") as? Bool ?? true }
        set { withMutation(keyPath: \.echoCancellation) { UserDefaults.standard.set(newValue, forKey: "echoCancellation") } }
    }

    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private let tap = SystemAudioTap()
    @ObservationIgnored private var mic: TrackWriter?
    @ObservationIgnored private var micSlot: MicWriterSlot?
    @ObservationIgnored private var system: TrackWriter?
    @ObservationIgnored private var session = ""
    @ObservationIgnored private var timer: Timer?
    @ObservationIgnored private var engineObserver: NSObjectProtocol?
    @ObservationIgnored private var sleepObserver: NSObjectProtocol?
    @ObservationIgnored private var tapRestartTask: Task<Void, Never>?
    @ObservationIgnored private var engineRestartTask: Task<Void, Never>?
    @ObservationIgnored private var micHealthTask: Task<Void, Never>?
    @ObservationIgnored private var captureGen = 0
    @ObservationIgnored private var capturing = false
    @ObservationIgnored private var engineConfigChangedDuringStart = false
    @ObservationIgnored private var voiceProcessing = false
    @ObservationIgnored private var vpDisabledForSession = false
    @ObservationIgnored private var micPlainRetryCount = 0
    @ObservationIgnored private var vpRestartTimestamps: [Date] = []
    @ObservationIgnored private var outputActiveTicks = 0
    @ObservationIgnored private var tickCounter = 0
    @ObservationIgnored private var outputProbeInFlight = false
    /// 引擎上一次起不来时系统给的原始错误（带错误码）
    @ObservationIgnored private var lastEngineError: Error?

    // MARK: 开始 / 停止

    /// 给日程开始录（没有会议就建一个）
    func start(event: CalEvent) async {
        await begin { try await MeetingStore.shared.openMeeting(MeetingInput(event: event, calendarName: MeetingStore.shared.calendarNames[event.calendar])) }
    }

    /// 临时会议
    func start(title: String) async {
        let t = title.trimmingCharacters(in: .whitespaces)
        await begin { try await MeetingStore.shared.openMeeting(MeetingInput(title: t.isEmpty ? Self.defaultTitle(nil) : t)) }
    }

    /// 接着录已有的会议
    func start(meeting: Meeting) async {
        await begin { meeting }
    }

    /// 「检测到会议」通知里点了开始：正在进行的日程优先，否则建一场临时会议
    func startDetected(appName: String?) async {
        guard !isRecording else { return }
        // 这台 Mac 上已经在用 App 或网页录：不再录一份（转写稿会重复）
        if let here = MeetingWatcher.recordingHere() {
            let c = UNMutableNotificationContent()
            c.title = String(localized: "这台 Mac 上的\(here)正在录音")
            c.body = String(localized: "这里就不再录一份了，免得转写稿重复。要改用录音助手录，先在那边停止，再从菜单栏开始。")
            try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "meeting-busy", content: c, trigger: nil))
            return
        }
        await MeetingStore.shared.refresh()
        if let e = MeetingStore.shared.current { await start(event: e) } else { await start(title: Self.defaultTitle(appName)) }
    }

    private func begin(_ meeting: () async throws -> Meeting) async {
        guard !isRecording, !busy else { return }
        guard let source = Account.shared.api else { error = String(localized: "请先登录"); return }
        busy = true
        error = nil
        notice = nil
        defer { busy = false }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            error = String(localized: "没有麦克风权限：请在「系统设置 → 隐私与安全性 → 麦克风」里允许 Ardelva 录音助手")
            return
        }
        do {
            guard let owner = await Account.shared.verifyRecordingOwner(), Account.shared.matches(source) else { throw API.Failure.http(0, String(localized: "请重新登录后录音")) }
            let m = try await meeting()
            guard Account.shared.recordingOwner == owner else { throw CancellationError() }
            try await startCapture(m, owner: owner)
        } catch {
            stopCapture()
            if !(error is CancellationError) {
                self.error = error.localizedDescription
            }
        }
    }

    private func startCapture(_ m: Meeting, owner: String) async throws {
        captureGen += 1
        let gen = captureGen
        capturing = true
        engineConfigChangedDuringStart = false
        vpDisabledForSession = false
        micPlainRetryCount = 0
        vpRestartTimestamps = []
        outputActiveTicks = 0
        tickCounter = 0
        outputProbeInFlight = false
        session = String(UUID().uuidString.prefix(8)).lowercased()
        startedAt = Date()
        now = startedAt
        systemSilent = false
        let dir = Uploader.shared.directory
        let start = Int64(startedAt.timeIntervalSince1970 * 1000)
        let meetingId = m.id, session = session
        let makeSystemWriter = {
            TrackWriter(track: "others", directory: dir) { seg in
                // 在写入线程上同步记下这一段（退出 App 时最后一段也能进队列），再回主线程开始上传
                // 整段都很安静（低于约 -50 dB）或太短的不传
                if seg.peak < 0.003 || seg.duration < 0.5 { try? FileManager.default.removeItem(at: seg.url); return }
                let saved = Uploader.writeMeta(seg.url, .init(owner: owner, meetingId: meetingId, session: session, track: "others", seq: seg.seq,
                                                  at: Int64(seg.at.timeIntervalSince1970 * 1000), start: start,
                                                  duration: Int(seg.duration * 1000)))
                Task { @MainActor in Uploader.shared.enqueued(saved: saved) }
            }
        }

        // 回声消除（VoiceProcessingIO）会同时绑定默认输出设备；在无其他会议/音频播放的本地麦克风录音时不仅无益，
        // 还会压低现场人声、触发蓝牙切换并容易与 SystemAudioTap 聚合设备互相打断导致静音。
        // 仅在检测到有其他 App 正在播放声音或活跃会议占用麦克风时才尝试开启回声消除，无需用户手动切换模式。
        let probe = (try? await RecorderAudioQueue.perform {
            StartupAudioProbe(otherAppOutput: SystemAudioTap.otherAppOutputInUse(),
                              micProcesses: SystemAudioTap.processesUsingMicrophone())
        }) ?? StartupAudioProbe(otherAppOutput: false, micProcesses: [])
        guard captureGen == gen else { throw CancellationError() }
        let hasExternalAudio = probe.otherAppOutput || MeetingWatcher.activeMeetingApp(from: probe.micProcesses) != nil
        let initialWantVP = echoCancellation && hasExternalAudio
        if !hasExternalAudio {
            vpDisabledForSession = true
        }

        // 先启动麦克风引擎（再建 SystemAudioTap 聚合设备），避免旁路聚合设备抢先干扰 VoiceProcessingIO 配对默认输入/输出
        let slot = MicWriterSlot()
        micSlot = slot
        try await startEngine(wantVP: initialWantVP, slot: slot, gen: gen)
        guard captureGen == gen else { throw CancellationError() }

        // 系统声音：录不了就只录麦克风
        let sys = makeSystemWriter()
        let tapRef = tap
        do {
            try await RecorderAudioQueue.perform {
                try tapRef.start { buffer in sys.append(buffer) }
            }
            guard captureGen == gen else { throw CancellationError() }
            system = sys
            withSystem = true
            tap.onOutputChange { [weak self] in Task { @MainActor in self?.scheduleRestartTap() } }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            system = nil
            withSystem = false
            self.error = String(localized: "录不了电脑播放的声音，这次只录麦克风：\(error.localizedDescription)")
        }

        // 纯本地麦克风录音（系统旁路未收到任何电脑声音）按 "room" 轨上传，服务端立即转写而不等待 60 秒回声窗口；
        // 一旦收到电脑播放的会议声音，自动切为 "me" 轨与 "others" 分轨去回声
        let sysForTrack: TrackWriter? = withSystem ? sys : nil
        let micWriter = TrackWriter(track: "mic", directory: dir) { seg in
            if seg.peak < 0.003 || seg.duration < 0.5 { try? FileManager.default.removeItem(at: seg.url); return }
            let track = (sysForTrack?.heardAnything == true) ? "me" : "room"
            let saved = Uploader.writeMeta(seg.url, .init(owner: owner, meetingId: meetingId, session: session, track: track, seq: seg.seq,
                                              at: Int64(seg.at.timeIntervalSince1970 * 1000), start: start,
                                              duration: Int(seg.duration * 1000)))
            Task { @MainActor in Uploader.shared.enqueued(saved: saved) }
        }
        mic = micWriter
        slot.set(micWriter)

        // 启动 SystemAudioTap 聚合设备期间，Core Audio 可能触发 AVAudioEngineConfigurationChange 并自动停掉引擎
        // （此时 meeting 尚未赋值、isRecording 仍为 false）；核查引擎是否仍在运行，被打断则干净重建为纯输入引擎
        let engineBox = engine.map(EngineBox.init)
        let engineRunning = (try? await RecorderAudioQueue.perform { engineBox?.engine.isRunning == true }) ?? false
        guard captureGen == gen else { throw CancellationError() }
        if (!withSystem && voiceProcessing) || engineConfigChangedDuringStart || !engineRunning {
            if voiceProcessing && (engineConfigChangedDuringStart || !engineRunning) {
                vpDisabledForSession = true
                Self.log.error("mic engine interrupted during SystemAudioTap start (configChanged=\(self.engineConfigChangedDuringStart), running=\(engineRunning)); falling back to plain input")
            }
            engineConfigChangedDuringStart = false
            try await startEngine(wantVP: false, slot: slot, gen: gen)
            guard captureGen == gen else { throw CancellationError() }
        }

        meeting = m
        scheduleMicHealthCheck(gen: gen)
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
            Task { @MainActor in Recorder.shared.tick() }
        }
        // 合上盖子：先停（醒来时会议多半已经结束）
        sleepObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in Recorder.shared.stop() }
        }
    }

    func stop() {
        guard isRecording else { return }
        stopCapture()
        Task { await MeetingStore.shared.refresh() }
    }

    private func stopCapture() {
        captureGen += 1
        capturing = false
        engineConfigChangedDuringStart = false
        vpDisabledForSession = false
        micPlainRetryCount = 0
        vpRestartTimestamps = []
        outputActiveTicks = 0
        tickCounter = 0
        outputProbeInFlight = false
        AppHandoff.stopped(meeting?.id)
        tapRestartTask?.cancel()
        tapRestartTask = nil
        engineRestartTask?.cancel()
        engineRestartTask = nil
        micHealthTask?.cancel()
        micHealthTask = nil
        timer?.invalidate(); timer = nil
        if let o = sleepObserver { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        sleepObserver = nil
        micSlot?.set(nil)
        micSlot = nil
        tap.removeOutputListener()
        let tapRef = tap
        let oldEngine = detachEngine()
        RecorderAudioQueue.later {
            tapRef.stop()
            if let old = oldEngine?.engine {
                old.inputNode.removeTap(onBus: 0)
                old.stop()
            }
        }
        mic?.finish()
        system?.finish()
        mic = nil
        system = nil
        meeting = nil
        notice = nil
        micLevel = 0
        systemLevel = 0
        withSystem = false
        systemSilent = false
    }

    // MARK: 麦克风

    private func startEngine(wantVP: Bool, slot: MicWriterSlot, gen: Int) async throws {
        do {
            try await startEngine(voiceProcessing: wantVP, slot: slot, gen: gen)
        } catch where wantVP && !(error is CancellationError) {
            // 回声消除起不来（报 -10877 / -10875 之类：输入输出采样率不匹配、蓝牙耳机或会议软件占用回声消除）：
            // 用全新引擎干净回退到无回声消除模式，把错误码和设备记入日志
            vpDisabledForSession = true
            let detail = diagnostics(error)
            Self.log.error("voice processing failed: \(detail, privacy: .public)")
            try await startEngine(voiceProcessing: false, slot: slot, gen: gen)
            // 会议软件自己开着回声消除时总是这样，录音不受影响（回声在转写时去掉）：不当错误显示，诊断只写日志
            notice = String(localized: "会议软件在用回声消除，这里就不开了；外放时漏进麦克风的对方说话会在转写时去掉")
        }
    }

    nonisolated private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Recorder", category: "audio")

    /// 错误码 + 当前的麦克风和输出设备
    private func diagnostics(_ error: Error) -> String {
        let code = (lastEngineError as NSError?)?.code ?? (error as NSError).code
        return String(localized: "错误 \(String(code))；\(SystemAudioTap.deviceSummary())")
    }

    /// 每次都用一个新的引擎，并放在后台音频队列上启停，避免主线程 QoS 优先级反转（Hang Risk）
    private func startEngine(voiceProcessing wantVP: Bool, slot: MicWriterSlot, gen: Int) async throws {
        let previous = detachEngine()
        lastEngineError = nil
        let result: EngineResult
        do {
            result = try await RecorderAudioQueue.perform {
                if let old = previous?.engine {
                    old.inputNode.removeTap(onBus: 0)
                    old.stop()
                }
                slot.resetStats()
                return try Self.buildAndStartEngine(voiceProcessing: wantVP, slot: slot)
            }
        } catch {
            lastEngineError = error
            if error is SystemAudioTap.Failure { throw error }
            throw SystemAudioTap.Failure(message: String(localized: "无法开始录音（麦克风可能正被其他 App 独占）：\(error.localizedDescription)") + "\n" + SystemAudioTap.deviceSummary())
        }
        guard captureGen == gen else {
            let orphan = EngineBox(engine: result.engine)
            RecorderAudioQueue.later {
                orphan.engine.inputNode.removeTap(onBus: 0)
                orphan.engine.stop()
            }
            throw CancellationError()
        }
        self.engine = result.engine
        self.voiceProcessing = result.voiceProcessing
        // 麦克风换了（插拔耳机、或启动期间被系统音频聚合设备打断）：记录或防抖后重建引擎
        engineObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: result.engine, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.handleEngineConfigChange() }
        }
    }

    nonisolated private static func buildAndStartEngine(voiceProcessing wantVP: Bool, slot: MicWriterSlot) throws -> EngineResult {
        let engine = AVAudioEngine()
        let input = engine.inputNode
        if wantVP {
            do {
                try input.setVoiceProcessingEnabled(true)
            } catch {
                Self.log.error("setVoiceProcessingEnabled failed: \(error.localizedDescription, privacy: .public)")
                throw error
            }
            guard input.isVoiceProcessingEnabled else {
                throw NSError(domain: "ArdelvaRecorder", code: -10875, userInfo: [NSLocalizedDescriptionKey: "voice processing unavailable"])
            }
            // 不要把会议的声音压低
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            // 回声消除是输入、输出一对：输出那一路（downlink）没有接进引擎时，系统每个周期都报
            // 「audio time stamp does not have valid sample time」「failed to run downlink DSP」，
            // 日志刷屏、耗电很高。接上一路不出声的输出，让它按时拿到（静音的）数据
            engine.mainMixerNode.outputVolume = 0
            engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)
        }
        // 注意：不开回声消除时绝不能访问 engine.mainMixerNode / outputNode，
        // 否则会隐式建立输出图并在断开后导致 CheckCanPerformIO 失败（560227702 / !dev）
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw SystemAudioTap.Failure(message: String(localized: "没有找到麦克风"))
        }
        let firstOnly = wantVP && input.isVoiceProcessingEnabled
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            slot.append(buffer, firstChannelOnly: firstOnly)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            engine.stop()
            Self.log.error("engine start failed (voice processing \(wantVP)): \(error.localizedDescription, privacy: .public); \(SystemAudioTap.deviceSummary(), privacy: .public)")
            throw error
        }
        return EngineResult(engine: engine, voiceProcessing: firstOnly)
    }

    private func detachEngine() -> EngineBox? {
        if let o = engineObserver { NotificationCenter.default.removeObserver(o) }
        engineObserver = nil
        voiceProcessing = false
        guard let current = engine else { return nil }
        engine = nil
        return EngineBox(engine: current)
    }

    private func handleEngineConfigChange() {
        if isRecording {
            scheduleRestartEngine()
        } else if capturing {
            engineConfigChangedDuringStart = true
        }
    }

    private func scheduleRestartEngine() {
        guard isRecording else { return }
        if voiceProcessing {
            let now = Date()
            vpRestartTimestamps = vpRestartTimestamps.filter { now.timeIntervalSince($0) < 5 }
            vpRestartTimestamps.append(now)
            if vpRestartTimestamps.count >= 2 {
                vpDisabledForSession = true
                Self.log.error("repeated AVAudioEngineConfigurationChange while voiceProcessing enabled; disabling voice processing for session")
            }
        }
        let gen = captureGen
        engineRestartTask?.cancel()
        engineRestartTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self, self.captureGen == gen, self.isRecording, let slot = self.micSlot else { return }
            do {
                let wantVP = self.echoCancellation && self.withSystem && !self.vpDisabledForSession
                try await self.startEngine(wantVP: wantVP, slot: slot, gen: gen)
                guard self.captureGen == gen, self.isRecording else { return }
                self.scheduleMicHealthCheck(gen: gen)
            } catch is CancellationError {
                return
            } catch {
                guard self.captureGen == gen, self.isRecording else { return }
                self.error = error.localizedDescription
                self.stop()
            }
        }
    }

    /// 启动或重建麦克风引擎后检查 2.5 秒内是否真的收到麦克风音频；
    /// 若 VoiceProcessingIO 静默卡死/输出全零（或与系统音频旁路冲突），自动切回纯输入模式，无需用户干预
    private func scheduleMicHealthCheck(gen: Int) {
        micHealthTask?.cancel()
        micHealthTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(2500))
            guard !Task.isCancelled, let self, self.captureGen == gen, self.isRecording, let slot = self.micSlot else { return }
            let stats = slot.stats()
            let engineBox = self.engine.map(EngineBox.init)
            let running = (try? await RecorderAudioQueue.perform { engineBox?.engine.isRunning == true }) ?? false
            guard !Task.isCancelled, self.captureGen == gen, self.isRecording else { return }

            if self.voiceProcessing && (!running || stats.callbacks == 0 || !stats.heardNonZero) {
                self.vpDisabledForSession = true
                Self.log.error("mic health check failed with voice processing (running=\(running), callbacks=\(stats.callbacks), nonZero=\(stats.heardNonZero)); restarting without voice processing; \(SystemAudioTap.deviceSummary(), privacy: .public)")
                do {
                    try await self.startEngine(wantVP: false, slot: slot, gen: gen)
                    guard self.captureGen == gen, self.isRecording else { return }
                    self.scheduleMicHealthCheck(gen: gen)
                } catch is CancellationError {
                    return
                } catch {
                    guard self.captureGen == gen, self.isRecording else { return }
                    self.error = error.localizedDescription
                    self.stop()
                }
                return
            }

            if !self.voiceProcessing && (!running || stats.callbacks == 0), self.micPlainRetryCount < 1 {
                self.micPlainRetryCount += 1
                Self.log.error("mic health check failed without voice processing (running=\(running), callbacks=\(stats.callbacks)); retrying once; \(SystemAudioTap.deviceSummary(), privacy: .public)")
                do {
                    try await self.startEngine(wantVP: false, slot: slot, gen: gen)
                    guard self.captureGen == gen, self.isRecording else { return }
                    self.scheduleMicHealthCheck(gen: gen)
                } catch is CancellationError {
                    return
                } catch {
                    guard self.captureGen == gen, self.isRecording else { return }
                    self.error = error.localizedDescription
                    self.stop()
                }
            }
        }
    }

    /// 输出设备或蓝牙采样率切换时常在几百毫秒内连续抖动多次，合并为一次重建并在瞬时失败时短重试一次
    private func scheduleRestartTap() {
        guard isRecording, system != nil else { return }
        let gen = captureGen
        tapRestartTask?.cancel()
        tapRestartTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, let self, self.captureGen == gen else { return }
            await self.restartTap(gen: gen)
        }
    }

    private func restartTap(gen: Int) async {
        guard captureGen == gen, isRecording, let sys = system else { return }
        let tapRef = tap
        do {
            try await RecorderAudioQueue.perform {
                try tapRef.start { buffer in sys.append(buffer) }
            }
        } catch {
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, captureGen == gen, isRecording, let sys2 = system else { return }
            do {
                try await RecorderAudioQueue.perform {
                    try tapRef.start { buffer in sys2.append(buffer) }
                }
            } catch {
                guard captureGen == gen, isRecording else { return }
                self.error = String(localized: "换了声音输出设备后录不了电脑的声音：\(error.localizedDescription)")
            }
        }
    }

    // MARK: 状态

    private func tick() {
        now = Date()
        micLevel = mic?.level ?? 0
        systemLevel = system?.level ?? 0
        tickCounter += 1
        // 仅在别的 App 确实在播放声音、却持续 20 秒仍未收到系统音频时提示去开「系统录音」权限
        // （没权限时系统只给静音不报错；无会议纯本地录麦克风时不误报）
        if let system {
            if system.heardAnything {
                systemSilent = false
            } else if !systemSilent, tickCounter % 10 == 0, !outputProbeInFlight {
                outputProbeInFlight = true
                let gen = captureGen
                Task { [weak self] in
                    let active = (try? await RecorderAudioQueue.perform { SystemAudioTap.otherAppOutputInUse() }) ?? false
                    guard let self else { return }
                    self.outputProbeInFlight = false
                    guard self.captureGen == gen, self.isRecording, let sys = self.system, !sys.heardAnything else { return }
                    if active {
                        self.outputActiveTicks += 1
                        if self.outputActiveTicks >= 20 { self.systemSilent = true }
                    }
                }
            }
        }
    }

    static func defaultTitle(_ app: String?) -> String {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMdHHmm")
        let date = f.string(from: Date())
        if let app { return String(localized: "\(app) 会议 \(date)") }
        return String(localized: "会议 \(date)")
    }

    static func elapsed(_ s: TimeInterval) -> String {
        let t = max(0, Int(s))
        return t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60) : String(format: "%02d:%02d", t / 60, t % 60)
    }

    /// 打开系统设置的「屏幕与系统录音」
    static func openPrivacySettings() {
        if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") { NSWorkspace.shared.open(u) }
    }
}

/// CoreAudio / AVAudioEngine 启停专用串行队列（.userInitiated），避免在 @MainActor 上同步等待音频 IPC 引发 QoS 反转与 Hang Risk
private enum RecorderAudioQueue {
    private static let queue = DispatchQueue(label: "ardelva.recorder.audio", qos: .userInitiated)

    static func perform<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { c in
            queue.async {
                do { c.resume(returning: try work()) } catch { c.resume(throwing: error) }
            }
        }
    }

    static func later(_ work: @escaping @Sendable () -> Void) {
        queue.async(execute: work)
    }
}

/// 线程安全的麦克风写入槽位：先启动 AVAudioEngine、待 SystemAudioTap 结果确定后再绑定写入器，并统计回调健康状态
private final class MicWriterSlot: @unchecked Sendable {
    struct Stats: Sendable {
        var callbacks: Int
        var heardNonZero: Bool
    }

    private let lock = NSLock()
    private var writer: TrackWriter?
    private var callbacks = 0
    private var heardNonZero = false

    func set(_ next: TrackWriter?) {
        lock.withLock { writer = next }
    }

    func resetStats() {
        lock.withLock {
            callbacks = 0
            heardNonZero = false
        }
    }

    func stats() -> Stats {
        lock.withLock { Stats(callbacks: callbacks, heardNonZero: heardNonZero) }
    }

    func append(_ buffer: AVAudioPCMBuffer, firstChannelOnly: Bool) {
        let (current, alreadyHeard) = lock.withLock { () -> (TrackWriter?, Bool) in
            callbacks += 1
            return (writer, heardNonZero)
        }
        if !alreadyHeard, Self.hasNonZeroSample(buffer, firstChannelOnly: firstChannelOnly) {
            lock.withLock { heardNonZero = true }
        }
        current?.append(buffer, firstChannelOnly: firstChannelOnly)
    }

    private static func hasNonZeroSample(_ b: AVAudioPCMBuffer, firstChannelOnly: Bool) -> Bool {
        let n = Int(b.frameLength)
        let channels = Int(b.format.channelCount)
        guard n > 0, channels > 0 else { return false }
        let use = firstChannelOnly ? 1 : min(channels, 2)
        if let data = b.floatChannelData {
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    for c in 0..<use where p[i * channels + c] != 0 { return true }
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n where p[i] != 0 { return true }
                }
            }
            return false
        }
        if let data = b.int16ChannelData {
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    for c in 0..<use where p[i * channels + c] != 0 { return true }
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n where p[i] != 0 { return true }
                }
            }
            return false
        }
        if let data = b.int32ChannelData {
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    for c in 0..<use where p[i * channels + c] != 0 { return true }
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n where p[i] != 0 { return true }
                }
            }
            return false
        }
        return false
    }
}

private struct StartupAudioProbe: Sendable {
    let otherAppOutput: Bool
    let micProcesses: [SystemAudioTap.AudioClientProcess]
}

private struct EngineBox: @unchecked Sendable {
    let engine: AVAudioEngine
}

private struct EngineResult: @unchecked Sendable {
    let engine: AVAudioEngine
    let voiceProcessing: Bool
}


import SwiftUI

/// 实时语音对话（全屏，从聊天页输入框旁边的按钮打开）。
///
/// 工具确认：这个页面以 fullScreenCover 显示在 ChatView 上，ChatView 自己的确认框此时无法弹出，
/// 所以这里也挂一个同样的确认框（ChatView 在语音对话打开时不弹）。等待确认期间暂停听写，
/// 避免把用户的「好的」误当成新消息。
struct VoiceModeView: View {
    let conversationID: UUID
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(CloudSession.self) private var cloud
    @Environment(MemoryManager.self) private var memory
    @Environment(TTSPlayer.self) private var tts
    @Environment(\.dismiss) private var dismiss
    @State private var voice: VoiceConversation?

    private var lastReply: String? {
        store.messages(conversationID)
            .last { $0.role == .assistant && !$0.isNote && !$0.text.isEmpty }?
            .text
    }

    private var phase: VoiceConversation.Phase { voice?.phase ?? .idle }

    private var stateLabel: String {
        guard let voice else { return String(localized: "准备中…") }
        if runner.pendingApproval != nil || runner.pendingQuestion != nil { return String(localized: "等待你的确认") }
        if voice.micMuted && phase == .listening { return String(localized: "麦克风已静音") }
        switch phase {
        case .idle: return voice.errorMessage == nil ? String(localized: "准备中…") : String(localized: "无法开始")
        case .listening: return String(localized: "正在听")
        case .thinking: return String(localized: "思考中")
        case .speaking: return String(localized: "正在说")
        }
    }

    private var subtitle: String {
        guard let voice else { return "" }
        switch phase {
        case .listening:
            return voice.transcript.isEmpty ? String(localized: "说吧，说完停一下就会发送") : voice.transcript
        case .thinking:
            if !voice.transcript.isEmpty { return voice.transcript }
            let s = runner.statusText(in: conversationID)
            return s.isEmpty ? voice.lastUtterance : s
        case .speaking:
            return voice.transcript.isEmpty ? String(localized: "直接说话可以打断") : voice.transcript
        case .idle:
            return ""
        }
    }

    var body: some View {
        ZStack {
            LinearGradient(colors: [Color.black, Color(red: 0.08, green: 0.1, blue: 0.18)],
                           startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
            VStack(spacing: 20) {
                HStack {
                    Text(store.conversation(conversationID)?.title ?? String(localized: "语音对话"))
                        .appFont(.headline)
                        .lineLimit(1)
                    Spacer()
                }
                .foregroundStyle(.white.opacity(0.8))
                .padding(.horizontal)

                Spacer(minLength: 10)

                VoiceOrb(phase: phase, muted: voice?.micMuted ?? false) { voice?.currentLevel() ?? 0 }
                    .frame(width: 220, height: 220)
                    .accessibilityHidden(true)

                Text(stateLabel)
                    .appFont(.title2, .serif, weight: .semibold)
                    .foregroundStyle(.white)
                    .accessibilityAddTraits(.updatesFrequently)

                Text(subtitle)
                    .appFont(.body)
                    .foregroundStyle(.white.opacity(0.75))
                    .multilineTextAlignment(.center)
                    .lineLimit(4)
                    .padding(.horizontal, 24)
                    .frame(minHeight: 60, alignment: .top)

                Spacer(minLength: 10)

                if let reply = lastReply {
                    ScrollView {
                        Text(reply)
                            .appFont(.callout)
                            .foregroundStyle(.white.opacity(0.85))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 160)
                    .padding(12)
                    .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
                    .padding(.horizontal)
                }

                if let e = voice?.errorMessage ?? tts.lastError {
                    Text(e)
                        .appFont(.footnote)
                        .foregroundStyle(.orange)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal)
                }

                HStack(spacing: 36) {
                    controlButton(voice?.micMuted == true ? "mic.slash.fill" : "mic.fill",
                                  label: voice?.micMuted == true ? String(localized: "取消静音") : String(localized: "静音麦克风"),
                                  tint: voice?.micMuted == true ? Color.orange : Color.white.opacity(0.25)) {
                        voice?.toggleMute()
                    }
                    controlButton("hand.raised.fill", label: String(localized: "打断"), tint: Color.white.opacity(0.25)) {
                        voice?.interrupt()
                    }
                    .disabled(phase != .speaking && phase != .thinking)
                    controlButton("xmark", label: String(localized: "结束"), tint: Color.red) {
                        voice?.stop()
                        dismiss()
                    }
                }
                .padding(.bottom, 12)
            }
            .padding(.top, 12)
        }
        .preferredColorScheme(.dark)
        .sheet(item: approvalBinding) { req in
            ApprovalView(request: req) { ok in runner.answerApproval(ok, id: req.id) }
        }
        .sheet(item: questionBinding) { req in
            QuestionSheetView(request: req) { ans in runner.answerQuestion(ans, id: req.id) }
        }
        .onChange(of: runner.pendingApproval?.id) {
            voice?.setPausedForApproval(runner.pendingApproval != nil || runner.pendingQuestion != nil)
        }
        .onChange(of: runner.pendingQuestion?.id) {
            voice?.setPausedForApproval(runner.pendingApproval != nil || runner.pendingQuestion != nil)
        }
        .task {
            guard voice == nil else { return }
            store.visibleConversationID = conversationID
            let v = VoiceConversation(convID: conversationID, runner: runner, cloud: cloud, tts: tts)
            voice = v
            v.setPausedForApproval(runner.pendingApproval != nil || runner.pendingQuestion != nil)
            let speechCfg = store.activeService(.speech)
            let cloudServiceID: UUID? = (speechCfg?.kind == .appleSpeech)
                ? store.servicesOf(.speech).first(where: { $0.kind != .appleSpeech })?.id
                : speechCfg?.id
            await v.start(serviceID: cloudServiceID, hints: memory.speechHints(), fixes: memory.recognitionFixes())
        }
        .onDisappear { voice?.stop() }
    }

    private var approvalBinding: Binding<ApprovalRequest?> {
        let shown = runner.pendingApproval
        return Binding(get: { shown },
                       set: { if $0 == nil, let id = shown?.id { runner.answerApproval(false, id: id) } })
    }

    private var questionBinding: Binding<QuestionRequest?> {
        let shown = runner.pendingQuestion
        return Binding(get: { shown },
                       set: { if $0 == nil, let id = shown?.id { runner.answerQuestion(.skipped, id: id) } })
    }

    private func controlButton(_ icon: String, label: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon)
                    .iconFont(.xxl, weight: .regular)
                    .foregroundStyle(.white)
                    .frame(width: 64, height: 64)
                    .background(tint, in: Circle())
                Text(label).appFont(.caption).foregroundStyle(.white.opacity(0.8))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// 中间的光球：听的时候随音量缩放，思考时呼吸，说话时波动
private struct VoiceOrb: View {
    let phase: VoiceConversation.Phase
    let muted: Bool
    let level: () -> Float

    private var colors: [Color] {
        if muted { return [.gray, .gray.opacity(0.5)] }
        switch phase {
        case .listening: return [Color(red: 0.3, green: 0.6, blue: 1), Color(red: 0.2, green: 0.9, blue: 0.9)]
        case .thinking: return [Color(red: 0.6, green: 0.4, blue: 1), Color(red: 0.9, green: 0.4, blue: 0.8)]
        case .speaking: return [Color(red: 0.2, green: 0.85, blue: 0.5), Color(red: 0.6, green: 0.95, blue: 0.4)]
        case .idle: return [.gray, .gray.opacity(0.5)]
        }
    }

    var body: some View {
        TimelineView(.animation) { ctx in
            let t = ctx.date.timeIntervalSinceReferenceDate
            let lvl = Double(muted ? 0 : level())
            let scale: Double = {
                switch phase {
                case .listening: return 0.82 + min(0.3, lvl * 0.5)
                case .thinking: return 0.85 + 0.05 * sin(t * 2.5)
                case .speaking: return 0.9 + 0.06 * sin(t * 6) + 0.03 * sin(t * 11)
                case .idle: return 0.8
                }
            }()
            ZStack {
                Circle()
                    .fill(RadialGradient(colors: [colors[0].opacity(0.35), .clear],
                                         center: .center, startRadius: 40, endRadius: 110))
                    .scaleEffect(scale * 1.15)
                Circle()
                    .fill(LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing))
                    .scaleEffect(scale)
                    .rotationEffect(.radians(t * 0.4))
                    .shadow(color: colors[0].opacity(0.6), radius: 30)
            }
        }
    }
}

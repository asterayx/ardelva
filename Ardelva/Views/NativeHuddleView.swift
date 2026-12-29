import SwiftUI

#if canImport(LiveKit)
import LiveKit
#endif

/// 全局原生 Huddle 音视频浮层（挂在 App 根视图上，切换团队 / 资料库 / 助理 / 计划不断线）：
/// - 展开时呈全屏通话舞台（支持多参会者宫格、Mac 桌面/窗口纯画面共享、移动端缩放观看共享屏幕）；
/// - 收起时呈轻量悬浮条，随时静音、展开或挂断。
struct NativeHuddleOverlay: View {
    @State private var manager = NativeHuddleManager.shared
    @State private var confirmEndAll = false

    var body: some View {
        if let session = manager.session {
            Group {
                if manager.isMinimized {
                    NativeHuddleMiniBarDock(session: session, manager: manager)
                        .transition(.move(edge: .top).combined(with: .opacity))
                } else {
                    NativeHuddleStageView(
                        session: session,
                        manager: manager,
                        onRequestEndAll: { confirmEndAll = true }
                    )
                    .transition(.opacity)
                    // 通话界面盖住整个 App：旁白不再读到下面的页面
                    .accessibilityElement(children: .contain)
                    .accessibilityAddTraits(.isModal)
                }
            }
            .overlay(alignment: .top) {
                if let call = manager.incoming {
                    NativeHuddleIncomingBanner(call: call, manager: manager)
                        .padding(.horizontal, Theme.Space.lg)
                        .padding(.top, Theme.Space.md)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.2), value: manager.isMinimized)
            .animation(.snappy(duration: 0.2), value: manager.incoming)
            .alert(
                String(localized: "接管屏幕共享"),
                isPresented: Binding(
                    get: { manager.takeoverPrompt != nil },
                    set: { if !$0 { manager.dismissScreenShareTakeover() } }
                )
            ) {
                Button(String(localized: "接管共享")) {
                    manager.confirmScreenShareTakeover()
                }
                Button(String(localized: "取消"), role: .cancel) {
                    manager.dismissScreenShareTakeover()
                }
            } message: {
                if let prompt = manager.takeoverPrompt {
                    Text(String(localized: "\(prompt.sharerName) 正在共享屏幕，是否接管共享？"))
                }
            }
            .confirmationDialog(
                String(localized: "结束全员通话？所有参与者将被移出房间。"),
                isPresented: $confirmEndAll,
                titleVisibility: .visible
            ) {
                Button(String(localized: "结束通话"), role: .destructive) {
                    manager.endCallForAll()
                }
                Button(String(localized: "取消"), role: .cancel) {}
            }
        } else if let call = manager.incoming {
            NativeHuddleIncomingScreen(call: call, manager: manager)
                .transition(.opacity)
                .accessibilityElement(children: .contain)
                .accessibilityAddTraits(.isModal)
        }
    }
}

// MARK: - 仿电话的界面

/// 电话样式的底板和上半部分：深色背景，头像、名字、一行状态
private struct PhoneCallBackdrop<Status: View, Content: View>: View {
    let name: String
    @ViewBuilder let status: Status
    @ViewBuilder let content: Content

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [Theme.dynamic(light: 0x24414C, dark: 0x24414C), Theme.dynamic(light: 0x0E161B, dark: 0x0E161B)],
                startPoint: .top, endPoint: .bottom
            )
            .ignoresSafeArea()

            VStack(spacing: 0) {
                VStack(spacing: Theme.Space.lg) {
                    Text(HuddleAvatar.initial(for: name))
                        .appFont(.largeTitle, weight: .semibold)
                        .foregroundStyle(.white)
                        .frame(width: 104, height: 104)
                        .background(Theme.action.opacity(0.45), in: Circle())
                        .accessibilityHidden(true)
                    Text(name)
                        .appFont(.title, weight: .semibold)
                        .foregroundStyle(.white)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                    status
                        .appFont(.body)
                        .monospacedDigit()
                        .foregroundStyle(.white.opacity(0.75))
                }
                .padding(.horizontal, Theme.Space.xxxl)
                .padding(.top, 72)

                Spacer(minLength: Theme.Space.xxxl)
                content
            }
            .padding(.bottom, Theme.Space.xxxl)
        }
        // 固定深色，和系统电话界面一样，不随浅色主题变
        .environment(\.colorScheme, .dark)
    }
}

/// 电话样式的大圆按钮
private struct PhoneCallButton: View {
    enum Tone { case normal, on, hangUp, accept }
    let icon: String
    let label: String
    var tone: Tone = .normal
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: Theme.Space.md) {
                Image(systemName: icon)
                    .iconFont(.xl, weight: .medium)
                    .foregroundStyle(tone == .on ? .black : .white)
                    .frame(width: 72, height: 72)
                    .background(background, in: Circle())
                Text(label)
                    .appFont(.caption)
                    .foregroundStyle(.white)
                    .lineLimit(1)
            }
            .frame(minWidth: 88)
            .contentShape(Rectangle())
            .opacity(disabled ? 0.45 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityAddTraits(tone == .on ? .isSelected : [])
    }

    private var background: Color {
        switch tone {
        case .normal: .white.opacity(0.18)
        case .on: .white
        case .hangUp: Theme.dynamic(light: 0xC2382F, dark: 0xC2382F)
        case .accept: Theme.dynamic(light: 0x2F7D4F, dark: 0x2F7D4F)
        }
    }
}

/// 全屏来电：系统来电界面用不了时才出现
private struct NativeHuddleIncomingScreen: View {
    let call: NativeIncomingCall
    let manager: NativeHuddleManager

    var body: some View {
        PhoneCallBackdrop(name: call.callerName) {
            Text(manager.answering
                ? String(localized: "正在接听…")
                : call.isVideo ? String(localized: "邀请你进行视频通话") : String(localized: "邀请你进行语音通话"))
        } content: {
            HStack {
                PhoneCallButton(icon: "phone.down.fill", label: String(localized: "拒绝"), tone: .hangUp, disabled: manager.answering) {
                    manager.answerIncoming(accept: false)
                }
                Spacer()
                PhoneCallButton(icon: call.isVideo ? "video.fill" : "phone.fill", label: String(localized: "接听"), tone: .accept, disabled: manager.answering) {
                    manager.answerIncoming(accept: true)
                }
            }
            .frame(maxWidth: 320)
            .padding(.horizontal, Theme.Space.xxxl)
            .padding(.bottom, Theme.Space.xxxl)
        }
        .onAppear { UIAccessibility.post(notification: .announcement, argument: String(localized: "\(call.callerName) 来电")) }
    }
}

/// 1:1 语音通话：谁都没开摄像头、没共享屏幕时用
private struct NativeHuddlePhoneStage: View {
    let session: NativeHuddleSession
    let manager: NativeHuddleManager

    var body: some View {
        PhoneCallBackdrop(name: session.channelName) {
            VStack(spacing: Theme.Space.lg) {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in Text(status(now: ctx.date)).multilineTextAlignment(.center) }
                if case .error = manager.connectionState {
                    Button(String(localized: "重试")) { manager.retryConnect() }
                        .appFont(.subheadline, weight: .semibold)
                        .foregroundStyle(.white)
                        .padding(.horizontal, Theme.Space.xl)
                        .padding(.vertical, Theme.Space.md)
                        .background(.white.opacity(0.18), in: Capsule())
                        .buttonStyle(.plain)
                }
                if !session.notesNotice.isEmpty {
                    Label(session.notesNotice, systemImage: "record.circle")
                        .appFont(.caption, weight: .medium)
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                }
                ForEach(manager.notices) { notice in
                    Text(notice.text)
                        .appFont(.caption, weight: .medium)
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, Theme.Space.lg)
                        .padding(.vertical, Theme.Space.sm)
                        .background(.white.opacity(0.18), in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                }
            }
        } content: {
            VStack(spacing: Theme.Space.xxxl) {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Theme.Space.md), count: 3), spacing: Theme.Space.xxl) { buttons }
                PhoneCallButton(icon: "phone.down.fill", label: String(localized: "挂断"), tone: .hangUp) {
                    manager.disconnect(notifyWeb: true, userInitiated: true)
                }
            }
            .frame(maxWidth: 360)
            .padding(.horizontal, Theme.Space.xl)
        }
        .overlay(alignment: .topLeading) {
            Button { manager.setMinimized(true) } label: {
                Image(systemName: "chevron.down")
                    .iconFont(.lg, weight: .semibold)
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(.white.opacity(0.18), in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .padding(Theme.Space.xl)
            .accessibilityLabel(String(localized: "收起小窗"))
        }
    }

    private var connected: Bool { manager.connectionState == .connected }

    @ViewBuilder private var buttons: some View {
        PhoneCallButton(icon: "mic.slash.fill", label: String(localized: "静音"), tone: manager.micEnabled ? .normal : .on,
                        disabled: manager.micBusy || !connected) { manager.toggleMicrophone() }
        #if !targetEnvironment(macCatalyst)
        if manager.audioRoutes.count > 1 {
            PhoneCallButton(icon: "speaker.wave.2.fill", label: String(localized: "免提"),
                            tone: manager.audioRoute == .speaker ? .on : .normal) { manager.toggleSpeaker() }
        }
        #endif
        PhoneCallButton(icon: "video.fill", label: String(localized: "摄像头"), disabled: manager.cameraBusy || !connected) { manager.toggleCamera() }
        PhoneCallButton(icon: manager.notesRecording ? "record.circle" : "doc.text.fill",
                        label: manager.notesLabel,
                        tone: manager.notesRecording ? .on : .normal,
                        disabled: !manager.canToggleNotes) { manager.toggleNotes() }
        #if !targetEnvironment(macCatalyst)
        // 连着蓝牙耳机的手机：免提开关之外，再给一个能选听筒的菜单
        if manager.audioRoutes.count > 2 {
            Menu {
                Picker("", selection: Binding(get: { manager.audioRoute }, set: { manager.selectAudioRoute($0) })) {
                    ForEach(manager.audioRoutes, id: \.self) { Label($0.label, systemImage: $0.icon).tag($0) }
                }
            } label: {
                PhoneCallButton(icon: manager.audioRoute.icon, label: manager.audioRoute.label) {}.allowsHitTesting(false)
            }
            .accessibilityHint(String(localized: "切换音频输出"))
        }
        #endif
        if NativeHuddleManager.platformSupportsScreenShare && session.canScreenShare {
            PhoneCallButton(icon: "rectangle.on.rectangle", label: String(localized: "共享桌面/窗口"),
                            disabled: manager.screenShareBusy || !connected) { manager.toggleScreenShare() }
        }
    }

    private func status(now: Date) -> String {
        switch manager.connectionState {
        case .connecting: manager.askingMicrophone ? String(localized: "请先允许使用麦克风") : String(localized: "正在连接…")
        case .reconnecting: String(localized: "正在重连…")
        case .error(let message): message
        case .connected, .idle:
            session.status == "ringing" && manager.participants.count <= 1
                ? String(localized: "正在呼叫对方…")
                : formatHuddleElapsed(from: session.startedAt, to: now)
        }
    }
}

// MARK: - 通话中的来电

private struct NativeHuddleIncomingBanner: View {
    let call: NativeIncomingCall
    let manager: NativeHuddleManager

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            HStack(spacing: Theme.Space.md) {
                Image(systemName: call.isVideo ? "video.fill" : "phone.fill")
                    .iconFont(.md, weight: .medium)
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(Theme.ok, in: Circle())
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Theme.Space.xxs) {
                    Text(call.callerName)
                        .appFont(.subheadline, weight: .semibold)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    Text(call.isVideo ? String(localized: "邀请你进行视频通话") : String(localized: "邀请你进行语音通话"))
                        .appFont(.caption)
                        .foregroundStyle(Theme.secondaryInk)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: Theme.Space.md) {
                button(String(localized: "拒绝"), color: Theme.danger) { manager.answerIncoming(accept: false) }
                button(String(localized: "挂断并接听"), color: Theme.ok) { manager.answerIncoming(accept: true) }
            }
            .disabled(manager.answering)
            .opacity(manager.answering ? 0.5 : 1)
        }
        .padding(Theme.Space.lg)
        .frame(maxWidth: 460)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous)
                .strokeBorder(Theme.hairline, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 12, y: 4)
        .accessibilityElement(children: .contain)
        .onAppear { UIAccessibility.post(notification: .announcement, argument: String(localized: "\(call.callerName) 来电")) }
    }

    private func button(_ title: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .appFont(.subheadline, weight: .semibold)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(color, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - 悬浮小窗

/// 小窗默认放在顶栏下面，不挡标题和顶栏按钮；可以拖到别处，不会拖出屏幕
private struct NativeHuddleMiniBarDock: View {
    let session: NativeHuddleSession
    let manager: NativeHuddleManager

    @State private var drag: CGSize = .zero
    @State private var barSize: CGSize = .zero
    /// 顶栏的高度：小窗从它下面开始
    private static let topBar: CGFloat = 56

    var body: some View {
        GeometryReader { geo in
            let offset = clamp(manager.miniBarOffset, plus: drag, in: geo.size)
            NativeHuddleMiniBar(session: session, manager: manager)
                .background(GeometryReader { bar in
                    Color.clear.onChange(of: bar.size, initial: true) { barSize = bar.size }
                })
                .padding(.horizontal, Theme.Space.lg)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.top, Self.topBar)
                .offset(offset)
                .gesture(
                    DragGesture(minimumDistance: 6)
                        .onChanged { drag = $0.translation }
                        .onEnded { value in
                            manager.miniBarOffset = clamp(manager.miniBarOffset, plus: value.translation, in: geo.size)
                            drag = .zero
                        }
                )
        }
    }

    private func clamp(_ base: CGSize, plus move: CGSize, in area: CGSize) -> CGSize {
        let side = max(0, (area.width - barSize.width) / 2 - Theme.Space.md)
        let bottom = max(0, area.height - Self.topBar - barSize.height - Theme.Space.md)
        return CGSize(
            width: min(max(base.width + move.width, -side), side),
            height: min(max(base.height + move.height, Theme.Space.md - Self.topBar), bottom)
        )
    }
}

private struct NativeHuddleMiniBar: View {
    let session: NativeHuddleSession
    let manager: NativeHuddleManager

    var body: some View {
        HStack(spacing: Theme.Space.md) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)

            Button {
                manager.setMinimized(false)
            } label: {
                VStack(alignment: .leading, spacing: Theme.Space.xxs) {
                    Text(session.channelName)
                        .appFont(.subheadline, weight: .semibold)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(statusSummary(now: ctx.date))
                            .appFont(.caption)
                            .monospacedDigit()
                            .foregroundStyle(Theme.secondaryInk)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: Theme.Space.sm) {
                Button {
                    manager.toggleMicrophone()
                } label: {
                    Image(systemName: manager.micEnabled ? "mic.fill" : "mic.slash.fill")
                        .iconFont(.md, weight: .medium)
                        .foregroundStyle(manager.micEnabled ? Theme.ink : Theme.danger)
                        .frame(width: 34, height: 34)
                        .background(Theme.card, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(manager.micEnabled ? String(localized: "静音") : String(localized: "取消静音"))

                Button {
                    manager.setMinimized(false)
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .iconFont(.sm, weight: .medium)
                        .foregroundStyle(Theme.ink)
                        .frame(width: 34, height: 34)
                        .background(Theme.card, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "展开通话"))

                Button {
                    manager.disconnect(notifyWeb: true, userInitiated: true)
                } label: {
                    Image(systemName: "phone.down.fill")
                        .iconFont(.md, weight: .semibold)
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                        .background(Theme.danger, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "挂断"))
            }
        }
        .padding(.horizontal, Theme.Space.lg)
        .padding(.vertical, Theme.Space.md)
        .frame(maxWidth: 460)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous)
                .strokeBorder(Theme.hairline, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 12, y: 4)
    }

    private var statusColor: Color {
        switch manager.connectionState {
        case .connected: Theme.ok
        case .connecting, .reconnecting: Theme.warn
        case .error: Theme.danger
        case .idle: Theme.tertiaryInk
        }
    }

    private func statusSummary(now: Date) -> String {
        switch manager.connectionState {
        case .connecting:
            return String(localized: "正在连接…")
        case .reconnecting:
            return String(localized: "正在重连…")
        case .error:
            return String(localized: "连接中断")
        case .connected, .idle:
            if session.status == "ringing" && manager.participants.count <= 1 {
                return String(localized: "正在呼叫对方…")
            }
            let elapsed = formatHuddleElapsed(from: session.startedAt, to: now)
            return String(localized: "\(manager.participantCount) 人 · \(elapsed)")
        }
    }
}

// MARK: - 全屏通话舞台

private struct NativeHuddleStageView: View {
    let session: NativeHuddleSession
    let manager: NativeHuddleManager
    let onRequestEndAll: () -> Void

    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var screenFullscreen = false

    var body: some View {
        if screenFullscreen, let screen = manager.screenShare {
            ZStack {
                Color.black.ignoresSafeArea()
                NativeHuddleScreenStage(screen: screen, fullscreen: $screenFullscreen)
            }
            .persistentSystemOverlays(.hidden)
        } else if session.isDirect && !hasPicture {
            NativeHuddlePhoneStage(session: session, manager: manager)
        } else {
            stage
                // 对方停止共享后回到普通界面，下次共享不会突然又是全屏
                .onAppear { screenFullscreen = false }
        }
    }

    /// 有人开着摄像头或共享屏幕（包括正要打开的视频通话）
    private var hasPicture: Bool {
        if manager.screenShare != nil || manager.cameraEnabled || manager.cameraBusy { return true }
        #if canImport(LiveKit)
        return manager.participants.contains { $0.videoTrack != nil }
        #else
        return false
        #endif
    }

    private var stage: some View {
        ZStack {
            Theme.canvas.ignoresSafeArea()

            VStack(spacing: 0) {
                headerBar

                if case .error(let message) = manager.connectionState {
                    errorBanner(message)
                }

                if !session.notesNotice.isEmpty { noticeBanner(session.notesNotice, icon: "record.circle") }
                ForEach(manager.notices) { noticeBanner($0.text) }

                stageContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.vertical, Theme.Space.md)

                controlDock
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: Theme.Space.md) {
            Circle()
                .fill(headerDotColor)
                .frame(width: 8, height: 8)

            VStack(alignment: .leading, spacing: Theme.Space.xxs) {
                Text(session.channelName)
                    .appFont(.headline, weight: .semibold)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)

                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(headerSubtitle(now: ctx.date))
                        .appFont(.caption)
                        .monospacedDigit()
                        .foregroundStyle(Theme.secondaryInk)
                }
            }

            Spacer(minLength: Theme.Space.md)

            Button {
                manager.setMinimized(true)
            } label: {
                HStack(spacing: Theme.Space.xs) {
                    Image(systemName: "arrow.down.right.and.arrow.up.left")
                        .iconFont(.sm, weight: .medium)
                    Text(String(localized: "收起小窗"))
                        .appFont(.subheadline, weight: .medium)
                }
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, Theme.Space.lg)
                .padding(.vertical, Theme.Space.sm)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
                        .strokeBorder(Theme.hairline, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, Theme.Space.xl)
        .padding(.vertical, Theme.Space.lg)
        .background(Theme.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Theme.hairline).frame(height: 1)
        }
    }

    private var headerDotColor: Color {
        switch manager.connectionState {
        case .connected: Theme.ok
        case .connecting, .reconnecting: Theme.warn
        case .error: Theme.danger
        case .idle: Theme.tertiaryInk
        }
    }

    private func headerSubtitle(now: Date) -> String {
        switch manager.connectionState {
        case .connecting:
            return String(localized: "正在连接…")
        case .reconnecting:
            return String(localized: "正在重连…")
        case .error:
            return String(localized: "连接异常")
        case .connected, .idle:
            if session.status == "ringing" && manager.participants.count <= 1 {
                return String(localized: "正在呼叫对方…")
            }
            let elapsed = formatHuddleElapsed(from: session.startedAt, to: now)
            return String(localized: "\(manager.participantCount) 人 · \(elapsed)")
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: Theme.Space.md) {
            Image(systemName: "exclamationmark.triangle.fill")
                .iconFont(.md, weight: .semibold)
                .foregroundStyle(Theme.danger)
            Text(message)
                .appFont(.subheadline)
                .foregroundStyle(Theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .lineLimit(2)
            Button(String(localized: "重试")) {
                manager.retryConnect()
            }
            .appFont(.subheadline, weight: .semibold)
            .foregroundStyle(Theme.action)
            .buttonStyle(.plain)
        }
        .padding(.horizontal, Theme.Space.xl)
        .padding(.vertical, Theme.Space.md)
        .background(Theme.card)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Theme.hairline).frame(height: 1)
        }
    }

    private func noticeBanner(_ message: String, icon: String? = nil) -> some View {
        HStack(spacing: Theme.Space.sm) {
            if let icon { Image(systemName: icon).foregroundStyle(Theme.danger) }
            Text(message)
        }
            .appFont(.caption, weight: .medium)
            .foregroundStyle(Theme.ink)
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, Theme.Space.sm)
            .background(Theme.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.hairline, lineWidth: 1))
            .padding(.top, Theme.Space.md)
    }

    @ViewBuilder
    private var stageContent: some View {
        if let screen = manager.screenShare {
            VStack(spacing: Theme.Space.lg) {
                NativeHuddleScreenStage(screen: screen, fullscreen: $screenFullscreen)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                if !manager.participants.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Theme.Space.md) {
                            ForEach(manager.participants) { slot in
                                NativeHuddleParticipantTile(slot: slot, compact: true)
                                    .frame(width: 156, height: 108)
                            }
                        }
                    }
                    .frame(height: 112)
                }
            }
        } else if manager.participants.isEmpty, case .error = manager.connectionState {
            // 上面已经写了原因和「重试」，不再转圈
            Image(systemName: "phone.down.circle")
                .iconFont(.xl)
                .foregroundStyle(Theme.tertiaryInk)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityHidden(true)
        } else if manager.participants.isEmpty {
            VStack(spacing: Theme.Space.lg) {
                ProgressView()
                    .controlSize(.large)
                Text(manager.askingMicrophone ? String(localized: "请先允许使用麦克风") : String(localized: "正在连接…"))
                    .appFont(.subheadline)
                    .foregroundStyle(Theme.secondaryInk)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            GeometryReader { geo in
                let count = manager.participants.count
                let cols = gridColumns(count: count, width: geo.size.width)
                let rows = max(1, Int(ceil(Double(count) / Double(cols))))
                let spacing = Theme.Space.lg
                let totalH = max(160, geo.size.height - spacing * CGFloat(rows - 1))
                let tileH = max(140, min(totalH / CGFloat(rows), 440))

                ScrollView(showsIndicators: false) {
                    LazyVGrid(
                        columns: Array(repeating: GridItem(.flexible(), spacing: spacing), count: cols),
                        spacing: spacing
                    ) {
                        ForEach(manager.participants) { slot in
                            NativeHuddleParticipantTile(slot: slot, compact: false)
                                .frame(height: count == 1 ? min(geo.size.height, 560) : tileH)
                        }
                    }
                    .frame(minHeight: geo.size.height, alignment: .center)
                }
            }
        }
    }

    private func gridColumns(count: Int, width: CGFloat) -> Int {
        if count <= 1 { return 1 }
        if count == 2 { return width >= 620 ? 2 : 1 }
        if count <= 4 { return 2 }
        return (sizeClass == .regular && width >= 900) ? 3 : 2
    }

    /// 放得下就居中排一行；放不下（手机）换行，不能横向滚动：挂断按钮会被藏在右边看不见
    private var controlDock: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.md) { controls }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 76), spacing: Theme.Space.sm)], spacing: Theme.Space.md) { controls }
        }
        .padding(.horizontal, Theme.Space.xl)
        .padding(.vertical, Theme.Space.lg)
        .frame(maxWidth: .infinity)
        .background(Theme.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(Theme.hairline).frame(height: 1)
        }
    }

    @ViewBuilder private var controls: some View {
        HuddleControlButton(
            icon: manager.micEnabled ? "mic.fill" : "mic.slash.fill",
            label: manager.micEnabled ? String(localized: "静音") : String(localized: "取消静音"),
            active: manager.micEnabled,
            danger: false,
            disabled: manager.micBusy || manager.connectionState != .connected
        ) {
            manager.toggleMicrophone()
        }

        HuddleControlButton(
            icon: manager.cameraEnabled ? "video.fill" : "video.slash.fill",
            label: manager.cameraEnabled ? String(localized: "关闭摄像头") : String(localized: "开启摄像头"),
            active: manager.cameraEnabled,
            danger: false,
            disabled: manager.cameraBusy || manager.connectionState != .connected
        ) {
            manager.toggleCamera()
        }

        #if !targetEnvironment(macCatalyst)
        if manager.cameraEnabled && manager.canSwitchCamera {
            HuddleControlButton(
                icon: "camera.rotate.fill",
                label: String(localized: "切换镜头"),
                active: false,
                danger: false
            ) {
                manager.switchCameraPosition()
            }
        }

        if manager.audioRoutes.count > 1 {
            HuddleControlButton(
                icon: manager.audioRoute == .speaker ? "speaker.wave.2.fill" : "speaker.fill",
                label: String(localized: "免提"),
                active: manager.audioRoute == .speaker,
                danger: false
            ) {
                manager.toggleSpeaker()
            }
            .accessibilityAddTraits(manager.audioRoute == .speaker ? .isSelected : [])
        }

        // 连着蓝牙耳机的手机有三种输出：免提开关之外，再给一个能选听筒的菜单
        if manager.audioRoutes.count > 2 {
            Menu {
                ForEach(manager.audioRoutes, id: \.self) { route in
                    Button {
                        manager.selectAudioRoute(route)
                    } label: {
                        Label(route.label, systemImage: route == manager.audioRoute ? "checkmark" : route.icon)
                    }
                }
            } label: {
                HuddleControlLabel(icon: manager.audioRoute.icon, label: manager.audioRoute.label, active: false, danger: false)
            }
            .accessibilityHint(String(localized: "切换音频输出"))
        }
        #endif

        if NativeHuddleManager.platformSupportsScreenShare && session.canScreenShare {
            HuddleControlButton(
                icon: manager.screenShareEnabled ? "rectangle.inset.filled.on.rectangle" : "rectangle.on.rectangle",
                label: manager.screenShareEnabled ? String(localized: "停止共享") : String(localized: "共享桌面/窗口"),
                active: manager.screenShareEnabled,
                danger: false,
                disabled: manager.screenShareBusy || manager.connectionState != .connected
            ) {
                manager.toggleScreenShare()
            }
        }

        HuddleControlButton(
            icon: manager.notesRecording ? "record.circle" : "doc.text",
            label: manager.notesLabel,
            active: manager.notesRecording,
            danger: false,
            disabled: !manager.canToggleNotes
        ) {
            manager.toggleNotes()
        }

        if session.canEndAll {
            HuddleControlButton(
                icon: "phone.down.circle.fill",
                label: String(localized: "结束全员通话"),
                active: false,
                danger: false
            ) {
                onRequestEndAll()
            }
        }

        HuddleControlButton(
            icon: "phone.down.fill",
            label: String(localized: "挂断"),
            active: false,
            danger: true
        ) {
            manager.disconnect(notifyWeb: true, userInitiated: true)
        }
    }

}

private extension CallManager.AudioRoute {
    var icon: String {
        switch self {
        case .speaker: "speaker.wave.2.fill"
        case .earpiece: "iphone"
        case .bluetooth: "wave.3.right"
        }
    }

    var label: String {
        switch self {
        case .speaker: String(localized: "扬声器")
        case .earpiece: String(localized: "听筒")
        case .bluetooth: String(localized: "蓝牙")
        }
    }
}

// MARK: - 屏幕共享主舞台（移动端支持双指缩放观看）

private struct NativeHuddleScreenStage: View {
    let screen: NativeHuddleScreenSlot
    @Binding var fullscreen: Bool

    /// 全屏时铺满，不留圆角和边线
    private var radius: CGFloat { fullscreen ? 0 : Theme.Radius.xl }

    var body: some View {
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(Color.black)

            #if canImport(LiveKit)
            SwiftUIVideoView(
                screen.videoTrack,
                layoutMode: .fit,
                mirrorMode: .off,
                pinchToZoomOptions: [.zoomIn, .zoomOut]
            )
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            #endif

            HStack(spacing: Theme.Space.xs) {
                Image(systemName: "rectangle.on.rectangle")
                    .iconFont(.xs, weight: .semibold)
                Text(
                    screen.isLocal
                        ? String(localized: "你正在共享屏幕")
                        : String(localized: "\(screen.name) 正在共享屏幕")
                )
                .appFont(.caption, weight: .medium)
                .lineLimit(1)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, Theme.Space.chipHorizontal)
            .padding(.vertical, Theme.Space.chipVertical)
            .background(Color.black.opacity(0.62), in: Capsule())
            .padding(Theme.Space.md)
        }
        .overlay(alignment: .topTrailing) {
            Button {
                fullscreen.toggle()
            } label: {
                Image(systemName: fullscreen ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                    .iconFont(.md, weight: .medium)
                    .foregroundStyle(.white)
                    .frame(width: 40, height: 40)
                    .background(Color.black.opacity(0.62), in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .padding(Theme.Space.md)
            .accessibilityLabel(fullscreen ? String(localized: "退出全屏") : String(localized: "全屏"))
        }
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(Theme.hairline, lineWidth: fullscreen ? 0 : 1)
        )
    }
}

// MARK: - 参会者视频/头像卡片

private struct NativeHuddleParticipantTile: View {
    let slot: NativeHuddleParticipantSlot
    let compact: Bool

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
                .fill(Theme.card)

            #if canImport(LiveKit)
            if let videoTrack = slot.videoTrack {
                SwiftUIVideoView(
                    videoTrack,
                    layoutMode: .fill,
                    mirrorMode: slot.isLocal ? .auto : .off
                )
                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
            } else {
                avatarPlaceholder
            }
            #else
            avatarPlaceholder
            #endif

            HStack(spacing: Theme.Space.xs) {
                if slot.micMuted {
                    Image(systemName: "mic.slash.fill")
                        .iconFont(.xs, weight: .semibold)
                        .foregroundStyle(Theme.danger)
                }
                Text(slot.isLocal ? String(localized: "\(slot.name)（我）") : slot.name)
                    .appFont(.caption, weight: .medium)
                    .foregroundStyle(.white)
                    .lineLimit(1)
            }
            .padding(.horizontal, Theme.Space.md)
            .padding(.vertical, Theme.Space.xs)
            .background(Color.black.opacity(0.56), in: Capsule())
            .padding(Theme.Space.md)
        }
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
                .strokeBorder(slot.isSpeaking ? Theme.ok : Theme.hairline, lineWidth: slot.isSpeaking ? 2 : 1)
        )
    }

    /// 大小、圆角、颜色和网页的 .huddle-tile-avatar、.av-0…5 一样
    private var avatarPlaceholder: some View {
        let size: CGFloat = compact ? 36 : 56
        let tone = HuddleAvatar.tone(for: slot.identity)
        return Text(HuddleAvatar.initial(for: slot.name))
            .appFont(compact ? .subheadline : .title2, weight: .semibold)
            .foregroundStyle(tone)
            .frame(width: size, height: size)
            .background(tone.opacity(0.15), in: RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// 没有画面时的头像：名字的第一个字，颜色按人固定
private enum HuddleAvatar {
    static func initial(for name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return "?" }
        return String(first).uppercased()
    }

    private static let avatarTones: [Color] = [
        Theme.action, Theme.leaf, Theme.clay, Theme.lake,
        Theme.dynamic(light: 0x8250DF, dark: 0xC59CFF), Theme.warn,
    ]

    /// 和网页 avatarTone 同一个算法：只看是谁，不看 # 后面每次通话都不同的设备编号
    static func tone(for identity: String) -> Color {
        let actor = identity.split(separator: "#").first ?? ""
        var hash: Int32 = 0
        for unit in actor.utf16 { hash = (hash &<< 5) &- hash &+ Int32(unit) }
        return avatarTones[Int(hash.magnitude % 6)]
    }
}

// MARK: - 控制按钮

private struct HuddleControlButton: View {
    let icon: String
    let label: String
    let active: Bool
    let danger: Bool
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HuddleControlLabel(icon: icon, label: label, active: active, danger: danger)
                .opacity(disabled ? 0.5 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

private struct HuddleControlLabel: View {
    let icon: String
    let label: String
    let active: Bool
    let danger: Bool

    var body: some View {
        VStack(spacing: Theme.Space.xs) {
            Image(systemName: icon)
                .iconFont(.lg, weight: .medium)
                .foregroundStyle(foreground)
                .frame(width: 44, height: 44)
                .background(background, in: Circle())
                .overlay(
                    Circle().strokeBorder(Theme.hairline, lineWidth: danger || active ? 0 : 1)
                )

            Text(label)
                .appFont(.caption2, weight: .medium)
                .foregroundStyle(Theme.secondaryInk)
                .lineLimit(1)
        }
        .frame(minWidth: 64)
        .contentShape(Rectangle())
    }

    private var foreground: Color {
        if danger { return .white }
        if active { return Theme.action }
        return Theme.ink
    }

    private var background: Color {
        if danger { return Theme.danger }
        if active { return Theme.actionBackground }
        return Theme.card
    }
}

// MARK: - 时间格式化

private func formatHuddleElapsed(from start: Date, to now: Date) -> String {
    let total = max(0, Int(now.timeIntervalSince(start)))
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let seconds = total % 60
    if hours > 0 {
        return String(format: "%d:%02d:%02d", hours, minutes, seconds)
    }
    return String(format: "%02d:%02d", minutes, seconds)
}

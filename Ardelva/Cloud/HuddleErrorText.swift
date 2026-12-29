import Foundation

#if canImport(LiveKit)
import LiveKit
#endif

/// LiveKit 的报错是英文和内部编号，换成用户看得懂、知道怎么办的话（原文写在日志里）
enum HuddleErrorText {
    static func microphone(_ error: Error) -> String {
        #if canImport(LiveKit)
        switch (error as? LiveKitError)?.type {
        case .deviceAccessDenied: return String(localized: "没有麦克风权限：请在「设置 > Ardelva」里允许使用麦克风")
        case .deviceNotFound: return String(localized: "没有找到麦克风")
        default: break
        }
        #endif
        return String(localized: "麦克风打不开，对方听不到你。可以点「取消静音」再试")
    }

    static func camera(_ error: Error) -> String {
        #if canImport(LiveKit)
        switch (error as? LiveKitError)?.type {
        case .deviceAccessDenied: return String(localized: "没有摄像头权限：请在「设置 > Ardelva」里允许使用摄像头")
        case .deviceNotFound: return String(localized: "没有找到摄像头")
        default: break
        }
        #endif
        return String(localized: "摄像头打不开，请重试")
    }

    static func connection(_ error: Error?) -> String {
        #if canImport(LiveKit)
        switch (error as? LiveKitError)?.type {
        case .participantRemoved: return String(localized: "你已被移出该通话")
        case .roomDeleted: return String(localized: "通话已结束")
        case .duplicateIdentity: return String(localized: "已在别的设备上加入这个通话")
        default: break
        }
        #endif
        return String(localized: "连不上通话服务，请检查网络后重试")
    }
}

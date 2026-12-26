import Foundation

/// Where the player opens (spec FR-S2). Ports of `shouldResume`,
/// `newerResume` and `resumeLabel` (client/src/lib/playback.ts).
public enum ResumeRule {
    /// Below this a resume is not worth doing.
    public static let minSeconds = 10.0
    /// At or above this share of the duration the episode is over.
    public static let maxFraction = 0.95

    /// `shouldResume`: a stored position worth seeking to — past 10 s and
    /// short of 95 % of a known duration. An unknown duration is a reason
    /// *not* to seek.
    public static func shouldResume(_ position: Double?, duration: Double) -> Bool {
        guard let position, position.isFinite, position > minSeconds else { return false }
        guard duration.isFinite, duration > 0 else { return false }
        return position < duration * maxFraction
    }

    /// A position this device wrote for an episode (FR-S2's "device's").
    public struct DevicePosition: Sendable, Equatable {
        public var position: Double
        public var duration: Double
        public var writtenAt: Date

        public init(position: Double, duration: Double, writtenAt: Date) {
            self.position = position
            self.duration = duration
            self.writtenAt = writtenAt
        }
    }

    public enum Winner: Sendable, Equatable {
        case device, server
    }

    /// `newerResume`, for a server that sends `resume_at` (every server the
    /// app talks to): no device position → the server's; something for this
    /// episode still waiting to be sent (`queued`) → the device's; the server
    /// has no row (`serverAt` nil) → the device's; otherwise the one written
    /// later. The web's fallback for a server older than `resume_at` is not
    /// ported: the app never meets one.
    public static func newer(serverAt: Date?, device: DevicePosition?, queued: Bool) -> Winner {
        guard let device else { return .server }
        if queued { return .device }
        guard let serverAt else { return .device }
        return device.writtenAt > serverAt ? .device : .server
    }

    /// The position the player tries to resume from: the server's, or the
    /// device's when it is the newer one.
    public static func start(info: PlayInfo, device: DevicePosition?, queued: Bool) -> Double? {
        switch newer(serverAt: info.resume_at, device: device, queued: queued) {
        case .device: device?.position
        case .server: info.resume_position
        }
    }

    /// `resumeLabel`: "Resumed from 12:33".
    public static func label(_ seconds: Double) -> String {
        "Resumed from \(ClockText.format(seconds))"
    }
}

/// Where this device keeps its own positions. Nothing keeps them yet (the
/// outbox and the device's records are T10), so the app uses
/// `NoDevicePositions` and the server's position is the one used.
public protocol DevicePositions: Sendable {
    func position(for episodeID: Int) -> ResumeRule.DevicePosition?
    /// Something for this episode is still waiting to be sent.
    func isQueued(_ episodeID: Int) -> Bool
}

public struct NoDevicePositions: DevicePositions {
    public init() {}
    public func position(for episodeID: Int) -> ResumeRule.DevicePosition? { nil }
    public func isQueued(_ episodeID: Int) -> Bool { false }
}

/// `formatClock` (client/src/lib/playback.ts).
public enum ClockText {
    /// `753` → `12:33`; `3753` → `1:02:33`. Anything unusable reads `0:00`.
    public static func format(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0 else { return "0:00" }
        let whole = Int(seconds.rounded(.down))
        let hours = whole / 3600
        let minutes = (whole % 3600) / 60
        let secs = whole % 60
        func pad(_ value: Int) -> String { value < 10 ? "0\(value)" : "\(value)" }
        return hours > 0 ? "\(hours):\(pad(minutes)):\(pad(secs))" : "\(minutes):\(pad(secs))"
    }
}

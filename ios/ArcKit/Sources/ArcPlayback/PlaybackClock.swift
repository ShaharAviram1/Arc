import Foundation

/// Time for the player's rules: a monotonic "now" and one-shot timers. The
/// app uses `SystemPlaybackClock`; tests drive a manual one, so no test
/// sleeps.
@MainActor
public protocol PlaybackClock: AnyObject {
    /// Seconds on a monotonic clock.
    var now: Double { get }
    /// Runs `action` once, `seconds` from now, unless cancelled first.
    func schedule(after seconds: Double, _ action: @escaping @MainActor () -> Void) -> any ScheduledAction
}

@MainActor
public protocol ScheduledAction: AnyObject {
    func cancel()
}

/// The real clock: `ContinuousClock` and a main-actor task per timer.
@MainActor
public final class SystemPlaybackClock: PlaybackClock {
    private let origin = ContinuousClock.now

    public init() {}

    public var now: Double {
        let elapsed = ContinuousClock.now - origin
        return Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
    }

    public func schedule(after seconds: Double, _ action: @escaping @MainActor () -> Void) -> any ScheduledAction {
        let timer = TaskTimer()
        timer.task = Task { @MainActor in
            try? await Task.sleep(for: .seconds(max(0, seconds)))
            guard !Task.isCancelled else { return }
            action()
        }
        return timer
    }
}

@MainActor
final class TaskTimer: ScheduledAction {
    var task: Task<Void, Never>?

    func cancel() {
        task?.cancel()
        task = nil
    }
}

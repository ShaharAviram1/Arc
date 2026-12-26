/// When to tell the server where the viewer is (spec FR-S3, FR-N3 item 3).
/// A straight port of client/src/player/ProgressReporter.ts with the same
/// constants; the player feeds it the engine's events and hands it a
/// `report` closure for every write.
///
/// **What differs from the web, and why.** The web's last report goes out as
/// a `sendBeacon` because a closing tab cannot wait for `fetch`; its fate is
/// unknown, so past the mark it is also queued as a position only. The app's
/// last report (on close or on leaving the app) is an ordinary request
/// through the same `report` closure, whose failure the player sees and
/// hands to the outbox. An app leaving the screen is suspended within
/// seconds, so the player holds background time (`BackgroundTime`) around
/// the flush and the delivery of that report. So `flush` and `close` call
/// `report` like any other write, and only when the server has not already
/// been told that position.
///
/// **MAL non-negotiable.** Every report is a consequence of the user
/// watching: the player calls `play`/`pause`/`seek`/`end` only from the
/// engine's own events after playback has started, `flush` when the app
/// leaves the screen and `close` when the player closes. Nothing else
/// reaches `report`.
@MainActor
public final class ProgressReporter {
    /// While playing (FR-S3).
    public static let reportInterval = 10.0
    /// Scrubbing settles; only the position it settles on matters.
    public static let seekDebounce = 0.5
    /// Floor between two ordinary reports. Pause, seek and the last report
    /// are deliberate moments, so they ignore it.
    public static let minReportGap = 2.0

    public typealias Report = @MainActor (_ position: Double, _ duration: Double) -> Void

    private struct Sample {
        var position: Double
        var duration: Double
    }

    private let clock: any PlaybackClock
    private let report: Report

    /// The most recent position/duration the player told us about.
    private var sample: Sample?
    private var lastReportedAt = -Double.infinity
    private var lastReportedPosition: Double?

    private var interval: (any ScheduledAction)?
    private var seekTimer: (any ScheduledAction)?
    /// Set once the media ends or the player closes: go quiet.
    private var stopped = false

    public init(clock: any PlaybackClock, report: @escaping Report) {
        self.clock = clock
        self.report = report
    }

    /// The last position the player told us about, or nil before the first.
    public var lastPosition: Double? { sample?.position }

    /// From the engine's time updates: keeps the position the timer reports.
    public func update(_ position: Double, _ duration: Double) {
        guard !stopped, Self.usable(position) else { return }
        let known = Self.usable(duration) && duration > 0 ? duration : (sample?.duration ?? 0)
        sample = Sample(position: position, duration: known)
    }

    /// Playback started: an ordinary report, and the 10 s timer.
    public func play(_ position: Double, _ duration: Double) {
        guard !stopped else { return }
        update(position, duration)
        if interval == nil { startTicking() }
        emit(force: false)
    }

    public func pause(_ position: Double, _ duration: Double) {
        guard !stopped else { return }
        update(position, duration)
        stopTicking()
        cancelSeek()
        emit(force: true)
    }

    /// A settled seek is worth saving; a scrub in progress is not.
    public func seek(_ position: Double, _ duration: Double) {
        guard !stopped else { return }
        update(position, duration)
        cancelSeek()
        seekTimer = clock.schedule(after: Self.seekDebounce) { [weak self] in
            guard let self else { return }
            self.seekTimer = nil
            self.emit(force: true)
        }
    }

    /// Playback failed: the timer and a settling seek stop and nothing is
    /// sent. The last sample stays (for `flush` and `close`), and the next
    /// `play` starts the timer again.
    public func suspend() {
        stopTicking()
        cancelSeek()
    }

    /// The final report when the media ends. Everything after it is ignored.
    public func end(_ position: Double, _ duration: Double) {
        guard !stopped else { return }
        update(position, duration)
        stopTicking()
        cancelSeek()
        emit(force: true)
        stopped = true
    }

    /// Leaving the app (the web's `pagehide`): the last position, unless the
    /// server already has it.
    public func flush() {
        // A settling seek must not report after this: the app may be
        // suspended once the flush's background time ends.
        cancelSeek()
        guard !stopped, let sample, sample.position != lastReportedPosition else { return }
        final(sample)
    }

    /// Closing the player (the web's `destroy`): a position the server has
    /// not seen still goes out; then nothing more.
    public func close() {
        stopTicking()
        cancelSeek()
        if !stopped, let sample, sample.position != lastReportedPosition {
            final(sample)
        }
        stopped = true
    }

    // MARK: Private

    private func startTicking() {
        interval = clock.schedule(after: Self.reportInterval) { [weak self] in
            guard let self, self.interval != nil else { return }
            self.startTicking()
            self.emit(force: false)
        }
    }

    private func stopTicking() {
        interval?.cancel()
        interval = nil
    }

    private func cancelSeek() {
        seekTimer?.cancel()
        seekTimer = nil
    }

    @discardableResult
    private func emit(force: Bool) -> Bool {
        guard let sample, Self.sendable(sample) else { return false }
        let now = clock.now
        if !force, now - lastReportedAt < Self.minReportGap { return false }
        mark(now, sample.position)
        report(sample.position, sample.duration)
        return true
    }

    private func final(_ sample: Sample) {
        guard Self.sendable(sample) else { return }
        mark(clock.now, sample.position)
        report(sample.position, sample.duration)
    }

    private func mark(_ at: Double, _ position: Double) {
        lastReportedAt = at
        lastReportedPosition = position
    }

    private static func usable(_ value: Double) -> Bool {
        value.isFinite && value >= 0
    }

    /// `POST /api/progress` requires `duration_s > 0` (422 otherwise), so a
    /// sample taken before the duration is known is held back, not thrown.
    private static func sendable(_ sample: Sample) -> Bool {
        sample.duration > 0
    }
}

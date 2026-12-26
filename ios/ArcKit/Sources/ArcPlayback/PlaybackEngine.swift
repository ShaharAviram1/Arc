import Foundation

/// What the engine tells the player. Mirrors the media element events the
/// web player listens to.
public enum EngineEvent: Sendable, Equatable {
    /// The item can play; its duration (NaN while unknown or live).
    case ready(duration: Double)
    /// The playhead moved (periodic).
    case time(Double)
    /// Playback started or resumed.
    case playing
    /// Playback stopped (a pause, or the end).
    case paused
    /// A seek finished at this position (sent only for a seek that
    /// finished; its caller is also told, finished or not).
    case seeked(Double)
    /// The media played to its end.
    case ended
    /// The item failed.
    case failed
}

/// The video engine behind the player: AVPlayer in the app
/// (`AVPlayerEngine`), a fake in tests.
@MainActor
public protocol PlaybackEngine: AnyObject {
    /// Set by the player before `load`.
    var onEvent: (@MainActor (EngineEvent) -> Void)? { get set }
    /// Opens `stream` (paused).
    func load(_ stream: PlayerStream)
    func play()
    func pause()
    /// Starts a seek. It completes later: `done` is called once with
    /// whether it finished (false when it failed or a later seek
    /// interrupted it), after `.seeked` for a finished one.
    func seek(to seconds: Double, then done: (@MainActor @Sendable (_ finished: Bool) -> Void)?)
    /// Stops and lets go of the item; no event follows.
    func unload()
    var currentTime: Double { get }
    /// NaN while unknown (and for a live playlist).
    var duration: Double { get }
    /// The ends of the seekable ranges, in order (the live front is the last).
    var seekableEnds: [Double] { get }
}

extension PlaybackEngine {
    /// A seek whose outcome the caller does not need (`.seeked` still comes).
    public func seek(to seconds: Double) { seek(to: seconds, then: nil) }
}

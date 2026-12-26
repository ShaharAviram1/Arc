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
    /// A seek finished at this position.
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
    func seek(to seconds: Double)
    /// Stops and lets go of the item; no event follows.
    func unload()
    var currentTime: Double { get }
    /// NaN while unknown (and for a live playlist).
    var duration: Double { get }
    /// The ends of the seekable ranges, in order (the live front is the last).
    var seekableEnds: [Double] { get }
}

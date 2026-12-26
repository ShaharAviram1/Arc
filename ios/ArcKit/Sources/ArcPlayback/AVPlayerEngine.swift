import AVFoundation
import Foundation

/// `PlaybackEngine` over AVPlayer (architecture §3 "iOS client (M23)",
/// Player). The app's `PlayerSurface` shows `player` in an `AVPlayerLayer`.
///
/// **Authentication.** The session cookie reaches every HLS request (master
/// and media playlists, init segment, segments, subtitle playlist and VTT)
/// only through `AVURLAssetHTTPCookiesKey` on the asset (spike S1);
/// `HTTPCookieStorage.shared` is never touched.
///
/// Not unit tested (it needs a real stream); the player's rules are tested
/// with a fake engine.
@MainActor
public final class AVPlayerEngine: PlaybackEngine {
    public let player = AVPlayer()
    public var onEvent: (@MainActor (EngineEvent) -> Void)?

    private var item: AVPlayerItem?
    private var observations: [NSKeyValueObservation] = []
    private var tokens: [any NSObjectProtocol] = []
    private var timeObserver: Any?
    private var announcedReady = false
    private var wasPlaying = false
    /// Bumped by every load and unload, so a late callback from an earlier
    /// item is dropped.
    private var generation = 0

    public init() {
        // T15 (AirPlay) decides external playback; until then the item plays
        // on this device only.
        player.allowsExternalPlayback = false
    }

    public func load(_ stream: PlayerStream) {
        unload()
        let mine = generation
        let asset = AVURLAsset(url: stream.url, options: [AVURLAssetHTTPCookiesKey: stream.cookies])
        let item = AVPlayerItem(asset: asset)
        self.item = item
        observe(item, generation: mine)
        player.replaceCurrentItem(with: item)
        Task { [weak self] in await self?.selectDefaultSubtitles(asset: asset, item: item, generation: mine) }
    }

    public func play() { player.play() }

    public func pause() { player.pause() }

    public func seek(to seconds: Double, then done: (@MainActor @Sendable (_ finished: Bool) -> Void)?) {
        let mine = generation
        let target = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
            Task { @MainActor [weak self] in
                // A seek of an item since let go of tells nobody anything.
                guard let self, self.generation == mine else { return }
                if finished { self.onEvent?(.seeked(self.currentTime)) }
                done?(finished)
            }
        }
    }

    public func unload() {
        generation += 1
        observations.forEach { $0.invalidate() }
        observations = []
        tokens.forEach { NotificationCenter.default.removeObserver($0) }
        tokens = []
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        timeObserver = nil
        player.pause()
        player.replaceCurrentItem(with: nil)
        item = nil
        announcedReady = false
        wasPlaying = false
    }

    public var currentTime: Double {
        let seconds = player.currentTime().seconds
        return seconds.isFinite ? seconds : 0
    }

    public var duration: Double {
        guard let item else { return .nan }
        let seconds = item.duration.seconds
        return seconds.isFinite ? seconds : .nan
    }

    public var seekableEnds: [Double] {
        (item?.seekableTimeRanges ?? []).map { $0.timeRangeValue.end.seconds }
    }

    // MARK: Observation

    private func observe(_ item: AVPlayerItem, generation mine: Int) {
        observations.append(item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            let status = item.status
            Task { @MainActor [weak self] in self?.statusChanged(status, generation: mine) }
        })
        observations.append(player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
            let status = player.timeControlStatus
            Task { @MainActor [weak self] in self?.timeControlChanged(status, generation: mine) }
        })
        let center = NotificationCenter.default
        tokens.append(center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.generation == mine else { return }
                self.onEvent?(.ended)
            }
        })
        tokens.append(center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.generation == mine else { return }
                self.onEvent?(.failed)
            }
        })
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.generation == mine, self.announcedReady else { return }
                let seconds = time.seconds
                if seconds.isFinite { self.onEvent?(.time(seconds)) }
            }
        }
    }

    private func statusChanged(_ status: AVPlayerItem.Status, generation mine: Int) {
        guard generation == mine else { return }
        switch status {
        case .readyToPlay:
            guard !announcedReady else { return }
            announcedReady = true
            onEvent?(.ready(duration: duration))
        case .failed:
            onEvent?(.failed)
        default:
            break
        }
    }

    private func timeControlChanged(_ status: AVPlayer.TimeControlStatus, generation mine: Int) {
        guard generation == mine, announcedReady else { return }
        switch status {
        case .playing where !wasPlaying:
            wasPlaying = true
            onEvent?(.playing)
        case .paused where wasPlaying:
            wasPlaying = false
            onEvent?(.paused)
        default:
            // Waiting to play (buffering, a seek): neither a play nor a pause.
            break
        }
    }

    /// Plain system subtitles for now (T6b draws them above the controls):
    /// the rendition's default text track, which the master playlist offers.
    private func selectDefaultSubtitles(asset: AVURLAsset, item: AVPlayerItem, generation mine: Int) async {
        guard let group = try? await asset.loadMediaSelectionGroup(for: .legible),
              let option = group.defaultOption ?? group.options.first,
              generation == mine
        else { return }
        item.select(option, in: group)
    }
}

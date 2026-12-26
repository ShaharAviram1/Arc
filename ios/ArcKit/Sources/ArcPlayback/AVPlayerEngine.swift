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
/// **Subtitles** (FR-S11, FR-N3 item 1). AVPlayer draws no text: an
/// `AVPlayerItemLegibleOutput` with `suppressesPlayerRendering` is attached
/// to every item, and the cues it delivers are handed to the player as
/// `.cues` (plain `SubtitleCue` values), which the app draws above its own
/// controls. On, the legible group's default option is selected; off, none
/// is, so the subtitle segments stop loading too.
///
/// Not unit tested (it needs a real stream); the player's rules are tested
/// with a fake engine, and the cue conversion (`SubtitleCue(attributed:)`)
/// on its own.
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
    private var legible: AVPlayerItemLegibleOutput?
    /// The current item's cue delegate: one per item, carrying that item's
    /// generation for good, so a batch an earlier item queued on the main
    /// queue before it was let go is dropped (M1).
    private var cueReceiver: CueReceiver?
    private var subtitlesWanted = true
    private var asset: AVURLAsset?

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
        self.asset = asset
        let output = AVPlayerItemLegibleOutput(mediaSubtypesForNativeRepresentation: [])
        output.suppressesPlayerRendering = true
        let receiver = CueReceiver(generation: mine) { [weak self] generation, cues in
            guard let self, self.generation == generation, self.subtitlesWanted else { return }
            self.onEvent?(.cues(cues))
        }
        cueReceiver = receiver
        output.setDelegate(receiver, queue: .main)
        item.add(output)
        legible = output
        observe(item, generation: mine)
        player.replaceCurrentItem(with: item)
        Task { [weak self] in await self?.applySubtitles(asset: asset, item: item, generation: mine) }
    }

    public func setSubtitles(_ on: Bool) {
        subtitlesWanted = on
        if !on { onEvent?(.cues([])) }
        guard let asset, let item else { return }
        let mine = generation
        Task { [weak self] in await self?.applySubtitles(asset: asset, item: item, generation: mine) }
    }

    public func setRate(_ rate: Double) {
        // `play()` starts at the default rate; a playing item changes now.
        player.defaultRate = Float(rate)
        if player.rate != 0 { player.rate = Float(rate) }
    }

    public var bufferedEnd: Double {
        guard let item else { return 0 }
        let now = player.currentTime().seconds
        // The loaded range the playhead is in.
        for value in item.loadedTimeRanges {
            let range = value.timeRangeValue
            let start = range.start.seconds, end = range.end.seconds
            if start.isFinite, end.isFinite, now >= start - 0.5, now <= end + 0.5 { return end }
        }
        return 0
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
        if let legible, let item {
            legible.setDelegate(nil, queue: nil)
            item.remove(legible)
        }
        legible = nil
        cueReceiver = nil
        asset = nil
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
        observations.append(item.observe(\.presentationSize, options: [.initial, .new]) { [weak self] item, _ in
            let size = item.presentationSize
            Task { @MainActor [weak self] in
                guard let self, self.generation == mine, size.width > 0, size.height > 0 else { return }
                self.onEvent?(.presentationSize(width: Double(size.width), height: Double(size.height)))
            }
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

    /// The text track on or off: on, the rendition's default text track
    /// (which the master playlist offers), its cues coming through the
    /// suppressed legible output; off, no text track at all.
    private func applySubtitles(asset: AVURLAsset, item: AVPlayerItem, generation mine: Int) async {
        guard let group = try? await asset.loadMediaSelectionGroup(for: .legible), generation == mine else { return }
        if subtitlesWanted, let option = group.defaultOption ?? group.options.first {
            item.select(option, in: group)
        } else {
            item.select(nil, in: group)
        }
    }
}

/// One item's legible-output delegate: turns each batch of attributed
/// strings into `SubtitleCue`s on the main queue (the queue it was given)
/// and hands them on with **its own item's** generation, fixed at creation,
/// so a batch still queued when the next item loads cannot pass as the new
/// item's.
private final class CueReceiver: NSObject, AVPlayerItemLegibleOutputPushDelegate, @unchecked Sendable {
    let generation: Int
    // Called only on the main queue (the delegate queue).
    let deliver: @MainActor (Int, [SubtitleCue]) -> Void

    init(generation: Int, deliver: @escaping @MainActor (Int, [SubtitleCue]) -> Void) {
        self.generation = generation
        self.deliver = deliver
    }

    nonisolated func legibleOutput(
        _ output: AVPlayerItemLegibleOutput,
        didOutputAttributedStrings strings: [NSAttributedString],
        nativeSampleBuffers nativeSamples: [Any],
        forItemTime itemTime: CMTime
    ) {
        let cues = strings.map(SubtitleCue.init(attributed:))
        MainActor.assumeIsolated {
            self.deliver(self.generation, cues)
        }
    }
}

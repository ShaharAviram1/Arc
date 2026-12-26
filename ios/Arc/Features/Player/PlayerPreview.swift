#if DEBUG
import ArcAPI
import ArcPlayback
import Foundation
import SwiftUI

/// `-arcPreviewPlayer <variant>` (DEBUG, with `-arcPreviewSignedIn`): the
/// player over fixtures, for screenshots of the chrome (M23 T6b). No
/// network, no stream and no picture: a still stand-in is drawn where the
/// video would be (no copyrighted frame is bundled), the engine is a fake
/// that hands the player fixed cues, and the clock never moves, so nothing
/// hides, counts or advances by itself.
enum PreviewPlayerVariant: String, CaseIterable {
    /// The controls showing, a bottom cue lifted above the bar.
    case cues
    /// The controls hidden, the same cue at its resting height.
    case cuesHidden = "cues-hidden"
    /// A sign at the top and a line at the bottom, the controls showing.
    case sign
    /// Two cues at once at the bottom, the controls showing.
    case stacked
    /// The media ended: the end card counting down to a ready episode.
    case countdown
    /// Early in the episode: Skip 1:25 on offer.
    case skip
    /// The speed menu open.
    case speed
    /// A burned-in picture fitted above the bar.
    case burned
    /// The countdown over a burned-in picture: the card clear of its line.
    case countdownBurned = "countdown-burned"

    /// Where the fake playhead sits.
    var startsAt: Double {
        switch self {
        case .skip: 42
        case .countdown, .countdownBurned: 1420
        default: 754
        }
    }

    var hasTextTrack: Bool { self != .burned && self != .countdownBurned }

    var ends: Bool { self == .countdown || self == .countdownBurned }

    var cues: [SubtitleCue] {
        switch self {
        case .cues, .cuesHidden, .speed, .countdown:
            [SubtitleCue("Wait — you can see them too?")]
        case .skip:
            [SubtitleCue(runs: [.init("Okarun, "), .init("run!", italic: true)], linePercent: 100)]
        case .sign:
            [SubtitleCue("KAME HOUSE — NO VISITORS", linePercent: 5),
             SubtitleCue("Don't tell me this place is haunted too.", linePercent: 100)]
        case .stacked:
            [SubtitleCue("— Are you two done arguing?", linePercent: 84),
             SubtitleCue("— We haven't even started!", linePercent: 100)]
        case .burned, .countdownBurned:
            []
        }
    }

    var chromeHidden: Bool { self == .cuesHidden }
    var speedMenuOpen: Bool { self == .speed }
}

/// The fixture `/play` answer: episode 5 of Dandadan, a remux with an
/// English text track (or the burn-in transcode), episode 6 ready next.
struct PreviewPlayerSource: PlayerSource {
    let variant: PreviewPlayerVariant

    init(_ variant: PreviewPlayerVariant) {
        self.variant = variant
    }

    func play(_ episodeID: Int) async throws(APIError) -> PlayInfo {
        var text = PlaybackFixtures.playReadyFresh.replacingOccurrences(
            of: #""next":{"id":1306,"number":6,"state":"downloading","ready":false,"fetchable":false}"#,
            with: #""next":{"id":1306,"number":6,"state":"ready","ready":true,"fetchable":false}"#)
        if variant.hasTextTrack {
            text = text
                .replacingOccurrences(of: #""subtitles":null}"#, with: #""subtitles":{"lang":"en"}}"#)
                .replacingOccurrences(of: #""kind":"transcode","subtitles":false"#, with: #""kind":"remux","subtitles":true"#)
        }
        return try decode(text)
    }

    func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult {
        try decode(PlaybackFixtures.progressPlain)
    }

    func demand(_ episodeID: Int) async throws(APIError) -> DemandResult { throw .invalidRequest }

    func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult { throw .invalidRequest }

    func stream(for playlistPath: String) async -> PlayerStream? {
        URL(string: "https://arc.example\(playlistPath)").map { PlayerStream(url: $0, cookies: []) }
    }

    private func decode<T: Decodable>(_ text: String) throws(APIError) -> T {
        do {
            return try ArcJSON.decoder().decode(T.self, from: Data(text.utf8))
        } catch {
            throw .invalidRequest
        }
    }
}

/// An engine that is ready at once, lands every seek at once, and on play
/// puts the playhead where the variant says and shows its cues.
@MainActor
final class PreviewPlaybackEngine: PlaybackEngine {
    var onEvent: (@MainActor (EngineEvent) -> Void)?
    private let variant: PreviewPlayerVariant
    private var playing = false
    private var subtitles = true
    private(set) var currentTime: Double = 0
    let duration: Double = 1420
    let seekableEnds: [Double] = [1420]
    var bufferedEnd: Double { min(duration, currentTime + 240) }

    init(_ variant: PreviewPlayerVariant) {
        self.variant = variant
    }

    func load(_ stream: PlayerStream) {
        Task { @MainActor [weak self] in
            self?.onEvent?(.ready(duration: 1420))
            self?.onEvent?(.presentationSize(width: 1920, height: 1080))
        }
    }

    func play() {
        guard !playing else { return }
        playing = true
        currentTime = variant.startsAt
        onEvent?(.playing)
        onEvent?(.time(currentTime))
        if subtitles { onEvent?(.cues(variant.cues)) }
        if variant.ends {
            playing = false
            onEvent?(.paused)
            onEvent?(.ended)
        }
    }

    func pause() {
        guard playing else { return }
        playing = false
        onEvent?(.paused)
    }

    func seek(to seconds: Double, then done: (@MainActor @Sendable (Bool) -> Void)?) {
        currentTime = seconds
        onEvent?(.seeked(seconds))
        done?(true)
    }

    func unload() { playing = false }

    func setSubtitles(_ on: Bool) {
        subtitles = on
        onEvent?(.cues(on && playing ? variant.cues : []))
    }

    func setRate(_ rate: Double) {}
}

/// A clock that never moves: no timer fires.
@MainActor
final class FrozenPlaybackClock: PlaybackClock {
    let now: Double = 0

    func schedule(after seconds: Double, _ action: @escaping @MainActor () -> Void) -> any ScheduledAction {
        Never()
    }

    private final class Never: ScheduledAction {
        func cancel() {}
    }
}

/// Where the video would be: a still, 16:9, aspect-fit, with a burned-in
/// line for the burn-in variant (so the fit above the bar can be seen).
struct PreviewPicture: View {
    let burnedIn: Bool

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [Color(hex: 0x1D3B4F), Color(hex: 0x3E6E5C), Color(hex: 0xC9A15A)],
                startPoint: .topLeading, endPoint: .bottomTrailing)
            Circle()
                .fill(Color.white.opacity(0.08))
                .scaleEffect(0.6)
                .offset(x: 120, y: -40)
            Text("Fixture picture — no video in the screenshot launch")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Color.white.opacity(0.35))
                .frame(maxHeight: .infinity, alignment: .top)
                .padding(.top, 12)
            if burnedIn {
                GeometryReader { proxy in
                    Text("Subtitles burned into the picture")
                        .font(.system(size: proxy.size.height * 0.055, weight: .semibold))
                        .foregroundStyle(.white)
                        .shadow(color: .black, radius: 1.5, x: 0, y: 1)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                        .padding(.bottom, proxy.size.height * 0.05)
                }
            }
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black)
    }
}
#endif

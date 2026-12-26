import ArcAPI
import Foundation

/// The sequel offered at a finished season's end (FR-S5 item 3).
public typealias NextSeasonRef = Components.Schemas.NextSeasonRef

/// The chrome's rules, ported from the web player (client/src/pages/Player.tsx,
/// M22): when the bars take themselves away, Skip 1:25, and the speeds.
/// None of them sends anything: a skip is an ordinary seek, which the
/// progress reporter reports once it settles, like any seek.
public enum ChromeRule {
    /// How long the chrome waits, with nothing happening, before it gets out
    /// of the way (the web's `CHROME_HIDE_MS`). It runs whether the video is
    /// playing or paused (owner, 2026-09-12): a pause brings the chrome back,
    /// but does not keep it.
    public static let hideDelay = 1.5

    /// What keeps the chrome up however long nothing happens (the web's
    /// `chromeHeld`): a scrub in progress, the end card, the progress
    /// warning, an open speed menu — and, in the app, VoiceOver, whose user
    /// cannot press a control that has gone.
    public static func held(scrubbing: Bool, endCard: Bool, progressWarning: Bool, menuOpen: Bool, voiceOver: Bool) -> Bool {
        scrubbing || endCard || progressWarning || menuOpen || voiceOver
    }

    /// The centre transport shows with the chrome, except while the end
    /// card is up: the card has its own actions and must not sit on it
    /// (M23 T6b review fixes, L1).
    public static func transportShown(chromeShown: Bool, endCard: Bool) -> Bool {
        chromeShown && !endCard
    }
}

/// "Skip 1:25" (M22, the orchestrator's call on decision 7): Arc has no
/// intro markers, so the pill says exactly what it does — 85 seconds ahead —
/// and is offered only during the first five minutes, where an opening is,
/// and only where 85 s ahead is still inside the episode.
public enum SkipRule {
    public static let aheadSeconds = 85.0
    public static let label = "Skip 1:25"
    public static let hint = "Jump 1 minute 25 seconds ahead"
    public static let windowSeconds = 300.0
    /// The two round buttons either side of play.
    public static let stepSeconds = 10.0

    public static func offered(position: Double, total: Double) -> Bool {
        position < windowSeconds && (total <= 0 || position + aheadSeconds < total)
    }
}

/// The speed menu (M22): client only, on this device and this playback
/// only — nothing is stored or sent, as on the web.
public enum SpeedRule {
    public static let rates: [Double] = [0.75, 1, 1.25, 1.5, 2]

    /// "1×", "1.25×", "0.75×": the rate as the pill and the menu write it.
    public static func label(_ rate: Double) -> String {
        var text = String(format: "%.2f", rate)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return "\(text)×"
    }

    /// The menu's line for a rate: "1× Normal" for 1.
    public static func menuLabel(_ rate: Double) -> String {
        rate == 1 ? "\(label(rate)) Normal" : label(rate)
    }
}

/// What the end-of-episode card says and offers (FR-S5 items 2 and 3, the
/// web's `EndOverlay`).
public struct EndCard: Sendable, Equatable {
    /// The card's primary action. Every one opens the next player as a link
    /// (`PlayerModel.NextPlayer`): none of them demands.
    public enum Primary: Sendable, Equatable {
        /// "Next episode": a ready episode.
        case next(episodeID: Int, number: Int)
        /// "Next episode" on one the server can fetch: it opens the player,
        /// whose waiting view's own Fetch button is the demand.
        case nextToFetch(episodeID: Int, number: Int)
        /// "Next season": the sequel's first episode, ready, on an entry
        /// that needs no touch (the web's `direct`).
        case nextSeason(episodeID: Int, number: Int)

        public var label: String {
            switch self {
            case .next, .nextToFetch: EndCardRule.nextEpisode
            case .nextSeason: EndCardRule.nextSeason
            }
        }

        public var episodeID: Int {
            switch self {
            case .next(let id, _), .nextToFetch(let id, _), .nextSeason(let id, _): id
            }
        }

        public var number: Int {
            switch self {
            case .next(_, let n), .nextToFetch(_, let n), .nextSeason(_, let n): n
            }
        }
    }

    /// "Next in 7 s" while counting, "Up next" otherwise.
    public var eyebrow: String
    public var heading: String
    public var primary: Primary?
    /// Seconds left while the countdown runs.
    public var secondsLeft: Int?
}

public enum EndCardRule {
    /// The card comes up with this much left (the web's `END_OVERLAY_SECONDS`).
    public static let windowSeconds = 90.0
    /// The countdown once the media has ended (the web's `COUNTDOWN_SECONDS`).
    public static let countdownSeconds = 10

    public static let upNext = "Up next"
    public static let lastEpisode = "This was the last episode"
    public static let nextEpisode = "Next episode"
    public static let nextSeason = "Next season"
    public static let keepWatching = "Keep watching"
    public static let backToShow = "Back to the show"
    public static let groupLabel = "End of episode"

    /// Whether the card is up: unless the viewer put it away, with 1:30 or
    /// less left on an episode longer than that, and when the media ended.
    public static func shown(ended: Bool, dismissed: Bool, position: Double, duration: Double) -> Bool {
        guard !dismissed else { return false }
        return ended || (duration > windowSeconds && duration - position <= windowSeconds)
    }

    /// "Next in 7 s".
    public static func countdownLine(_ seconds: Int) -> String { "Next in \(seconds) s" }

    /// The card for this episode's neighbours. `secondsLeft` is set only
    /// while the countdown runs (which `NextEpisodeRule.autoAdvance` allows
    /// only to a ready next episode).
    public static func card(next: EpisodeRef?, season: NextSeasonRef?, secondsLeft: Int?) -> EndCard {
        let eyebrow = secondsLeft.map(countdownLine) ?? upNext
        if let next {
            switch NextEpisodeRule.offer(next) {
            case .open(let id):
                return EndCard(eyebrow: eyebrow, heading: "Next: Episode \(next.number)",
                               primary: .next(episodeID: id, number: next.number), secondsLeft: secondsLeft)
            case .fetchable(let id):
                return EndCard(eyebrow: upNext, heading: "Next: Episode \(next.number)",
                               primary: .nextToFetch(episodeID: id, number: next.number), secondsLeft: nil)
            case .unavailable:
                return EndCard(eyebrow: upNext, heading: "Episode \(next.number) isn’t ready yet", primary: nil, secondsLeft: nil)
            }
        }
        guard let season else {
            return EndCard(eyebrow: upNext, heading: lastEpisode, primary: nil, secondsLeft: nil)
        }
        // A season's end never counts down (FR-S5).
        let name = "\(season.title) · Episode \(season.episode.number)"
        let offered = season.episode.ready || season.episode.fetchable == true
        guard offered else {
            let why = season.aired == false ? "hasn’t aired yet" : "isn’t ready yet"
            return EndCard(eyebrow: upNext, heading: "\(name) \(why)", primary: nil, secondsLeft: nil)
        }
        let direct = season.list_state == .active && season.rewatch_carry != true && season.episode.ready
        return EndCard(
            eyebrow: upNext, heading: "\(nextSeason): \(name)",
            primary: direct ? .nextSeason(episodeID: season.episode.id, number: season.episode.number) : nil,
            secondsLeft: nil)
    }
}

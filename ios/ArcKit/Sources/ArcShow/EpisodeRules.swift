import ArcAPI
import ArcHome
import Foundation

// The show page's per-episode rules: a port of the helpers in
// client/src/pages/Show.tsx (episodeState, restingLabel, airsToday,
// episodeMeta, playableEpisode, refusalFor, the row's Play) and the ones it
// imports from client/src/lib/anime.ts (episodeStateLabel, episodeProgress,
// episodeProblem, searchSummary, formatAirDate). Pure, so the rules are
// tested without a view.

public typealias AnimeDetail = Components.Schemas.AnimeDetail
public typealias ListEntryOut = Components.Schemas.ListEntryOut
public typealias ListStatus = Components.Schemas.ListStatus
public typealias EpisodeState = Components.Schemas.EpisodeState
public typealias DemandRefusal = Components.Schemas.DemandRefusalOut
public typealias OpenDemand = Components.Schemas.OpenDemandOut

/// The tone of a chip on the show page (the web's `ChipTone`); the view maps
/// each to a design-system colour. The words always say it too.
public enum ShowTone: String, Sendable, Hashable {
    /// Teal: an offer (ready, not watched).
    case ready
    /// Quiet: a ready file on a watched row.
    case watched
    /// Amber: work in flight.
    case arriving
    /// Amber: airs today.
    case airing
    /// Quiet: a resting state.
    case soon
    /// The error hue: unavailable, failed.
    case failed
    /// Teal outline: an open demand.
    case demand
    /// Amber: an open rewatch pass.
    case rewatch
}

/// A chip's tone and words.
public struct ShowChip: Sendable, Hashable {
    public var tone: ShowTone
    public var text: String

    public init(_ tone: ShowTone, _ text: String) {
        self.tone = tone
        self.text = text
    }
}

/// The one line in a row's state chip (the web's `EpisodeState`).
public struct EpisodeStateLine: Sendable, Hashable {
    public var label: String
    public var tone: ShowTone
    /// 0–100 while a transfer or a transcode runs; nil otherwise (FR-A7).
    public var percent: Int?
    /// What the percentage measures, for VoiceOver.
    public var progressLabel: String
}

/// A state that ended badly and why (the web's `EpisodeProblem`).
public struct EpisodeProblem: Sendable, Hashable {
    public var label: String
    public var reason: String
}

/// What pressing a row's Play does. **Neither case sends a request**: both
/// open the player, and only its own Play press may ask the server to fetch
/// an episode (FR-A14, FR-N3).
public enum RowAction: Sendable, Hashable {
    /// The episode is ready: the player plays it.
    case play
    /// Aired, not ready, and the server says a press may fetch it: the player
    /// opens on its waiting view (the web's "Fetch and play").
    case fetchAndPlay
}

public enum ShowEpisodeRules {
    // MARK: Labels (lib/anime.ts)

    static let stateLabels: [EpisodeState: String] = [
        .not_wanted: "Not wanted",
        .wanted: "Wanted",
        .searching: "Searching",
        .downloading: "Downloading",
        .downloaded: "Downloaded",
        .matching: "Matching",
        .matched: "Matched",
        .preparing: "Preparing",
        .ready: "Ready",
        .failed: "Failed",
        .unavailable: "Unavailable",
    ]

    /// `episodeStateLabel`: unknown states are shown verbatim.
    public static func stateLabel(_ state: EpisodeState) -> String {
        stateLabels[state] ?? state.rawValue.replacingOccurrences(of: "_", with: " ")
    }

    /// "Not fetched" for Arc's resting state, which "not wanted" makes sound
    /// like a refusal; every other state keeps its label.
    public static func restingLabel(_ state: EpisodeState) -> String {
        state == .not_wanted ? "Not fetched" : stateLabel(state)
    }

    /// The states the server is still working through towards `ready`.
    public static let activeStates: Set<EpisodeState> = [.wanted, .searching, .downloading, .downloaded, .matching, .preparing]

    /// True while an episode of the show is on its way (the page polls).
    public static func hasActiveEpisode(_ show: AnimeDetail?) -> Bool {
        (show?.episodes ?? []).contains { activeStates.contains($0.state) }
    }

    /// How often the page asks again while something is on its way (FR-A7).
    public static let pollInterval: Duration = .seconds(15)

    // MARK: Progress (lib/anime.ts episodeProgress)

    private static func clamp(_ value: Double) -> Double {
        value.isFinite ? min(1, max(0, value)) : 0
    }

    /// 0–1, or nil when there is no bar to draw: `downloaded` and `matching`
    /// read full; a transfer or transcode with no number yet gets none.
    public static func progress(_ episode: EpisodeOut) -> Double? {
        switch episode.state {
        case .downloading: episode.download_progress.map(clamp)
        case .downloaded, .matching: 1
        case .preparing: episode.prepare_progress.map(clamp)
        default: nil
        }
    }

    /// `progress` as whole percent (rounded half up, as `Math.round`).
    public static func percent(_ episode: EpisodeOut) -> Int? {
        progress(episode).map { Int(($0 * 100).rounded(.toNearestOrAwayFromZero)) }
    }

    /// Why an unavailable or failed episode is not coming, if the server said.
    public static func problem(_ episode: EpisodeOut) -> EpisodeProblem? {
        if episode.state == .unavailable, let reason = episode.unavailable_reason, !reason.isEmpty {
            return EpisodeProblem(label: "Unavailable", reason: reason)
        }
        if episode.state == .failed, let reason = episode.failure_reason, !reason.isEmpty {
            return EpisodeProblem(label: "Failed", reason: reason)
        }
        return nil
    }

    // MARK: Dates

    /// Whether `date` falls on the same calendar day as `now` in `timeZone`.
    static func sameDay(_ date: Date, _ now: Date, _ timeZone: TimeZone) -> Bool {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        return calendar.isDate(date, inSameDayAs: now)
    }

    /// `airsToday`: an upcoming episode that lands today in the viewer's zone.
    public static func airsToday(_ airAt: Date?, now: Date, timeZone: TimeZone) -> Bool {
        guard let airAt else { return false }
        return sameDay(airAt, now, timeZone)
    }

    static func formatter(_ template: String, _ timeZone: TimeZone, _ locale: Locale) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = timeZone
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter
    }

    /// `formatAirDate`: weekday and date in the viewer's locale, plus the
    /// time for anything still to come; "—" with no date.
    public static func airDate(_ airAt: Date?, now: Date, timeZone: TimeZone, locale: Locale = .current) -> String {
        guard let airAt else { return "—" }
        let template = airAt > now ? "EEEdMMMyyyyjmm" : "EEEdMMMyyyy"
        return formatter(template, timeZone, locale).string(from: airAt)
    }

    /// The clock time in 24-hour form, or the day and the time when it is
    /// not today (`formatSearchTime`).
    static func searchTime(_ date: Date, now: Date, timeZone: TimeZone, locale: Locale) -> String {
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        clock.timeZone = timeZone
        clock.dateFormat = "HH:mm"
        let time = clock.string(from: date)
        if sameDay(date, now, timeZone) { return time }
        return "\(formatter("dMMM", timeZone, locale).string(from: date)), \(time)"
    }

    /// `searchSummary`: "6 forms, 0 results · next try 23:26", only while the
    /// episode is wanted or searching, and only when the server said.
    public static func searchSummary(_ episode: EpisodeOut, now: Date, timeZone: TimeZone, locale: Locale = .current) -> String? {
        guard let search = episode.search, episode.state == .wanted || episode.state == .searching else { return nil }
        let line = "\(search.forms) form\(search.forms == 1 ? "" : "s"), \(search.results) result\(search.results == 1 ? "" : "s")"
        guard let next = search.next_at else { return line }
        return "\(line) · next try \(searchTime(next, now: now, timeZone: timeZone, locale: locale))"
    }

    // MARK: The state chip (Show.tsx episodeState, tripEpisodeState)

    /// What a not-ready episode that only a trip copy is being made of says
    /// (M19). The rest of the trip states arrive with trips (T15).
    public static let notForStreaming = "Not prepared for streaming"

    /// The row's state chip. It never says "Watched" (FR-W5): it says what
    /// Arc has done about the file. Work in flight outranks everything.
    public static func state(_ episode: EpisodeOut, now: Date, timeZone: TimeZone, locale: Locale = .current) -> EpisodeStateLine {
        if episode.state != .ready, episode.trip_only == true {
            return EpisodeStateLine(label: notForStreaming, tone: .soon, percent: nil, progressLabel: "")
        }
        if episode.state == .failed || episode.state == .unavailable {
            return EpisodeStateLine(label: stateLabel(episode.state), tone: .failed, percent: nil, progressLabel: "")
        }
        if let percent = percent(episode) {
            return EpisodeStateLine(
                label: "\(stateLabel(episode.state)) \(percent)%",
                tone: .arriving,
                percent: percent,
                progressLabel: episode.state == .preparing ? "Preparing" : "Acquisition progress"
            )
        }
        if !episode.aired {
            return airsToday(episode.air_at, now: now, timeZone: timeZone)
                ? EpisodeStateLine(label: "Airs tonight", tone: .airing, percent: nil, progressLabel: "")
                : EpisodeStateLine(label: "Not yet aired", tone: .soon, percent: nil, progressLabel: "")
        }
        if episode.state == .ready {
            return EpisodeStateLine(label: "Ready to play", tone: episode.watched == true ? .watched : .ready, percent: nil, progressLabel: "")
        }
        if let summary = searchSummary(episode, now: now, timeZone: timeZone, locale: locale) {
            return EpisodeStateLine(label: "\(restingLabel(episode.state)) · \(summary)", tone: .soon, percent: nil, progressLabel: "")
        }
        return EpisodeStateLine(label: restingLabel(episode.state), tone: .soon, percent: nil, progressLabel: "")
    }

    /// "Fetching on request", or "Requested" once it is ready (FR-A14): the
    /// chip every demanded row carries beside its state.
    public static func demandChip(_ episode: EpisodeOut) -> ShowChip? {
        guard episode.demanded == true else { return nil }
        return ShowChip(.demand, episode.state == .ready ? "Requested" : "Fetching on request")
    }

    // MARK: The sub-line (Show.tsx episodeMeta)

    /// What an episode served out of a season pack adds (FR-A11).
    public static let batchHint = "from a batch"

    /// "Sat, 3 Oct 2026 · 24 min · 1080p · SubsPlease": the air date, the
    /// runtime, the resolution (what the transcode produced over what the
    /// release claimed) and the group, each dropped when unknown.
    public static func meta(_ episode: EpisodeOut, now: Date, timeZone: TimeZone, locale: Locale = .current) -> String {
        var parts = [airDate(episode.air_at, now: now, timeZone: timeZone, locale: locale)]
        if let duration = episode.rendition?.duration, duration > 0 {
            parts.append("\(Int((duration / 60).rounded(.toNearestOrAwayFromZero))) min")
        }
        let resolution: String? = if let height = episode.rendition?.height, height > 0 {
            "\(height)p"
        } else {
            episode.release?.resolution
        }
        if let resolution, !resolution.isEmpty { parts.append(resolution) }
        if let group = episode.release?.group, !group.isEmpty { parts.append(group) }
        if episode.release?.batch == true { parts.append(batchHint) }
        return parts.joined(separator: " · ")
    }

    /// The tooltip the web puts on "est." (FR-C6).
    public static let estimatedHint = "Estimated from the broadcast slot"

    // MARK: Playing (Show.tsx playableEpisode, refusalFor, EpisodeRow)

    /// The episode the header's Play offers (M21): the first aired episode
    /// not watched (in a rewatch pass, by the pass's own flag), ready or
    /// not; else the first ready one; nil when there is neither.
    public static func playable(_ episodes: [EpisodeOut]) -> EpisodeOut? {
        if let next = episodes.first(where: { $0.aired && $0.watched != true }) { return next }
        return episodes.first { $0.state == .ready }
    }

    /// States a press of play would still have to fetch (the server's list).
    static let needsFetching: Set<EpisodeState> = [.not_wanted, .wanted, .searching, .unavailable, .failed]

    /// The refusal a press of play on `episode` would get now (FR-A14): the
    /// cap applies to a row not already demanded; paused and held only to a
    /// row that still has to be fetched. nil when the press goes through.
    public static func refusal(_ show: AnimeDetail, _ episode: EpisodeOut) -> DemandRefusal? {
        guard let refusal = show.demand?.refusal else { return nil }
        if refusal.code == "demand_cap" { return episode.demanded == true ? nil : refusal }
        return needsFetching.contains(episode.state) ? refusal : nil
    }

    /// What a row's Play does, or nil for a row with nothing to play (not
    /// aired, or aired and not offered by the server).
    public static func rowAction(_ episode: EpisodeOut) -> RowAction? {
        if episode.state == .ready { return .play }
        if episode.aired, episode.fetchable == true { return .fetchAndPlay }
        return nil
    }

    /// The hint on a not-ready episode's Play (FR-A14).
    public static let playOnDemandHint = "Arc fetches it now; it plays as it downloads, or when the file is complete for a season pack."

    // MARK: Watched counts (Show.tsx watchedCount, watchedThrough)

    public static func watchedCount(_ episodes: [EpisodeOut]) -> Int {
        episodes.filter { $0.watched == true }.count
    }

    /// The number in "Watched 9 / 12": the episodes' flags, never below the
    /// list's own progress (FR-W5).
    public static func watchedThrough(_ episodes: [EpisodeOut], progress: Int) -> Int {
        max(progress, watchedCount(episodes))
    }
}

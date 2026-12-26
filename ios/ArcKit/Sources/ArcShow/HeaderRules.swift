import ArcAPI
import ArcHome
import Foundation

// The show page's header rules: ports of the Show.tsx helpers humanize,
// altTitles, metaLine, eyebrow, rewatchBadge, waitingNote, the dormant and
// MAL sync notes, the catalogue fallback notices and the external links.

/// Where this show stands with MyAnimeList (FR-M6), as the header says it.
public enum MalSyncLine: Sendable, Hashable {
    case synced
    case pending
    /// The only one that is a problem: names the error and offers the sync
    /// log (on the web, opened in Safari).
    case failed(String)

    public var text: String {
        switch self {
        case .synced: "MAL: synced"
        case .pending: "MAL: pending"
        case .failed(let text): text
        }
    }
}

public enum ShowHeaderRules {
    /// "RELEASING" → "Releasing": AniList shouts its enums.
    public static func humanize(_ value: String) -> String {
        guard let first = value.first else { return value }
        return String(first) + value.dropFirst().lowercased().replacingOccurrences(of: "_", with: " ")
    }

    /// Romaji and native, only where they add something to the preferred title.
    public static func altTitles(_ show: AnimeDetail) -> String {
        var seen: [String] = []
        for value in [show.title.romaji, show.title.native] {
            guard let value, !value.isEmpty, value != show.title.preferred, !seen.contains(value) else { continue }
            seen.append(value)
        }
        return seen.joined(separator: " · ")
    }

    /// "TV · Releasing": the eyebrow, from what the catalogue knows.
    public static func eyebrow(_ show: AnimeDetail) -> String {
        [show.format, show.status.map(humanize)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "Madhouse · Fall 2023 · 28 episodes · 8 watched".
    public static func metaLine(_ show: AnimeDetail) -> String {
        var parts: [String] = []
        if let studio = show.studio { parts.append(studio) }
        if let year = show.season_year {
            parts.append(show.season.map { "\(humanize($0)) \(year)" } ?? String(year))
        }
        if let count = show.episode_count { parts.append("\(count) episodes") }
        let watched = ShowEpisodeRules.watchedCount(show.episodes ?? [])
        if watched > 0 { parts.append("\(watched) watched") }
        return parts.joined(separator: " · ")
    }

    /// "Rewatching · ep 3 / 12": the pass's badge (FR-W7).
    public static func rewatchBadge(_ show: AnimeDetail) -> String? {
        show.rewatch.map { "Rewatching · ep \($0.position) / \($0.total)" }
    }

    /// The line under the badge: what a pass does not do (FR-W7).
    public static let rewatchNote = "Your list and MyAnimeList are left as they are."

    /// "Watched 4 / 28", once the show is on the list.
    public static func watchedLine(_ show: AnimeDetail) -> String? {
        guard let entry = show.list_entry else { return nil }
        let through = ShowEpisodeRules.watchedThrough(show.episodes ?? [], progress: entry.progress)
        return "Watched \(through) / \(show.episode_count.map(String.init) ?? "?")"
    }

    /// The MAL sync line; nil with no link, no entry, or nothing sent.
    public static func malSync(_ show: AnimeDetail) -> MalSyncLine? {
        guard let sync = show.list_entry?.mal_sync, sync.state != "unlinked" else { return nil }
        switch sync.state {
        case "failed":
            if let error = sync.error, !error.isEmpty { return .failed("MAL: failed — \(error)") }
            return .failed("MAL: failed")
        case "pending":
            return .pending
        default:
            return .synced
        }
    }

    /// The note on an imported entry nobody has touched in Arc (FR-A9).
    public static let dormantNote = "Imported from MyAnimeList — Arc fetches episodes once you touch the show here."

    public static func isDormant(_ show: AnimeDetail) -> Bool {
        show.list_entry?.dormant == true
    }

    /// Why a show on the list is fetching nothing yet (FR-A10), or nil.
    public static func waitingNote(_ show: AnimeDetail) -> String? {
        guard let entry = show.list_entry, entry.waiting == true else { return nil }
        switch entry.waiting_reason {
        case .paused:
            return "Waiting — acquisition is paused on this server, so nothing new is being fetched."
        case .held:
            return "Waiting — acquisition is holding: the server is low on free space. It starts again on its own once room is freed."
        default:
            return "Waiting for a slot — \(entry.fetching_count ?? 0) of your \(entry.slot_cap ?? 0) shows are fetching. Arc starts this one when one of them finishes."
        }
    }

    /// The caveat for a record no live catalogue has filled (FR-C6).
    public static func fallbackNotice(_ show: AnimeDetail) -> String? {
        switch show.source {
        case "mal": "Catalogue data via MyAnimeList — AniList is unavailable. Air dates are estimated."
        case "offline": "Catalogue data from the weekly offline import — live sources are unavailable. Air dates unknown until a live source answers."
        default: nil
        }
    }

    /// "Next episode: 11 airs Sat, 26 Dec 2026, 19:00".
    public static func nextAiring(_ show: AnimeDetail, now: Date, timeZone: TimeZone, locale: Locale = .current) -> String? {
        guard let next = show.next_airing else { return nil }
        return "Next episode: \(next.episode) airs \(ShowEpisodeRules.airDate(next.at, now: now, timeZone: timeZone, locale: locale))"
    }

    /// The show's pages on the catalogues that know it (FR-C6).
    public static func externalLinks(_ show: AnimeDetail) -> [(label: String, url: URL)] {
        var links: [(label: String, url: URL)] = []
        if let id = show.anilist_id, let url = URL(string: "https://anilist.co/anime/\(id)") { links.append(("AniList", url)) }
        if let id = show.mal_id, let url = URL(string: "https://myanimelist.net/anime/\(id)") { links.append(("MAL", url)) }
        return links
    }

    /// The poster: the largest key visual there is.
    public static func keyVisual(_ show: AnimeDetail) -> String? {
        nonEmpty(show.cover_large_url) ?? nonEmpty(show.cover_url)
    }

    /// The header's wide art: TMDB's 16:9 backdrop only. With none, the
    /// header washes the poster (an AniList banner's shape is unknown, so it
    /// is not stretched across the frame; the web measures it first).
    public static func backdrop(_ show: AnimeDetail) -> String? {
        nonEmpty(show.backdrop_url)
    }

    /// A row's picture: its still, else the show's backdrop, else the poster
    /// letterboxed (`EpisodeArt`).
    public static func rowArt(_ show: AnimeDetail, _ episode: EpisodeOut) -> ArtChoice {
        if let still = nonEmpty(episode.still_url) { return .picture(still) }
        if let backdrop = backdrop(show) { return .picture(backdrop) }
        return .poster(keyVisual(show))
    }

    static func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }
}

/// The header's folds (the real catalogue's synopses run 15+ lines on an
/// iPhone): the synopsis is clamped with a More / Less toggle, offered only
/// when the clamp hides something; the alternative titles are clamped on
/// compact width.
public enum SynopsisFold {
    /// Lines of synopsis shown before More.
    public static let collapsedLines = 4
    /// Lines of alternative titles shown on compact width.
    public static let altTitleLines = 2

    /// Whether the clamp hides text, from the heights of the clamped and the
    /// full text at the same width (half a point of rounding is not a line).
    public static func needsToggle(fullHeight: Double, clampedHeight: Double) -> Bool {
        fullHeight - clampedHeight > 0.5
    }

    public static func toggleTitle(expanded: Bool) -> String {
        expanded ? "Less" : "More"
    }

    public static func toggleAccessibilityLabel(expanded: Bool) -> String {
        expanded ? "Show less of the synopsis" : "Show the whole synopsis"
    }
}

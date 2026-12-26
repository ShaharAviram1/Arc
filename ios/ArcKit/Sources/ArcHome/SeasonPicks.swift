import ArcAPI
import Foundation

// The season recommendations (the hero when there is nothing to watch, else
// the front of Picked for you) and the one-line metas under shows. A port of
// the pure functions in client/src/pages/Home.tsx: topGenres, seasonShows,
// rankSeason, bannerFirst, preferBanners, seasonRecommendations, heroPool,
// pickedForYou, seasonText, recommendationMeta, pickMeta and behindMeta.
// Shown, never applied: nothing here writes the list (spec FR-N2).

public typealias RecsIndex = Components.Schemas.RecsIndex
public typealias ListRow = Components.Schemas.ListRow
public typealias BehindEntry = Components.Schemas.BehindEntry

public enum SeasonPicks {
    /// How many shows the season hero holds at most.
    public static let heroLimit = 6
    /// How many of the viewer's genres a season show is matched against.
    static let topGenreCount = 3
    /// How many slides the recommendation run may have (owner, 2026-09-11).
    static let heroPickLimit = 2
    /// An unscored entry weighs from the middle of the scale.
    static let neutralScore = 5
    /// Banner shows needed before banner-less ones are turned away.
    static let minBannerHeroes = 3

    static let seasons: [Components.Schemas.SeasonName] = [.WINTER, .SPRING, .SUMMER, .FALL]
    static let seasonLabels: [String: String] = ["WINTER": "Winter", "SPRING": "Spring", "SUMMER": "Summer", "FALL": "Fall"]

    /// True when a show belongs to exactly the season named.
    static func inSeason(_ anime: AnimeSummary, _ ref: Components.Schemas.SeasonRef) -> Bool {
        anime.season_year == ref.year && anime.season == ref.season.rawValue
    }

    /// The genres the viewer's list argues for, best first: weighted by
    /// score (unscored from the middle), dropped shows left out, ties broken
    /// by name so the same list always gives the same three.
    public static func topGenres(_ list: [ListRow]) -> [String] {
        var weights: [String: Int] = [:]
        for item in list where item.entry.status != .dropped {
            let weight = item.entry.score ?? neutralScore
            for genre in item.anime.genres ?? [] {
                weights[genre, default: 0] += weight
            }
        }
        return weights
            .sorted { left, right in
                left.value == right.value
                    ? left.key.localizedCompare(right.key) == .orderedAscending
                    : left.value > right.value
            }
            .prefix(topGenreCount)
            .map(\.key)
    }

    /// Every show in the season grid, once each, in the server's order:
    /// the dated days, then the unscheduled and the ended shows.
    public static func seasonShows(_ schedule: SchedulePage) -> [AnimeSummary] {
        var seen = Set<Int>()
        var shows: [AnimeSummary] = []
        let entries = schedule.days.flatMap { $0.entries ?? [] } + (schedule.unscheduled ?? []) + (schedule.ended ?? [])
        for entry in entries where seen.insert(entry.anime.id).inserted {
            shows.append(entry.anime)
        }
        return shows
    }

    static func genreOverlap(_ anime: AnimeSummary, _ genres: [String]) -> Int {
        let own = anime.genres ?? []
        return genres.filter(own.contains).count
    }

    /// The same shows, those with wide art first, stable within each group.
    static func bannerFirst(_ candidates: [AnimeSummary]) -> [AnimeSummary] {
        candidates.filter(ArtRules.hasBanner) + candidates.filter { !ArtRules.hasBanner($0) }
    }

    /// Banner-first, and the rest dropped once there are enough banners.
    static func preferBanners(_ candidates: [AnimeSummary]) -> [AnimeSummary] {
        let banners = candidates.filter(ArtRules.hasBanner)
        return banners.count >= minBannerHeroes ? banners : bannerFirst(candidates)
    }

    /// The season, best candidate first, ranked and never filtered: genre
    /// overlap, then popularity (unknown last), then wide art, then the
    /// grid's own order.
    public static func rankSeason(_ shows: [AnimeSummary], genres: [String]) -> [AnimeSummary] {
        shows.enumerated()
            .map { (order: $0.offset, anime: $0.element, overlap: genreOverlap($0.element, genres)) }
            .sorted { left, right in
                if left.overlap != right.overlap { return left.overlap > right.overlap }
                let lp = left.anime.popularity ?? -1, rp = right.anime.popularity ?? -1
                if lp != rp { return lp > rp }
                let lb = ArtRules.hasBanner(left.anime), rb = ArtRules.hasBanner(right.anime)
                if lb != rb { return lb }
                return left.order < right.order
            }
            .map(\.anime)
    }

    /// What the season hero offers, best argument first: at most two of the
    /// latest run's picks for a show airing this season or next, then the
    /// season's unfollowed shows ranked; banners get their say last; six.
    public static func seasonRecommendations(schedule: SchedulePage?, recs: RecsIndex?, list: [ListRow]) -> [AnimeSummary] {
        guard let schedule else { return [] }
        let current = Components.Schemas.SeasonRef(season: schedule.season, year: schedule.year)
        var chosen: [AnimeSummary] = []
        var taken = Set<Int>()
        func take(_ anime: AnimeSummary) {
            if taken.insert(anime.id).inserted { chosen.append(anime) }
        }

        let picks = (recs?.run?.picks ?? []).map(\.anime)
            .filter { inSeason($0, current) || inSeason($0, schedule.next) }
        bannerFirst(picks).prefix(heroPickLimit).forEach(take)

        let unfollowed = seasonShows(schedule).filter { $0.list_status == nil }
        rankSeason(unfollowed, genres: topGenres(list)).forEach(take)

        return Array(preferBanners(chosen).prefix(heroLimit))
    }

    /// Every show the season hero could be showing, by id, so a frozen
    /// line-up always reads the freshest copy of each show.
    public static func heroPool(schedule: SchedulePage?, recs: RecsIndex?) -> [Int: AnimeSummary] {
        var pool: [Int: AnimeSummary] = [:]
        for pick in recs?.run?.picks ?? [] { pool[pick.anime.id] = pick.anime }
        if let schedule {
            for anime in seasonShows(schedule) { pool[anime.id] = anime }
        }
        return pool
    }

    /// Picked for you: the season recommendations (unless they are the hero),
    /// then the rest of the latest run's picks, each show once.
    public static func pickedForYou(season: [AnimeSummary], picks: [AnimeSummary], seasonIsHero: Bool) -> (shows: [AnimeSummary], fromSeason: Bool) {
        var shows: [AnimeSummary] = []
        var taken = Set<Int>()
        if seasonIsHero {
            season.forEach { taken.insert($0.id) }
        } else {
            for anime in season where taken.insert(anime.id).inserted { shows.append(anime) }
        }
        for anime in picks where taken.insert(anime.id).inserted { shows.append(anime) }
        return (shows, !seasonIsHero && !season.isEmpty)
    }

    /// "Fall 2026"; the bare year when the season is spelled oddly; nil
    /// with no year.
    public static func seasonText(_ anime: AnimeSummary) -> String? {
        guard let year = anime.season_year else { return nil }
        if let season = anime.season, let label = seasonLabels[season] { return "\(label) \(year)" }
        return String(year)
    }

    /// "Madhouse · Fall 2026 · 28 episodes · Adventure, Drama, Fantasy":
    /// whatever the catalogue knows, nothing blank.
    public static func recommendationMeta(_ anime: AnimeSummary) -> String {
        var parts: [String] = []
        if let studio = anime.studio, !studio.isEmpty { parts.append(studio) }
        if let season = seasonText(anime) { parts.append(season) }
        if let episodes = anime.episodes { parts.append("\(episodes) episode\(episodes == 1 ? "" : "s")") }
        let genres = anime.genres ?? []
        if !genres.isEmpty { parts.append(genres.prefix(topGenreCount).joined(separator: ", ")) }
        return parts.joined(separator: " · ")
    }

    /// "Fall 2026 · TV".
    public static func pickMeta(_ anime: AnimeSummary) -> String {
        [seasonText(anime), anime.format].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "Fall 2023 · 4 episodes behind": prose, muted, no badge.
    public static func behindMeta(_ item: BehindEntry) -> String {
        var parts: [String] = []
        let anime = item.anime
        if let season = anime.season, let year = anime.season_year, let label = seasonLabels[season] {
            parts.append("\(label) \(year)")
        } else if let format = anime.format {
            parts.append(format)
        }
        parts.append("\(item.behind) episode\(item.behind == 1 ? "" : "s") behind")
        return parts.joined(separator: " · ")
    }

    /// The lede under Picked for you.
    public static func picksLede(fromSeason: Bool) -> String {
        fromSeason
            ? "Shows of this season Arc thinks you would like, and your latest recommendation run."
            : "From your latest recommendation run."
    }
}

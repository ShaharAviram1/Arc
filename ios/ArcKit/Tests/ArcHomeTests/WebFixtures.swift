import ArcAPI
import Foundation
@testable import ArcHome

// The web suite's fixtures, translated: client/src/test/animeFixtures.ts
// (FRIEREN, APOTHECARY, CONTINUE_FRIEREN, HOME_PAGE, EMPTY_SCHEDULE, …) and
// the hero fixtures at the top of client/src/pages/Home.test.tsx (KAIJU,
// HALF_MATCH, SEASON_PICK, …). Built with the generated types so each case
// reads like its web original.

typealias Schemas = Components.Schemas

func title(_ preferred: String, romaji: String? = nil, english: String? = nil, native: String? = nil) -> Schemas.TitleOut {
    Schemas.TitleOut(english: english ?? preferred, native: native, preferred: preferred, romaji: romaji)
}

let FRIEREN = AnimeSummary(
    anilist_id: 154587, average_score: 92, backdrop_url: nil,
    banner_url: "https://example.test/frieren-banner.jpg",
    cover_large_url: "https://example.test/frieren-large.jpg",
    cover_url: "https://example.test/frieren.jpg",
    episodes: 28, format: "TV", genres: ["Adventure", "Drama", "Fantasy"], id: 154587,
    list_status: nil, mal_id: 52991, popularity: 480_000, season: "FALL", season_year: 2023,
    source: "anilist", status: "FINISHED", studio: "Madhouse",
    title: title("Frieren: Beyond Journey’s End", romaji: "Sousou no Frieren", native: "葬送のフリーレン")
)

let APOTHECARY = AnimeSummary(
    anilist_id: 161645, average_score: 85, backdrop_url: nil, banner_url: nil,
    cover_large_url: nil, cover_url: nil, episodes: 24, format: "TV", genres: ["Drama", "Mystery"],
    id: 161645, list_status: nil, mal_id: 54492, popularity: 210_000, season: "FALL",
    season_year: 2026, source: "anilist", status: "RELEASING", studio: "OLM",
    title: title("The Apothecary Diaries", romaji: "Kusuriya no Hitorigoto", native: "薬屋のひとりごと")
)

func with(_ anime: AnimeSummary, _ change: (inout AnimeSummary) -> Void) -> AnimeSummary {
    var copy = anime
    change(&copy)
    return copy
}

/// A Fall 2026 row (the season `emptySchedule` is).
func seasonRow(_ id: Int, _ preferred: String, _ change: (inout AnimeSummary) -> Void = { _ in }) -> AnimeSummary {
    with(APOTHECARY) {
        $0.id = id
        $0.title.preferred = preferred
        change(&$0)
    }
}

let KAIJU = seasonRow(700001, "The Kaiju’s Bride") {
    $0.genres = ["Adventure", "Fantasy", "Romance"]
    $0.studio = "Bones"
    $0.episodes = 12
    $0.popularity = 900
    $0.average_score = 74
    $0.banner_url = "https://example.test/kaiju-banner.jpg"
    $0.cover_large_url = "https://example.test/kaiju-large.jpg"
}
let HALF_MATCH = seasonRow(700002, "Half a Match") { $0.genres = ["Drama", "Mystery"] }
let SEASON_PICK = seasonRow(700003, "Thousand Autumns") {
    $0.genres = ["Mystery"]
    $0.banner_url = "https://example.test/autumns-banner.jpg"
}
let OLD_PICK = with(FRIEREN) { $0.id = 700004 }
let VIA_MAL = seasonRow(700006, "Cached via MAL") { $0.genres = []; $0.source = "mal"; $0.popularity = 4_000 }
let VIA_MAL_OTHER = seasonRow(700007, "Also via MAL") { $0.genres = []; $0.source = "mal"; $0.popularity = 120_000 }
let PICK_TWO = seasonRow(700008, "Second Pick") { $0.banner_url = "https://example.test/second-banner.jpg" }
let PICK_THREE = seasonRow(700009, "Third Pick") { $0.banner_url = "https://example.test/third-banner.jpg" }
let CROWD_FAVOURITE = seasonRow(700010, "Everyone Is Watching") { $0.genres = []; $0.popularity = 300_000 }
let MIDDLING = seasonRow(700011, "Some Are Watching") { $0.genres = []; $0.popularity = 6_000 }
let UNRANKED = seasonRow(700012, "Nobody Has Said") { $0.genres = []; $0.popularity = nil; $0.average_score = nil }

func date(_ text: String) -> Date { ArcJSON.parseDate(text)! }

func episode(id: Int, number: Int, state: Schemas.EpisodeState = .ready, title: String? = nil, still: String? = nil, rendition: Schemas.RenditionOut? = nil, watched: Bool = false) -> EpisodeOut {
    EpisodeOut(
        air_at: date("2026-09-04T14:00:00Z"), air_at_estimated: false, aired: true, id: id, number: number,
        rendition: rendition, state: state, still_url: still, title: title, watched: watched
    )
}

/// `readyEpisode` in Home.test.tsx.
func readyEpisode(id: Int = 9301, number: Int = 7, title: String? = "The Land Where Souls Rest", still: String? = "https://example.test/still-7.jpg", watched: Bool = false) -> EpisodeOut {
    episode(id: id, number: number, title: title, still: still, watched: watched)
}

/// Twelve and a half minutes into a twenty-four minute episode.
let CONTINUE_FRIEREN = Schemas.ContinueWatchingEntry(
    anime: FRIEREN, duration_s: 1436, episode: episode(id: 9201, number: 5), on_device: false, position_s: 754
)

func listEntry(_ animeID: Int = 154587, status: Schemas.ListStatus = .watching, progress: Int = 3, score: Int? = nil) -> Schemas.ListEntryOut {
    Schemas.ListEntryOut(anime_id: animeID, progress: progress, score: score, status: status, updated_at: date("2026-09-10T08:00:00Z"))
}

/// Seven of twelve aired, three watched: behind by four.
let BEHIND_FRIEREN = Schemas.BehindEntry(
    aired: 7,
    anime: with(FRIEREN) { $0.episodes = 12; $0.status = "RELEASING"; $0.list_status = .watching },
    behind: 4, entry: listEntry(progress: 3), latest_aired_at: date("2026-09-04T14:00:00Z")
)

let EMPTY_HOME = HomePage(behind: [], continue_watching: [], new_this_week: [], ready_to_watch: [])

let HOME_PAGE = HomePage(
    behind: [BEHIND_FRIEREN],
    continue_watching: [],
    new_this_week: [
        Schemas.NewEpisodeEntry(anime: FRIEREN, episode: episode(id: 9101, number: 7)),
        Schemas.NewEpisodeEntry(anime: APOTHECARY, episode: episode(id: 9102, number: 2, state: .preparing)),
    ],
    ready_to_watch: []
)

func home(_ base: HomePage = EMPTY_HOME, _ change: (inout HomePage) -> Void) -> HomePage {
    var copy = base
    change(&copy)
    return copy
}

let HOME_PAGE_CONTINUE = home(HOME_PAGE) { $0.continue_watching = [CONTINUE_FRIEREN] }

func scheduleEntry(_ anime: AnimeSummary, time: String? = "18:30", episode: Int? = nil, following: Bool = false, watched: Bool? = nil) -> Schemas.ScheduleEntry {
    Schemas.ScheduleEntry(
        air_time_local: time, anime: anime, carried_over: false, following: following,
        list_status: anime.list_status, next_episode: episode, watched: watched
    )
}

/// Seven empty Monday-first columns dated Mon 5 Oct to Sun 11 Oct 2026, Fall 2026.
func emptySchedule(days: [ScheduleDay]? = nil) -> SchedulePage {
    let dated = (0..<7).map { ScheduleDay(date: String(format: "2026-10-%02d", 5 + $0), entries: [], weekday: $0) }
    return SchedulePage(
        days: days ?? dated, ended: [], next: Schemas.SeasonRef(season: .WINTER, year: 2027),
        prev: Schemas.SeasonRef(season: .SUMMER, year: 2026), season: .FALL, timezone: "UTC",
        unscheduled: [], year: 2026
    )
}

/// `seasonSchedule`: the shows on Monday.
func seasonSchedule(_ shows: AnimeSummary..., ended: [AnimeSummary] = []) -> SchedulePage {
    var page = emptySchedule()
    page.days[0].entries = shows.map { scheduleEntry($0) }
    page.ended = ended.map { scheduleEntry($0) }
    return page
}

func recsWith(_ picks: AnimeSummary...) -> RecsIndex {
    RecsIndex(
        configured: true, remaining_today: 3,
        run: Schemas.RecRunOut(
            candidate_count: 12, created_at: date("2026-09-10T08:00:00Z"), id: 9, model: "claude-opus-5",
            picks: picks.map { Schemas.PickOut(anime: $0, _case: "Because you liked the other one.") }, prompt: nil
        )
    )
}

/// One scored entry carrying the genres the matcher weighs.
let MY_LIST = [ListRow(anime: FRIEREN, entry: listEntry(score: 9))]

func titles(_ shows: [AnimeSummary]) -> [String] { shows.map(\.title.preferred) }

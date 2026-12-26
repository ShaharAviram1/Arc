import ArcAPI
import ArcHome
import Foundation
@testable import ArcShow

// The web suite's show fixtures, translated: FRIEREN, FRIEREN_DETAIL,
// FRIEREN_DETAIL_ON_LIST, CHOSEN_RELEASE, BATCH_RELEASE, READY_RENDITION and
// listEntry() from client/src/test/animeFixtures.ts. Built with the
// generated types so each case reads like its web original.

typealias Schemas = Components.Schemas

func iso(_ text: String) -> Date {
    ArcJSON.parseDate(text)!
}

/// A mid-day instant in Berlin (TEST_USER's zone on the web), for the
/// rules that ask what day it is (Show.test.tsx `MIDDAY`).
let MIDDAY = iso("2026-09-12T10:00:00Z")
let BERLIN = TimeZone(identifier: "Europe/Berlin")!
let EN = Locale(identifier: "en_GB")

let UNAVAILABLE_REASON = "No acceptable release found after 14 days."
let FAILURE_REASON = "ffmpeg exited 1: [matroska @ 0x5] Invalid data found when processing input"
let MAL_WRITE_ERROR = "MyAnimeList answered 503"

let CHOSEN_RELEASE = Schemas.ReleaseOut(
    group: "SubsPlease", resolution: "1080p",
    seeders: 123, title: "[SubsPlease] Sousou no Frieren - 04 (1080p) [A1B2C3D4].mkv"
)

let BATCH_RELEASE = Schemas.ReleaseOut(
    batch: true, group: "Judas", resolution: "1080p",
    seeders: 41, title: "[Judas] Sousou no Frieren [BD 1080p][HEVC x265 10bit]"
)

let READY_RENDITION = Schemas.RenditionOut(
    audio_lang: "ja", duration: 1436.8, height: 1080, subtitle_lang: "en", width: 1920
)

func episode(
    _ id: Int, _ number: Int, title: String? = nil, airAt: String?, aired: Bool,
    state: EpisodeState, watched: Bool = false, source: EpisodeOut.watched_sourcePayload? = nil,
    download: Double? = nil, prepare: Double? = nil, failure: String? = nil, unavailable: String? = nil,
    release: Schemas.ReleaseOut? = nil, rendition: Schemas.RenditionOut? = nil
) -> EpisodeOut {
    EpisodeOut(
        air_at: airAt.map(iso), air_at_estimated: false, aired: aired, download_progress: download,
        failure_reason: failure, id: id, number: number, prepare_progress: prepare, release: release,
        rendition: rendition, state: state, title: title, unavailable_reason: unavailable,
        watched: watched, watched_source: source
    )
}

let FRIEREN_EPISODES: [EpisodeOut] = [
    episode(9001, 1, title: "The Journey’s End", airAt: "2023-09-29T14:00:00Z", aired: true,
            state: .ready, watched: true, source: .arc, rendition: READY_RENDITION),
    episode(9002, 2, airAt: "2023-10-06T14:00:00Z", aired: true, state: .preparing, prepare: 0.3),
    episode(9003, 3, title: "Killing Magic", airAt: "2099-10-13T14:00:00Z", aired: false, state: .not_wanted),
    episode(9004, 4, title: "The Land Where Souls Rest", airAt: "2023-10-20T14:00:00Z", aired: true,
            state: .downloading, download: 0.42, release: CHOSEN_RELEASE),
    episode(9005, 5, airAt: "2023-10-27T14:00:00Z", aired: true, state: .unavailable, unavailable: UNAVAILABLE_REASON),
    episode(9006, 6, airAt: "2023-11-03T14:00:00Z", aired: true, state: .searching),
    episode(9007, 7, airAt: "2023-11-10T14:00:00Z", aired: true, state: .failed, failure: FAILURE_REASON),
]

let FRIEREN_DETAIL = AnimeDetail(
    anilist_id: 154587, backdrop_url: nil, banner_url: nil,
    cover_large_url: "https://example.test/frieren-large.jpg", cover_url: "https://example.test/frieren.jpg",
    demand: Schemas.ShowDemandOut(max: 3, open: [], refusal: nil),
    episode_count: 28, episodes: FRIEREN_EPISODES, format: "TV", genres: ["Adventure", "Drama", "Fantasy"],
    id: 154587, list_entry: nil, list_status: nil, mal_id: 52991, next_airing: nil, relations: [],
    rewatch: nil, season: "FALL", season_year: 2023, source: "anilist", status: "FINISHED", studio: "Madhouse",
    synopsis: "The elf mage Frieren outlives her party.\nA new journey begins.",
    title: Schemas.TitleOut(english: "Frieren: Beyond Journey’s End", native: "葬送のフリーレン",
                            preferred: "Frieren: Beyond Journey’s End", romaji: "Sousou no Frieren"),
    trip_limits: Schemas.TripLimits(copy_estimate_bytes: 0, max_episodes: 12)
)

func listEntry(
    status: ListStatus = .watching, progress: Int = 0, score: Int? = nil,
    dormant: Bool? = nil, waiting: Bool? = nil, reason: ListEntryOut.waiting_reasonPayload? = nil,
    fetching: Int? = nil, cap: Int? = nil, sync: Schemas.MalSyncOut? = nil
) -> ListEntryOut {
    ListEntryOut(
        anime_id: FRIEREN_DETAIL.id, dormant: dormant, fetching_count: fetching, mal_sync: sync,
        progress: progress, score: score, slot_cap: cap, status: status,
        updated_at: iso("2026-09-06T09:00:00Z"), waiting: waiting, waiting_reason: reason
    )
}

let FRIEREN_DETAIL_ON_LIST: AnimeDetail = with(FRIEREN_DETAIL) {
    $0.list_status = .watching
    $0.list_entry = listEntry(progress: 4, score: 9)
}

func with(_ show: AnimeDetail, _ change: (inout AnimeDetail) -> Void) -> AnimeDetail {
    var copy = show
    change(&copy)
    return copy
}

/// The fixture with one episode changed, keyed by its position (`withEpisode`).
func withEpisode(_ index: Int, _ change: (inout EpisodeOut) -> Void) -> AnimeDetail {
    with(FRIEREN_DETAIL) { show in
        change(&show.episodes![index])
    }
}

/// Every aired, not-ready episode `fetchable`, as the M21 server sends it
/// (Show.demand.test.tsx `detail()`).
func demandDetail(_ change: (inout AnimeDetail) -> Void = { _ in }) -> AnimeDetail {
    with(FRIEREN_DETAIL) { show in
        show.episodes = show.episodes?.map { episode in
            var copy = episode
            copy.fetchable = episode.aired && episode.state != .ready
            return copy
        }
        change(&show)
    }
}

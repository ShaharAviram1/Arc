import ArcAPI
import ArcShared
import Foundation
import OpenAPIRuntime
import Testing
@testable import ArcHome

// From client/src/pages/Home.test.tsx — describe('Home — Arriving now (M22)')
// and describe('Home — my own failures') — client/src/lib/schedule.test.ts
// ('the Arriving now panel’s phases and refresh') and
// client/src/lib/events.test.ts (parseEvent, staleKeys).

func arriving(
    _ anime: AnimeSummary = FRIEREN, id: Int = 9601, number: Int = 12, state: Schemas.EpisodeState = .downloading,
    progress: Double? = 0.62, seeders: Int? = 12, demanded: Bool = false, kept: Bool = false
) -> ArrivingEntry {
    ArrivingEntry(anime: anime, demanded: demanded, episode: .init(id: id, number: number), kept: kept, progress: progress, seeders: seeders, state: state)
}

@Suite("Arriving now (Home.test.tsx, schedule.test.ts)")
struct ArrivingTests {
    let three = [
        arriving(demanded: true),
        arriving(APOTHECARY, id: 9602, number: 4, state: .preparing, progress: nil, seeders: nil, kept: true),
        arriving(KAIJU, id: 9603, number: 2, state: .searching, progress: nil, seeders: nil),
    ]

    @Test func drawsADownloadingRowWithItsShareSeedersAndABar() {
        let row = three[0]
        #expect(ArrivingRules.note(row) == "62% · 12 seeders")
        #expect(ArrivingRules.showsBar(row))
        #expect(ArrivingRules.barValue(row) == 0.62)
        #expect(ArrivingRules.chips(row) == [Chip(.demand, "On demand")])
    }

    @Test func drawsAPreparingRowWithNoNumberAndASearchingRowWithNoBar() {
        #expect(ArrivingRules.note(three[1]) == "Preparing")
        #expect(ArrivingRules.showsBar(three[1]))
        #expect(ArrivingRules.barValue(three[1]) == nil)
        #expect(ArrivingRules.chips(three[1]) == [Chip(.onDevice, "Kept")])

        #expect(ArrivingRules.note(three[2]) == "Searching")
        #expect(ArrivingRules.showsBar(three[2]) == false)
        #expect(ArrivingRules.chips(three[2]).isEmpty)
    }

    @Test func saysHowFarAPreparingStepHasGot() {
        let row = arriving(state: .preparing, progress: 0.4, seeders: nil)
        #expect(ArrivingRules.note(row) == "Preparing · 40%")
        #expect(ArrivingRules.barValue(row) == 0.4)
    }

    @Test func saysDownloadingWithNoShareAndOneSeeder() {
        #expect(ArrivingRules.note(arriving(progress: nil, seeders: 1)) == "Downloading · 1 seeder")
    }

    @Test func countsTheOpenDemandsAndKeepsAgainstTheirCaps() {
        #expect(ArrivingRules.counts(demand: .init(max: 3, open: 2), keep: .init(max: 5, open: 1)) == ["2 of 3 on demand", "1 of 5 kept"])
    }

    @Test func saysACountWithNoCapPlainlyAndLeavesOutACountOfNothing() {
        #expect(ArrivingRules.counts(demand: .init(max: 0, open: 2), keep: .init(max: 5, open: 0)) == ["2 on demand"])
        #expect(ArrivingRules.counts(demand: nil, keep: nil).isEmpty)
    }

    @Test func foldsTheEpisodeStatesIntoThreePhases() {
        #expect(ArrivingRules.phase(.wanted) == .searching)
        #expect(ArrivingRules.phase(.searching) == .searching)
        #expect(ArrivingRules.phase(.downloading) == .downloading)
        for state: Schemas.EpisodeState in [.downloaded, .matching, .matched, .preparing] {
            #expect(ArrivingRules.phase(state) == .preparing)
        }
        #expect(ArrivingRules.phase(.ready) == .searching)
    }

    @Test func asksAgainOnlyWhileABarIsMoving() {
        #expect(ArrivingRules.refreshInterval >= .seconds(15))
        #expect(ArrivingRules.hasMovingArrival(nil) == false)
        #expect(ArrivingRules.hasMovingArrival(HOME_PAGE) == false)
        #expect(ArrivingRules.hasMovingArrival(home { $0.arriving = [] }) == false)
        #expect(ArrivingRules.hasMovingArrival(home { $0.arriving = [arriving(state: .searching)] }) == false)
        #expect(ArrivingRules.hasMovingArrival(home { $0.arriving = [arriving(state: .searching), arriving(state: .downloading)] }))
        #expect(ArrivingRules.hasMovingArrival(home { $0.arriving = [arriving(state: .preparing)] }))
    }
}

func failure(
    key: String = "episode:9301:unavailable:2026-09-14T09:00:00+00:00", kind: Schemas.FailureKind = .episode,
    anime: AnimeSummary = FRIEREN, reason: String = "no release found; Arc retries daily",
    episodeNumber: Int? = 14, state: Schemas.EpisodeState? = .unavailable,
    field: String? = nil, old: OpenAPIValueContainer? = nil, new: OpenAPIValueContainer? = nil
) -> FailureEntry {
    FailureEntry(
        anime: anime, episode_id: episodeNumber.map { 9300 + $0 }, episode_number: episodeNumber, field: field, key: key,
        kind: kind, log_id: kind == .mal ? 88 : nil, new_value: new, old_value: old, reason: reason,
        since: date("2026-09-14T09:00:00Z"), state: state
    )
}

let MAL_FAILURE = failure(
    key: "mal:88", kind: .mal, anime: APOTHECARY, reason: "MAL said 500", episodeNumber: nil, state: nil,
    field: "progress", old: try! OpenAPIValueContainer(unvalidatedValue: 12), new: try! OpenAPIValueContainer(unvalidatedValue: 13)
)

@Suite("My own failures (Home.test.tsx)")
struct FailureTests {
    @Test func saysWhatStoppedAndWhereItCanBeFixed() {
        let download = failure()
        #expect(FailureRules.label(download) == "Download failed")
        #expect(FailureRules.subject(download) == "Frieren: Beyond Journey’s End · Episode 14")
        #expect(FailureRules.link(download) == .show(.show(animeID: FRIEREN.id, title: FRIEREN.title.preferred)))
        #expect(FailureRules.linkText(download) == "Show page")

        let prepare = failure(key: "episode:9302:failed", reason: "ffmpeg exited 1", episodeNumber: 15, state: .failed)
        #expect(FailureRules.label(prepare) == "Preparing failed")
        #expect(FailureRules.subject(prepare).hasSuffix("Episode 15"))

        #expect(FailureRules.label(MAL_FAILURE) == "MyAnimeList update failed")
        #expect(FailureRules.subject(MAL_FAILURE) == "The Apothecary Diaries · progress 12 → 13")
        #expect(FailureRules.link(MAL_FAILURE) == .web(path: "/mal"))
        #expect(FailureRules.linkText(MAL_FAILURE) == "Sync log")
    }

    @Test func namesTheFieldAloneWhenTheValueIsNotWorthPrinting() throws {
        let cleared = failure(kind: .mal, episodeNumber: nil, state: nil, field: "score", old: try OpenAPIValueContainer(unvalidatedValue: 7), new: nil)
        #expect(FailureRules.subject(cleared) == "Frieren: Beyond Journey’s End · score")
        let fromNothing = failure(kind: .mal, episodeNumber: nil, state: nil, field: "status", new: try OpenAPIValueContainer(unvalidatedValue: "watching"))
        #expect(FailureRules.subject(fromNothing) == "Frieren: Beyond Journey’s End · status — → watching")
        #expect(FailureRules.subject(failure(kind: .mal, episodeNumber: nil, state: nil)) == FRIEREN.title.preferred)
    }

    @Test func namesTheDismissButton() {
        #expect(FailureRules.dismissName(failure()) == "Dismiss Download failed: Frieren: Beyond Journey’s End · Episode 14")
    }
}

@MainActor
@Suite("Failure dismissals (Home.test.tsx)")
struct DismissalTests {
    func defaults() -> UserDefaults {
        let name = "arc.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func dismissesOneRowPerAccount() {
        let store = defaults()
        let mine = FailureDismissals(defaults: store, userID: 7)
        mine.remember(failure().key)
        #expect(mine.prune(live: [failure().key, MAL_FAILURE.key]) == [failure().key])
        // Another account on the same device starts from its own.
        #expect(FailureDismissals(defaults: store, userID: 8).prune(live: [failure().key]).isEmpty)
    }

    @Test func remembersTheDismissalAcrossALaunch() {
        let store = defaults()
        FailureDismissals(defaults: store, userID: 7).remember(failure().key)
        #expect(FailureDismissals(defaults: store, userID: 7).prune(live: [failure().key]) == [failure().key])
    }

    @Test func showsTheEpisodeAgainOnceItHasFailedAgainAndForgetsTheOldKey() {
        let store = defaults()
        let mine = FailureDismissals(defaults: store, userID: 7)
        mine.remember(failure().key)
        let today = failure(key: "episode:9301:unavailable:2026-09-15T09:00:00+00:00")
        #expect(mine.prune(live: [today.key]).isEmpty)
        #expect(mine.stored.isEmpty)
    }

    @Test func stillPrunesTheStoreWhenNothingIsBroken() {
        let store = defaults()
        let mine = FailureDismissals(defaults: store, userID: 7)
        mine.remember(failure().key)
        mine.remember(MAL_FAILURE.key)
        #expect(mine.prune(live: []).isEmpty)
        #expect(mine.stored.isEmpty)
    }
}

@Suite("Live events (events.test.ts)")
struct HomeEventsTests {
    func event(_ json: String) -> SSEEvent { SSEEvent(data: json) }

    @Test func makesHomeStaleOnAStateChange() {
        #expect(HomeEvents.makesHomeStale(event(#"{"kind":"episode_state","anime_id":11,"episode_id":5,"state":"ready","ts":"x"}"#)))
    }

    @Test func leavesHomeAloneWhenArtworkLandsOrForAnUnknownKind() {
        #expect(!HomeEvents.makesHomeStale(event(#"{"kind":"art","anime_id":11,"episode_id":null,"state":null}"#)))
        #expect(!HomeEvents.makesHomeStale(event(#"{"kind":"offline_copy","anime_id":11}"#)))
        #expect(!HomeEvents.makesHomeStale(event(#"{"kind":"something_new","anime_id":11}"#)))
    }

    @Test func dropsAnythingThatIsNotAnArcEvent() {
        #expect(!HomeEvents.makesHomeStale(event("not json")))
        #expect(!HomeEvents.makesHomeStale(event(#"{"kind":"episode_state"}"#)))
        #expect(!HomeEvents.makesHomeStale(event(#"{"anime_id":1}"#)))
        #expect(!HomeEvents.makesHomeStale(event("[1,2]")))
        #expect(!HomeEvents.makesHomeStale(event("42")))
        #expect(!HomeEvents.makesHomeStale(event(#"{"kind":"episode_state","anime_id":true}"#)))
    }
}

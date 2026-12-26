import ArcAPI
import ArcHome
import ArcShared
import Foundation
import Synchronization
import Testing
@testable import ArcShow

// The web Show page's rules, translated case by case. Each group names its
// web test file; a case keeps its web title where it has one. What the web
// tests check about markup (links, roles, tooltips) is checked here on the
// derived `ShowSections` the view draws from.

/// A source that answers one show and records every write it is asked for.
final class FixedSource: ShowSource {
    let answer: AnimeDetail
    private let recorded = Mutex<[ListChange]>([])

    init(_ answer: AnimeDetail) { self.answer = answer }

    var writes: [ListChange] { recorded.withLock { $0 } }

    func show(_ animeID: Int) async throws(APIError) -> AnimeDetail { answer }

    func write(_ change: ListChange, animeID: Int) async throws(APIError) -> ListEntryOut? {
        recorded.withLock { $0.append(change) }
        return nil
    }
}

@MainActor
func loaded(_ show: AnimeDetail, now: Date = MIDDAY, timeZone: TimeZone = BERLIN) async -> (ShowModel, ShowSections) {
    let model = ShowModel(animeID: show.id, source: FixedSource(show), now: { now }, timeZone: timeZone, locale: EN)
    await model.refresh()
    return (model, model.sections!)
}

@MainActor
func row(_ sections: ShowSections, _ number: Int) -> EpisodeRow {
    sections.episodes.first { $0.number == number }!
}

// MARK: client/src/pages/Show.test.tsx describe('Show')

@MainActor
@Suite("Show rules (Show.test.tsx)")
struct ShowPageRulesTests {
    @Test func rendersTheTitleMetaLineAndEveryEpisode() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.title == "Frieren: Beyond Journey’s End")
        #expect(sections.meta == "Madhouse · Fall 2023 · 28 episodes · 1 watched")
        #expect(sections.eyebrow == "TV · Finished")
        #expect(sections.altTitles == "Sousou no Frieren · 葬送のフリーレン")
        #expect(sections.episodes.count == 7)
    }

    @Test func rendersAShowWithNoRomajiTitle() async {
        let show = with(FRIEREN_DETAIL) {
            $0.title.romaji = nil
            $0.status = nil
        }
        let (_, sections) = await loaded(show)
        #expect(sections.altTitles == "葬送のフリーレン")
        #expect(sections.eyebrow == "TV")
    }

    @Test func offersTheFirstUnwatchedAiredEpisodeAsThePrimaryActionReadyOrNot() async {
        // Episode 1 is ready and watched; episode 2 has aired, is not watched
        // and is still being prepared: the header offers it.
        let (model, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.play?.label == "Play episode 2")
        #expect(sections.play?.needsFetching == true)
        #expect(model.pressHeroPlay() == PlayerTarget(episodeID: 9002, title: FRIEREN_DETAIL.title.preferred, number: 2))
    }

    @Test func fallsBackToTheFirstReadyEpisodeOnceEverythingAiredIsWatched() async {
        let show = with(FRIEREN_DETAIL) { $0.episodes = $0.episodes?.map { var e = $0; e.watched = true; return e } }
        let (_, sections) = await loaded(show)
        #expect(sections.play?.label == "Play episode 1")
        #expect(sections.play?.episodeID == 9001)
    }

    @Test func offersNothingToPlayWhenNothingHasAiredOrArrived() async {
        let show = with(FRIEREN_DETAIL) {
            $0.episodes = $0.episodes?.map { var e = $0; e.aired = false; e.watched = false; e.state = .not_wanted; return e }
        }
        let (model, sections) = await loaded(show)
        #expect(sections.play == nil)
        #expect(model.pressHeroPlay() == nil)
    }

    @Test func makesOnlyAReadyEpisodeRowALinkIntoThePlayer() async {
        // The fixture's not-ready rows are not `fetchable`: nothing to open.
        let (model, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.episodes.map(\.action) == [.play, nil, nil, nil, nil, nil, nil])
        #expect(row(sections, 1).spokenTitle == "1. The Journey’s End")
        #expect(model.pressPlay(episodeID: 9001) == PlayerTarget(episodeID: 9001, title: FRIEREN_DETAIL.title.preferred, number: 1))
        #expect(model.pressPlay(episodeID: 9002) == nil)
    }

    @Test func saysWhenAnUpcomingEpisodeLandsTodayInTheViewersOwnZone() async {
        // 20:00 in Berlin on the frozen day: still to come, still today.
        let show = withEpisode(2) { $0.air_at = iso("2026-09-12T18:00:00Z"); $0.aired = false }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 3).state.label == "Airs tonight")
        #expect(row(sections, 3).state.tone == .airing)
    }

    @Test func saysOnlyThatAnEpisodeFurtherOutHasNotAired() async {
        let show = withEpisode(2) { $0.air_at = iso("2026-09-13T18:00:00Z"); $0.aired = false }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 3).state.label == "Not yet aired")
        #expect(!sections.episodes.map(\.state.label).contains("Airs tonight"))
    }

    @Test func namesAnEpisodeThatHasNotAiredYetWhateverArcWantsOfIt() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(row(sections, 3).state == EpisodeStateLine(label: "Not yet aired", tone: .soon, percent: nil, progressLabel: ""))
    }

    @Test func callsAnEpisodeNobodyAskedForNotFetchedNotNotWanted() async {
        let show = withEpisode(2) { $0.aired = true; $0.air_at = iso("2023-10-13T14:00:00Z") }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 3).state.label == "Not fetched")
        #expect(row(sections, 3).state.tone == .soon)
        #expect(!sections.episodes.map(\.state.label).contains("Not wanted"))
    }

    @Test func carriesTheAirDateTheRuntimeTheResolutionAndTheGroupInTheRow() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(row(sections, 1).meta.hasSuffix("24 min · 1080p"))
        #expect(row(sections, 4).meta.hasSuffix("1080p · SubsPlease"))
        // The date is in the viewer's locale (ICU spells the month per
        // version), weekday first, with no time for a past episode.
        let date = row(sections, 1).meta.components(separatedBy: " · ")[0]
        #expect(date.hasPrefix("Fri"))
        #expect(date.contains("29") && date.contains("2023") && !date.contains(":"))
    }

    @Test func dropsTheGroupFromTheRowWhenTheParserDidNotFindOne() async {
        let show = withEpisode(3) { $0.release?.group = nil }
        let (_, sections) = await loaded(show)
        #expect(!sections.episodes.contains { $0.meta.contains("SubsPlease") })
    }

    @Test func prefersWhatTheTranscodeProducedOverWhatTheReleaseClaimed() async {
        var release = CHOSEN_RELEASE
        release.resolution = "720p"
        let show = withEpisode(0) { $0.release = release }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 1).meta.hasSuffix("24 min · 1080p · SubsPlease"))
        #expect(!row(sections, 1).meta.contains("720p"))
    }

    @Test func showsHowFarADownloadingEpisodeHasGotAsABarAndAsText() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        let downloading = row(sections, 4).state
        #expect(downloading.percent == 42)
        #expect(downloading.progressLabel == "Acquisition progress")
        #expect(downloading.label == "Downloading 42%")
        // Only work in flight gets a bar: searching and wanted are a word.
        #expect(sections.episodes.compactMap(\.state.percent).count == 2)
    }

    @Test func saysWhenAnEpisodeIsBeingServedOutOfAPack() async {
        let show = withEpisode(3) { $0.release = BATCH_RELEASE; $0.download_progress = 0.3 }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 4).meta.hasSuffix("1080p · Judas · from a batch"))
        #expect(row(sections, 4).state.label == "Downloading 30%")
    }

    @Test func saysNothingAboutABatchForAnOrdinaryRelease() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(!sections.episodes.contains { $0.meta.contains("from a batch") })
    }

    @Test func showsHowFarATranscodeHasGotOnTheSameBar() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(row(sections, 2).state == EpisodeStateLine(label: "Preparing 30%", tone: .arriving, percent: 30, progressLabel: "Preparing"))
    }

    @Test func saysWhyATranscodeFailed() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(row(sections, 7).problem == EpisodeProblem(label: "Failed", reason: FAILURE_REASON))
        #expect(row(sections, 7).state.label == "Failed")
    }

    @Test func readsDownloadedAndMatchingAsComplete() async {
        let show = withEpisode(0) { $0.state = .matching; $0.download_progress = nil }
        let (_, sections) = await loaded(show)
        #expect(sections.episodes.compactMap(\.state.percent) == [100, 30, 42])
        #expect(row(sections, 1).state.label == "Matching 100%")
        let downloaded = withEpisode(0) { $0.state = .downloaded }
        #expect(ShowEpisodeRules.percent(downloaded.episodes![0]) == 100)
    }

    @Test func saysWhatTheLastSearchAskedAndWhenTheNextOneRuns() async {
        // Berlin is the zone here, so 21:26 UTC is 23:26 to the viewer.
        let show = withEpisode(5) {
            $0.search = Schemas.SearchOut(at: iso("2026-09-12T09:26:00Z"), forms: 6, next_at: iso("2026-09-12T21:26:00Z"), results: 0)
        }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 6).state.label == "Searching · 6 forms, 0 results · next try 23:26")
    }

    @Test func saysTheDayTooWhenTheNextSearchIsNotToday() {
        let episode = with(FRIEREN_DETAIL) { _ in }.episodes![5]
        var searching = episode
        searching.search = Schemas.SearchOut(at: MIDDAY, forms: 1, next_at: iso("2026-09-13T08:05:00Z"), results: 1)
        let line = ShowEpisodeRules.searchSummary(searching, now: MIDDAY, timeZone: BERLIN, locale: EN) ?? ""
        #expect(line.hasPrefix("1 form, 1 result · next try 13 Sep"))
        #expect(line.hasSuffix(", 10:05"))
    }

    @Test func leavesAnUnavailableRowItsReasonRatherThanASearchSummary() async {
        let show = withEpisode(4) {
            $0.search = Schemas.SearchOut(at: iso("2026-09-12T09:26:00Z"), forms: 10, next_at: nil, results: 3)
        }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 5).state.label == "Unavailable")
        #expect(!sections.episodes.contains { $0.state.label.contains("10 forms") })
    }

    @Test func saysWhyAnUnavailableEpisodeIsNotComing() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(row(sections, 5).problem == EpisodeProblem(label: "Unavailable", reason: UNAVAILABLE_REASON))
    }

    @Test func showsScoreAndProgressOnlyOnceTheShowIsOnTheList() async {
        let (_, off) = await loaded(FRIEREN_DETAIL)
        #expect(off.watchedLine == nil)
        #expect(off.list.showsScore == false)
        #expect(off.list.status == nil)

        let (_, on) = await loaded(FRIEREN_DETAIL_ON_LIST)
        #expect(on.watchedLine == "Watched 4 / 28")
        #expect(on.list.showsScore)
        #expect(on.list.score == 9)
        #expect(on.list.status == .watching)
    }

    @Test func saysNothingAboutTheCatalogueSourceWhenAniListFilledTheRecord() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.fallbackNotice == nil)
        #expect(!sections.episodes.contains { $0.estimated })
    }

    @Test func flagsMalSourcedDataAndEveryEstimatedAirDate() async {
        let show = with(FRIEREN_DETAIL) {
            $0.anilist_id = nil
            $0.source = "mal"
            $0.episodes = $0.episodes?.map { var e = $0; e.air_at_estimated = true; return e }
        }
        let (_, sections) = await loaded(show)
        #expect(sections.fallbackNotice == "Catalogue data via MyAnimeList — AniList is unavailable. Air dates are estimated.")
        #expect(sections.episodes.filter(\.estimated).count == 7)
        #expect(ShowEpisodeRules.estimatedHint == "Estimated from the broadcast slot")
    }

    @Test func flagsARecordTheWeeklyOfflineImportFilled() async {
        let show = with(FRIEREN_DETAIL) {
            $0.anilist_id = nil
            $0.mal_id = nil
            $0.source = "offline"
            $0.episodes = $0.episodes?.map { var e = $0; e.air_at = nil; return e }
        }
        let (_, sections) = await loaded(show)
        #expect(sections.fallbackNotice == "Catalogue data from the weekly offline import — live sources are unavailable. Air dates unknown until a live source answers.")
        #expect(!sections.episodes.contains { $0.estimated })
        #expect(row(sections, 1).meta.hasPrefix("—"))
    }

    @Test func linksOutToBothCataloguesWhenItHasBothIds() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.links.map(\.label) == ["AniList", "MAL"])
        #expect(sections.links.map(\.url.absoluteString) == ["https://anilist.co/anime/154587", "https://myanimelist.net/anime/52991"])
    }

    @Test func omitsTheAniListLinkWhileTheShowHasNoAniListId() async {
        let (_, sections) = await loaded(with(FRIEREN_DETAIL) { $0.anilist_id = nil })
        #expect(sections.links.map(\.label) == ["MAL"])
    }

    @Test func offersTheFirstUnwatchedReadyEpisodeByTheNewFlag() async {
        let show = withEpisode(1) { $0.state = .ready }
        let (_, sections) = await loaded(show)
        #expect(sections.play?.label == "Play episode 2")
        #expect(sections.play?.needsFetching == false)
    }

    // describe('episode pictures (§5.8, owner 2026-09-17)')

    @Test func drawsTheEpisodesOwnStillThenTheBackdropThenThePoster() async {
        let still = withEpisode(0) { $0.still_url = "https://image.tmdb.example/still.jpg" }
        #expect(row(await loaded(still).1, 1).art == .picture("https://image.tmdb.example/still.jpg"))
        let backdrop = with(FRIEREN_DETAIL) { $0.backdrop_url = "https://example.test/backdrop.jpg" }
        #expect(row(await loaded(backdrop).1, 1).art == .picture("https://example.test/backdrop.jpg"))
        #expect(row(await loaded(FRIEREN_DETAIL).1, 1).art == .poster("https://example.test/frieren-large.jpg"))
    }
}

// MARK: client/src/pages/Show.test.tsx describe('the MAL sync indicator (FR-M6)')

@MainActor
@Suite("MAL sync indicator (Show.test.tsx)")
struct MalSyncIndicatorTests {
    func withSync(_ sync: Schemas.MalSyncOut?) -> AnimeDetail {
        with(FRIEREN_DETAIL_ON_LIST) { $0.list_entry = listEntry(progress: 4, score: 9, sync: sync) }
    }

    @Test func rendersThePageWhenTheEntryCarriesNoSyncAtAll() async {
        let (_, sections) = await loaded(withSync(nil))
        #expect(sections.malSync == nil)
    }

    @Test func readsAsSyncedWhenTheLastWriteLanded() async {
        let (_, sections) = await loaded(withSync(.init(error: nil, last_write_at: iso("2026-09-07T08:00:00Z"), state: "synced")))
        #expect(sections.malSync?.text == "MAL: synced")
    }

    @Test func readsAsPendingWhileAWriteIsQueued() async {
        let (_, sections) = await loaded(withSync(.init(state: "pending")))
        #expect(sections.malSync?.text == "MAL: pending")
    }

    @Test func namesTheFailure() async {
        let (_, sections) = await loaded(withSync(.init(error: MAL_WRITE_ERROR, state: "failed")))
        #expect(sections.malSync == .failed("MAL: failed — \(MAL_WRITE_ERROR)"))
        let (_, bare) = await loaded(withSync(.init(error: "", state: "failed")))
        #expect(bare.malSync == .failed("MAL: failed"))
    }

    @Test func saysNothingAtAllWhenTheAccountIsNotLinked() async {
        let (_, sections) = await loaded(withSync(.init(state: "unlinked")))
        #expect(sections.watchedLine == "Watched 4 / 28")
        #expect(sections.malSync == nil)
    }
}

// MARK: Show.test.tsx describe('a dormant import (FR-A9)') and
// describe('waiting for a slot (FR-A10)')

@MainActor
@Suite("Dormant and waiting notes (Show.test.tsx)")
struct ListNotesTests {
    @Test func explainsWhyNothingIsBeingFetched() async {
        let dormant = with(FRIEREN_DETAIL_ON_LIST) { $0.list_entry = listEntry(progress: 4, score: 9, dormant: true) }
        let (_, sections) = await loaded(dormant)
        #expect(sections.dormantNote == "Imported from MyAnimeList — Arc fetches episodes once you touch the show here.")
    }

    @Test func saysNothingOnAnEntryTheViewerHasAlreadyTouched() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL_ON_LIST)
        #expect(sections.dormantNote == nil)
        #expect(sections.waitingNote == nil)
    }

    @Test func saysTheShowIsWaitingHowFullTheCapIsAndWhatHappensNext() async {
        let waiting = with(FRIEREN_DETAIL_ON_LIST) {
            $0.list_entry = listEntry(progress: 4, score: 9, waiting: true, reason: .slot, fetching: 5, cap: 5)
        }
        let (_, sections) = await loaded(waiting)
        #expect(sections.waitingNote == "Waiting for a slot — 5 of your 5 shows are fetching. Arc starts this one when one of them finishes.")
    }

    @Test func doesNotPromiseAFinishingShowWillStartItWhilePaused() async {
        let paused = with(FRIEREN_DETAIL_ON_LIST) { $0.list_entry = listEntry(waiting: true, reason: .paused) }
        let (_, sections) = await loaded(paused)
        #expect(sections.waitingNote == "Waiting — acquisition is paused on this server, so nothing new is being fetched.")
    }

    @Test func namesTheFreeSpaceHoldInstead() async {
        let held = with(FRIEREN_DETAIL_ON_LIST) { $0.list_entry = listEntry(waiting: true, reason: .held) }
        let (_, sections) = await loaded(held)
        #expect(sections.waitingNote == "Waiting — acquisition is holding: the server is low on free space. It starts again on its own once room is freed.")
    }
}

// MARK: Show.test.tsx describe('the M22 episode card (T8)')

@MainActor
@Suite("Episode card (Show.test.tsx)")
struct EpisodeCardTests {
    @Test func listsTheRowsInEpisodeOrder() async {
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.episodes.map(\.spokenTitle) == [
            "1. The Journey’s End", "2. Episode 2", "3. Killing Magic", "4. The Land Where Souls Rest",
            "5. Episode 5", "6. Episode 6", "7. Episode 7",
        ])
        #expect(sections.episodes.map(\.numberText) == ["01", "02", "03", "04", "05", "06", "07"])
    }

    @Test func saysEachStateInAChipOfItsOwnToneWithWords() async {
        // 1 ready and watched, 2 preparing, 3 not aired, 4 downloading,
        // 5 unavailable, 6 searching, 7 failed.
        let (_, sections) = await loaded(FRIEREN_DETAIL)
        #expect(sections.episodes.map(\.state.tone) == [.watched, .arriving, .soon, .arriving, .failed, .soon, .failed])
        #expect(row(sections, 2).state.label == "Preparing 30%")
        #expect(row(sections, 3).state.label == "Not yet aired")
    }

    @Test func readsAReadyRowTealWhileItIsAnOfferQuietOnceItIsWatched() async {
        let show = withEpisode(1) { $0.state = .ready; $0.prepare_progress = nil }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 1).state == EpisodeStateLine(label: "Ready to play", tone: .watched, percent: nil, progressLabel: ""))
        #expect(row(sections, 2).state == EpisodeStateLine(label: "Ready to play", tone: .ready, percent: nil, progressLabel: ""))
    }

    @Test func putsADemandedRowInTheDemandChipBesideItsState() async {
        let show = withEpisode(3) { $0.demanded = true; $0.fetchable = true }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 4).demand == ShowChip(.demand, "Fetching on request"))
        #expect(row(sections, 4).state.label == "Downloading 42%")
    }

    @Test func aTripOnlyEpisodeSaysItWillNotStream() async {
        // Show.tsx tripEpisodeState's last branch (FR-A12, M19).
        let show = withEpisode(5) { $0.trip_only = true }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 6).state.label == "Not prepared for streaming")
    }
}

// MARK: client/src/pages/Show.demand.test.tsx

@MainActor
@Suite("Play any aired episode (Show.demand.test.tsx)")
struct PlayOnDemandTests {
    @Test func airedNotReadyRowIsATargetWithTheHint() async {
        let (model, sections) = await loaded(demandDetail())
        #expect(row(sections, 4).action == .fetchAndPlay)
        #expect(ShowEpisodeRules.playOnDemandHint == "Arc fetches it now; it plays as it downloads, or when the file is complete for a season pack.")
        #expect(model.pressPlay(episodeID: 9004) == PlayerTarget(episodeID: 9004, title: FRIEREN_DETAIL.title.preferred, number: 4))
    }

    @Test func unAiredRowIsInert() async {
        let (model, sections) = await loaded(demandDetail())
        #expect(row(sections, 3).action == nil)
        #expect(model.pressPlay(episodeID: 9003) == nil)
    }

    @Test func aReadyDemandedRowSaysRequested() async {
        let show = demandDetail { $0.episodes![0].demanded = true }
        let (_, sections) = await loaded(show)
        #expect(row(sections, 1).demand == ShowChip(.demand, "Requested"))
    }

    @Test func aPageRefusalIsSaidAndDoesNotNavigate() async {
        let open = [OpenDemand(anime_id: 77, episode_id: 7001, number: 3, title: "Dungeon Meshi")]
        let show = demandDetail {
            $0.demand = Schemas.ShowDemandOut(max: 1, open: open, refusal: .init(code: "demand_cap", message: "You already have 1 episode on request."))
        }
        let (model, _) = await loaded(show)
        #expect(model.pressPlay(episodeID: 9004) == nil)
        #expect(model.sections?.episodes.first { $0.id == 9004 }?.blocked == true)
        let refusal = model.sections?.episodes.first { $0.id == 9004 }?.refusal
        #expect(refusal == Refusal(message: "You already have 1 episode on request.", openDemands: open))
    }

    @Test func theCapDoesNotStopARowThatIsAlreadyDemanded() async {
        let show = demandDetail {
            $0.demand = Schemas.ShowDemandOut(max: 1, open: [], refusal: .init(code: "demand_cap", message: "You already have 1 episode on request."))
            $0.episodes![3].demanded = true
        }
        let (model, sections) = await loaded(show)
        #expect(row(sections, 4).blocked == false)
        #expect(row(sections, 4).player == PlayerTarget(episodeID: 9004, title: FRIEREN_DETAIL.title.preferred, number: 4))
        #expect(model.pressPlay(episodeID: 9004) == PlayerTarget(episodeID: 9004, title: FRIEREN_DETAIL.title.preferred, number: 4))
    }

    @Test func pausedAndHeldOnlyStopARowThatStillHasToBeFetched() async {
        let show = demandDetail {
            $0.demand = Schemas.ShowDemandOut(max: 3, open: [], refusal: .init(code: "acquisition_paused", message: "Acquisition is paused."))
        }
        let (model, _) = await loaded(show)
        // 9004 is downloading: nothing left to fetch, so the press goes through.
        #expect(model.pressPlay(episodeID: 9004) != nil)
        // 9006 is searching: it would still have to be fetched.
        #expect(model.pressPlay(episodeID: 9006) == nil)
        #expect(model.sections?.episodes.first { $0.id == 9006 }?.refusal?.openDemands == [])
    }

    @Test func aReadyRowPlaysAsBefore() async {
        let show = demandDetail {
            $0.demand = Schemas.ShowDemandOut(max: 1, open: [], refusal: .init(code: "demand_cap", message: "cap"))
        }
        let (model, sections) = await loaded(show)
        #expect(row(sections, 1).action == .play)
        #expect(model.pressPlay(episodeID: 9001) == PlayerTarget(episodeID: 9001, title: FRIEREN_DETAIL.title.preferred, number: 1))
    }

    @Test func theHeaderOffersANotReadyFirstUnwatchedEpisodeAndSaysARefusal() async {
        let (model, _) = await loaded(demandDetail())
        #expect(model.pressHeroPlay() == PlayerTarget(episodeID: 9002, title: FRIEREN_DETAIL.title.preferred, number: 2))

        let capped = demandDetail {
            $0.demand = Schemas.ShowDemandOut(max: 1, open: [], refusal: .init(code: "demand_cap", message: "cap"))
        }
        let (refusing, cappedSections) = await loaded(capped)
        #expect(cappedSections.play?.blocked == true)
        #expect(refusing.pressHeroPlay() == nil)
        #expect(refusing.sections?.playRefusal?.message == "cap")
    }

    @Test func rewatchShowsPositionTotalAndThatTheListIsLeftAlone() async {
        let show = demandDetail {
            $0.rewatch = Schemas.RewatchOut(finished_in_pass: 3, position: 3, started_at: iso("2026-11-04T09:00:00Z"), total: 28)
        }
        let (_, sections) = await loaded(show)
        #expect(sections.rewatchBadge == "Rewatching · ep 3 / 28")
        #expect(sections.rewatchNote == "Your list and MyAnimeList are left as they are.")
        let (_, none) = await loaded(demandDetail())
        #expect(none.rewatchBadge == nil)
        #expect(none.rewatchNote == nil)
    }
}

@Suite("Synopsis fold")
struct SynopsisFoldTests {
    @Test func offersTheToggleOnlyWhenTheClampHidesText() {
        // Four lines of 20 pt: a synopsis that fits shows no toggle.
        #expect(!SynopsisFold.needsToggle(fullHeight: 60, clampedHeight: 60))
        #expect(!SynopsisFold.needsToggle(fullHeight: 80.4, clampedHeight: 80))
        #expect(SynopsisFold.needsToggle(fullHeight: 100, clampedHeight: 80))
        #expect(SynopsisFold.collapsedLines == 4)
        #expect(SynopsisFold.altTitleLines == 2)
    }

    @Test func saysWhatTheToggleDoes() {
        #expect(SynopsisFold.toggleTitle(expanded: false) == "More")
        #expect(SynopsisFold.toggleTitle(expanded: true) == "Less")
        #expect(SynopsisFold.toggleAccessibilityLabel(expanded: false) == "Show the whole synopsis")
        #expect(SynopsisFold.toggleAccessibilityLabel(expanded: true) == "Show less of the synopsis")
    }

    @Test func theLongPreviewKeepsItsWholeSynopsis() async throws {
        let show = try await PreviewShowSource(.long).show(13)
        let synopsis = try #require(show.synopsis)
        #expect(synopsis.hasPrefix("Momo Ayase"))
        #expect(synopsis.hasSuffix("(Source: MAL Rewrite)"))
        #expect(ShowHeaderRules.altTitles(show).contains(" · "))
    }
}

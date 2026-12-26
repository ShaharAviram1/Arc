import ArcAPI
import ArcShared
import Foundation
import Testing
@testable import ArcHome

// From client/src/pages/Home.test.tsx, describe('Home shelves') and
// describe('the episode card’s art'); the rules live in
// client/src/pages/home/episodes.ts and EpisodeCards.tsx.

@Suite("Home shelves (Home.test.tsx)")
struct ShelvesTests {
    @Test func opensWithWhatTheViewerStoppedInTheMiddleOf() throws {
        let tiles = EpisodeRules.continueWatching(HOME_PAGE_CONTINUE)
        #expect(tiles.count == 1)
        let tile = try #require(tiles.first)
        #expect(EpisodeRules.playName(tile) == "Resume \(FRIEREN.title.preferred) episode 5")
        #expect(tile.player == PlayerTarget(episodeID: 9201, title: FRIEREN.title.preferred, number: 5))
        #expect(EpisodeRules.tileLine(tile) == "Episode 5 · 11 min left")
        // 754 s into 1436: the bar says 53 %.
        let fraction = try #require(EpisodeRules.fractionWatched(tile))
        #expect(Int((fraction * 100).rounded()) == 53)
        // No still and a banner of unknown shape: the poster treatment.
        #expect(ArtRules.episodeCardArt(tile) == .poster(FRIEREN.cover_large_url))
    }

    @Test func saysWhatItCanWhenNothingRecordedTheLength() throws {
        var entry = CONTINUE_FRIEREN
        entry.duration_s = nil
        let tile = try #require(EpisodeRules.continueWatching(home { $0.continue_watching = [entry] }).first)
        #expect(EpisodeRules.tileLine(tile) == "Episode 5 · In progress")
        #expect(EpisodeRules.fractionWatched(tile) == nil)
    }

    @Test func saysWhenTheOnlyCopyIsTheTripCopyOnThisDevice() throws {
        var entry = CONTINUE_FRIEREN
        entry.episode.state = .not_wanted
        entry.episode.rendition = nil
        entry.on_device = true
        let tile = try #require(EpisodeRules.continueWatching(home { $0.continue_watching = [entry] }).first)
        #expect(EpisodeRules.tileLine(tile) == "Episode 5 · 11 min left · On this device")
        #expect(tile.player == PlayerTarget(episodeID: 9201, title: FRIEREN.title.preferred, number: 5))
        #expect(EpisodeRules.needsDemand(tile) == false)
    }

    @Test func rendersTheReadyShelfTheServerDecides() throws {
        let page = home {
            $0.continue_watching = [CONTINUE_FRIEREN]
            $0.ready_to_watch = [.init(anime: APOTHECARY, episode: readyEpisode(id: 9302, number: 2))]
        }
        let ready = EpisodeRules.readyToWatch(page)
        #expect(ready.count == 1)
        let card = try #require(ready.first)
        #expect(EpisodeRules.playName(card) == "Play \(APOTHECARY.title.preferred) episode 2")
        // "Play", not "Resume": no position, no clock, no bar.
        #expect(EpisodeRules.tileLine(card) == "Episode 2")
        #expect(EpisodeRules.fractionWatched(card) == nil)
        // A 2:3 poster card: the key visual (none here: the placeholder), never the still.
        #expect(ArtRules.keyVisual(card.anime) == nil)
        #expect(EpisodeRules.continueWatching(page).count == 1)
    }

    @Test func labelsTheTilesOfAShowInAnOpenRewatchPass() throws {
        var resumed = CONTINUE_FRIEREN
        resumed.in_rewatch = true
        let page = home {
            $0.continue_watching = [resumed]
            $0.ready_to_watch = [
                .init(anime: FRIEREN, episode: readyEpisode(id: 9303, number: 6), in_rewatch: true),
                .init(anime: APOTHECARY, episode: readyEpisode(id: 9302, number: 2)),
            ]
        }
        let tile = try #require(EpisodeRules.continueWatching(page).first)
        #expect(tile.inRewatch)
        #expect(EpisodeRules.tileLine(tile) == "Episode 5 · 11 min left")
        #expect(EpisodeRules.playName(tile) == "Resume \(FRIEREN.title.preferred) episode 5")

        let ready = EpisodeRules.readyToWatch(page)
        #expect(HeroRules.readyBadge(ready[0], fresh: false) == Chip(.amber, "Rewatch"))
        // A row from a server that never sent the field.
        #expect(ready[1].inRewatch == false)
        #expect(HeroRules.readyBadge(ready[1], fresh: false) == Chip(.dark, "E2"))
        #expect(HeroRules.readyBadge(ready[1], fresh: true) == Chip(.accent, "E2 new"))
    }

    @Test func showsNoRewatchLabelWhenThePassIsNotOpen() throws {
        var entry = CONTINUE_FRIEREN
        entry.in_rewatch = false
        let tile = try #require(EpisodeRules.continueWatching(home { $0.continue_watching = [entry] }).first)
        #expect(tile.inRewatch == false)
    }

    @Test func noLongerBuildsReadyOutOfThisWeeksEpisodes() {
        let page = home { $0.new_this_week = [.init(anime: FRIEREN, episode: readyEpisode(id: 9401, number: 8))] }
        #expect(EpisodeRules.readyToWatch(page).isEmpty)
    }

    @Test func offersAReadyEpisodeOfAShowThatStoppedAiringWeeksAgo() throws {
        let page = home { $0.ready_to_watch = [.init(anime: FRIEREN, episode: readyEpisode())] }
        let ready = EpisodeRules.readyToWatch(page)
        #expect(ready.count == 1)
        #expect(EpisodeRules.playName(try #require(ready.first)) == "Play \(FRIEREN.title.preferred) episode 7")
        #expect(EpisodeRules.continueWatching(page).isEmpty)
        #expect(ready.first?.player == PlayerTarget(episodeID: 9301, title: FRIEREN.title.preferred, number: 7))
    }

    @Test func cutsEachShelfAtEight() {
        let entries = (1...10).map { Schemas.NewEpisodeEntry(anime: FRIEREN, episode: readyEpisode(id: $0, number: $0)) }
        #expect(EpisodeRules.readyToWatch(home { $0.ready_to_watch = entries }).count == 8)
    }

    @Test func saysTheLengthInWholeMinutes() throws {
        var entry = CONTINUE_FRIEREN
        entry.duration_s = nil
        entry.episode.rendition = .init(duration: 1436, height: 1080)
        let tile = try #require(EpisodeRules.continueWatching(home { $0.continue_watching = [entry] }).first)
        #expect(EpisodeRules.lengthText(tile) == "24 min")
        // The rendition's length is the episode's own, not how far in.
        #expect(EpisodeRules.minutesLeft(tile) == nil)
    }
}

@Suite("The episode card’s art (Home.test.tsx)")
struct EpisodeArtTests {
    func card(_ change: (inout Schemas.ContinueWatchingEntry) -> Void = { _ in }) -> EpisodeItem {
        var entry = CONTINUE_FRIEREN
        change(&entry)
        return EpisodeRules.continueWatching(home { $0.continue_watching = [entry] })[0]
    }

    @Test func showsTheEpisodesOwnStillWhenThereIsOne() {
        let item = card { $0.episode.still_url = "https://example.test/still-5.jpg" }
        #expect(ArtRules.episodeCardArt(item) == .picture("https://example.test/still-5.jpg"))
    }

    @Test func framesThePosterRatherThanZoomingIntoAWideBanner() {
        #expect(ArtRules.episodeCardArt(card(), bannerAspect: 1900.0 / 400.0) == .poster(FRIEREN.cover_large_url))
    }

    @Test func fillsTheCardWithABannerThatIs16By9() {
        #expect(ArtRules.episodeCardArt(card(), bannerAspect: 1920.0 / 1080.0) == .picture(FRIEREN.banner_url!))
    }

    @Test func drawsABackdropAtOnce() {
        let backdrop = "https://example.test/frieren-backdrop.jpg"
        let item = card { $0.anime.backdrop_url = backdrop }
        #expect(ArtRules.episodeCardArt(item) == .picture(backdrop))
    }
}

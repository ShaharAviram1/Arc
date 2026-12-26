import ArcAPI
import ArcShared
import Foundation
import Testing
@testable import ArcHome

// From client/src/pages/Home.test.tsx: describe('Home hero') (the season
// recommendations), describe('Home — the next-episode hero (M22)') and the
// Catch up / Picked for you cases of describe('Home shelves').

@Suite("Season recommendations (Home.test.tsx, 'Home hero')")
struct SeasonHeroTests {
    @Test func leadsWithTheRunsInSeasonPicksThenRanksTheSeasonByGenreOverlap() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(HALF_MATCH, KAIJU), recs: recsWith(SEASON_PICK, OLD_PICK), list: MY_LIST)
        // The pick for a 2023 show is out: wrong season.
        #expect(titles(shows) == [SEASON_PICK, KAIJU, HALF_MATCH].map(\.title.preferred))
    }

    @Test func stillRanksTheSeasonsFinishedShows() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(HALF_MATCH, ended: [KAIJU]), recs: recsWith(SEASON_PICK), list: MY_LIST)
        #expect(titles(shows) == [SEASON_PICK, KAIJU, HALF_MATCH].map(\.title.preferred))
    }

    @Test func stillOffersTheSeasonWhenItsRowsHaveNoGenresYet() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(VIA_MAL, VIA_MAL_OTHER), recs: recsWith(SEASON_PICK), list: MY_LIST)
        #expect(titles(shows) == [SEASON_PICK, VIA_MAL_OTHER, VIA_MAL].map(\.title.preferred))
    }

    @Test func ranksTheSeasonByPopularityUnderGenreOverlapWithNullsLast() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(MIDDLING, UNRANKED, CROWD_FAVOURITE, KAIJU), recs: nil, list: MY_LIST)
        #expect(titles(shows) == [KAIJU, CROWD_FAVOURITE, MIDDLING, UNRANKED].map(\.title.preferred))
    }

    @Test func neverGivesTheRunMoreThanTwoOfTheSixSlides() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(KAIJU), recs: recsWith(SEASON_PICK, PICK_TWO, PICK_THREE), list: MY_LIST)
        #expect(titles(shows) == [SEASON_PICK, PICK_TWO, KAIJU].map(\.title.preferred))
    }

    @Test func fallsBackToTheSeasonWhenTheListHasNoGenres() {
        let shows = SeasonPicks.seasonRecommendations(schedule: seasonSchedule(HALF_MATCH, KAIJU), recs: nil, list: [])
        // The one with a banner leads.
        #expect(titles(shows) == [KAIJU, HALF_MATCH].map(\.title.preferred))
    }

    @Test func leavesOutShowsTheViewerAlreadyFollows() {
        let followed = with(KAIJU) { $0.list_status = .watching }
        let shows = SeasonPicks.seasonRecommendations(schedule: seasonSchedule(followed, HALF_MATCH), recs: nil, list: [])
        #expect(titles(shows) == [HALF_MATCH.title.preferred])
    }

    @Test func offersNothingWhenTheSeasonOffersNone() {
        #expect(SeasonPicks.seasonRecommendations(schedule: emptySchedule(), recs: nil, list: []).isEmpty)
        #expect(SeasonPicks.seasonRecommendations(schedule: nil, recs: recsWith(SEASON_PICK), list: []).isEmpty)
    }

    @Test func takesOnlyBannerShowsOnceThereAreThree() {
        let shows = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(HALF_MATCH, KAIJU, PICK_TWO, PICK_THREE), recs: nil, list: [])
        #expect(Set(titles(shows)) == Set([KAIJU, PICK_TWO, PICK_THREE].map(\.title.preferred)))
    }

    @Test func saysWhatTheShowIsInOneLine() {
        #expect(SeasonPicks.recommendationMeta(KAIJU) == "Bones · Fall 2026 · 12 episodes · Adventure, Fantasy, Romance")
        // Whatever the catalogue does not know is dropped, not left blank.
        let bare = with(KAIJU) { $0.studio = nil; $0.episodes = nil; $0.genres = []; $0.season = "AUTUMN" }
        #expect(SeasonPicks.recommendationMeta(bare) == "2026")
        #expect(SeasonPicks.recommendationMeta(with(bare) { $0.season_year = nil }) == "")
    }

    @Test func weighsTheListByScoreAndLeavesDroppedShowsOut() {
        let list = [
            ListRow(anime: FRIEREN, entry: listEntry(score: 9)),
            ListRow(anime: with(APOTHECARY) { $0.genres = ["Mystery", "Romance"] }, entry: listEntry(161645, score: nil)),
            ListRow(anime: with(KAIJU) { $0.genres = ["Horror"] }, entry: listEntry(700001, status: .dropped, score: 10)),
        ]
        #expect(SeasonPicks.topGenres(list) == ["Adventure", "Drama", "Fantasy"])
    }
}

@Suite("Next-episode hero (Home.test.tsx, M22)")
struct NextHeroTests {
    /// THREE_TO_WATCH: one started episode and two ready ones.
    var three: HomePage {
        var started = CONTINUE_FRIEREN
        started.episode.title = "A Real Hero"
        started.episode.rendition = .init(audio_lang: "ja", duration: 1436, height: 1080, subtitle_lang: "en", width: 1920)
        return home {
            $0.continue_watching = [started]
            $0.ready_to_watch = [
                .init(anime: APOTHECARY, episode: readyEpisode(id: 9302, number: 2, title: "Chilling Rumour")),
                .init(anime: KAIJU, episode: readyEpisode(id: 9303, number: 1, still: nil)),
            ]
        }
    }

    func items(_ page: HomePage) -> [EpisodeItem] {
        HeroRules.nextItems(started: EpisodeRules.continueWatching(page), ready: EpisodeRules.readyToWatch(page))
    }

    @Test func opensOnTheFirstEpisodeToResumeWithItsChips() throws {
        let item = try #require(items(three).first)
        #expect(item.anime.title.preferred == FRIEREN.title.preferred)
        #expect(HeroRules.kicker(item) == "Pick up where you stopped")
        #expect(item.episode.title == "A Real Hero")
        #expect(HeroRules.scoreText(item.anime) == "9.2")
        #expect(EpisodeRules.lengthText(item) == "24 min")
        #expect(HeroRules.stateChip(item, arriving: false) == Chip(.ready, "Ready in 1080p"))
        #expect(HeroRules.playLabel(item) == "Resume episode 5")
        #expect(item.player == PlayerTarget(episodeID: 9201, title: FRIEREN.title.preferred, number: 5))
        #expect(item.showRoute == .show(animeID: FRIEREN.id, title: FRIEREN.title.preferred))
    }

    @Test func listsEveryCandidateInTheStrip() {
        let strip = items(three)
        #expect(strip.map { "\($0.anime.title.preferred), episode \($0.episode.number)" } == [
            "\(FRIEREN.title.preferred), episode 5",
            "\(APOTHECARY.title.preferred), episode 2",
            "\(KAIJU.title.preferred), episode 1",
        ])
        #expect(HeroRules.kicker(strip[1]) == "Next up for you")
        #expect(HeroRules.playLabel(strip[1]) == "Play episode 2")
        #expect(strip[1].player == PlayerTarget(episodeID: 9302, title: APOTHECARY.title.preferred, number: 2))
    }

    @Test func takesEachEpisodeOnceAndAtMostFour() {
        let page = home {
            $0.continue_watching = [CONTINUE_FRIEREN]
            $0.ready_to_watch = [.init(anime: FRIEREN, episode: episode(id: 9201, number: 5))]
                + (1...5).map { .init(anime: APOTHECARY, episode: readyEpisode(id: 9400 + $0, number: $0)) }
        }
        let strip = items(page)
        #expect(strip.map(\.id) == [9201, 9401, 9402, 9403])
    }

    @Test func drawsNoStripForASingleCandidate() {
        #expect(items(HOME_PAGE_CONTINUE).count == 1)
    }

    @Test func saysANotReadyEpisodeIsFetchedWhenYouPressPlay() throws {
        var gone = CONTINUE_FRIEREN
        gone.episode.state = .not_wanted
        let item = try #require(items(home { $0.continue_watching = [gone] }).first)
        #expect(HeroRules.stateChip(item, arriving: false) == Chip(.soon, "Fetched when you press play"))
        #expect(HeroRules.stateChip(item, arriving: true) == Chip(.arriving, "Arriving"))
        #expect(EpisodeRules.needsDemand(item))
        // The route is the same either way: the player, which only fetches on its own Play press.
        #expect(item.player == PlayerTarget(episodeID: 9201, title: FRIEREN.title.preferred, number: 5))
    }

    @Test func saysARewatchAndATripCopy() throws {
        var started = CONTINUE_FRIEREN
        started.in_rewatch = true
        started.on_device = true
        let item = try #require(items(home { $0.continue_watching = [started] }).first)
        #expect(HeroRules.kicker(item) == "Rewatch in progress")
        #expect(HeroRules.stateChip(item, arriving: false) == Chip(.onDevice, "On this device"))
    }

    @Test func hasNoScoreWhenNobodyRatedIt() {
        #expect(HeroRules.scoreText(with(FRIEREN) { $0.average_score = nil }) == nil)
        #expect(HeroRules.scoreText(with(FRIEREN) { $0.average_score = 0 }) == nil)
    }

    @Test func fillsTheFrameWithTheBackdropThenTheStill() {
        let backdrop = with(FRIEREN) { $0.backdrop_url = "https://example.test/b.jpg" }
        let item = EpisodeItem(anime: backdrop, episode: readyEpisode(), position: nil, duration: nil)
        #expect(ArtRules.heroPicture(item) == .picture("https://example.test/b.jpg"))
        let still = EpisodeItem(anime: FRIEREN, episode: readyEpisode(), position: nil, duration: nil)
        #expect(ArtRules.heroPicture(still) == .picture("https://example.test/still-7.jpg"))
        let bare = EpisodeItem(anime: FRIEREN, episode: readyEpisode(still: nil), position: nil, duration: nil)
        #expect(ArtRules.heroPicture(bare) == .poster(FRIEREN.cover_large_url))
        #expect(ArtRules.heroPicture(bare, bannerAspect: 2.0) == .picture(FRIEREN.banner_url!))
    }

    @Test func movesTheSeasonRecommendationsToPickedForYouAheadOfTheRunsPicks() {
        let season = SeasonPicks.seasonRecommendations(
            schedule: seasonSchedule(KAIJU), recs: recsWith(SEASON_PICK, OLD_PICK), list: MY_LIST)
        let picks = SeasonPicks.pickedForYou(season: season, picks: [SEASON_PICK, OLD_PICK], seasonIsHero: false)
        #expect(picks.shows.map(\.id) == [SEASON_PICK.id, KAIJU.id, OLD_PICK.id])
        #expect(picks.fromSeason)
        #expect(SeasonPicks.picksLede(fromSeason: true).hasPrefix("Shows of this season"))

        // When the season is the hero, the rail carries only what the hero does not.
        let asHero = SeasonPicks.pickedForYou(season: season, picks: [SEASON_PICK, OLD_PICK], seasonIsHero: true)
        #expect(asHero.shows.map(\.id) == [OLD_PICK.id])
        #expect(asHero.fromSeason == false)
        #expect(SeasonPicks.picksLede(fromSeason: false) == "From your latest recommendation run.")
    }
}

@Suite("Catch up (Home.test.tsx)")
struct CatchUpTests {
    @Test func countsWhatHasPiledUpInProse() {
        #expect(SeasonPicks.behindMeta(BEHIND_FRIEREN) == "Fall 2023 · 4 episodes behind")
        var one = BEHIND_FRIEREN
        one.behind = 1
        one.anime.season = nil
        #expect(SeasonPicks.behindMeta(one) == "TV · 1 episode behind")
    }

    @Test func pickMetaSaysSeasonAndFormat() {
        #expect(SeasonPicks.pickMeta(FRIEREN) == "Fall 2023 · TV")
        #expect(SeasonPicks.pickMeta(with(FRIEREN) { $0.format = nil; $0.season_year = nil }) == "")
    }
}

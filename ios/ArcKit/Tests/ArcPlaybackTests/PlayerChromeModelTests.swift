import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// The player model's chrome (M23 T6b): subtitles and CC, Skip 1:25, speed,
// the end card and its countdown to the next episode, against the stub
// server and the asynchronous fake engine. Web cases translated from
// client/src/pages/Player.chrome.test.tsx ("the end card's countdown",
// "Skip 1:25", "the speed menu") are named per group.

// MARK: Fixtures (the server's own answers, with the neighbour changed)

private let nextDownloading = #""next":{"id":1306,"number":6,"state":"downloading","ready":false,"fetchable":false}"#
private let nextReady = #""next":{"id":1306,"number":6,"state":"ready","ready":true,"fetchable":false}"#
private let nextFetchable = #""next":{"id":1306,"number":6,"state":"not_wanted","ready":false,"fetchable":true}"#

/// Episode 5 from the start, no text track (burned in), next as given.
private func fresh(next: String) -> String {
    PlaybackFixtures.playReadyFresh.replacingOccurrences(of: nextDownloading, with: next)
}

/// Episode 5 at the end of its season: no next row, a sequel Arc has.
private let seasonEnd = PlaybackFixtures.playReadyFresh.replacingOccurrences(
    of: nextDownloading + #","next_season":null"#,
    with: #""next":null,"next_season":{"anime_id":77,"title":"Dandadan 2","list_state":"active","aired":true,"rewatch_carry":false,"episode":{"id":7701,"number":1,"state":"ready","ready":true,"fetchable":false}}"#)

/// Episode 6 as the next player reads it: ready, resume at 612.5.
private let episode6 = PlaybackFixtures.playReady.replacingOccurrences(of: "/media/1305/", with: "/media/1306/")

private func answers(_ play: String, progress: String = PlaybackFixtures.progressPlain) -> [String: StubServer.Reply] {
    [
        "GET \(playPath(1305))": .json(play),
        "POST \(progressPath)": .json(progress),
        "GET \(playPath(1306))": .json(episode6),
        "POST \(demandPath(1306))": .json(202, PlaybackFixtures.demandAccepted),
    ]
}

/// Opens episode 5 and plays it from 0.
@MainActor
private func playing(_ answers: [String: StubServer.Reply], opened: PlayerModel.Opening = .link,
                     subtitles: any SubtitlePreference = UnrememberedSubtitles()) async -> Harness {
    let h = makePlayer(answers, opened: opened, subtitlePreference: subtitles)
    await h.model.open()
    h.engine.ready(duration: 1420)
    h.engine.settle()
    await h.model.settled()
    return h
}

/// Plays on to the media's end.
@MainActor
private func playToTheEnd(_ h: Harness) async {
    h.engine.currentTime = 1419
    h.engine.tick(1, clock: h.clock)
    h.engine.end()
    await h.model.settled()
}

/// The next player built by hand from the hand-off, after the finished
/// player has drained, over the same server, opened as the hand-off says.
/// The screen's own rules for it (when, whether, how often) are
/// `PlayerSession`'s, tested in PlayerSessionTests.
@MainActor
private func openNext(_ h: Harness) async throws -> (model: PlayerModel, engine: FakeEngine) {
    let next = try #require(h.model.nextPlayer)
    await h.model.drained()
    let client = APIClient(address: h.server.server.address, credentials: h.credentials, configuration: h.server.server.configuration())
    let engine = FakeEngine()
    let model = PlayerModel(
        episodeID: next.episodeID, title: next.title, number: next.number, opened: next.opened,
        source: APIPlayerSource(client: client, credentials: h.credentials), engine: engine, clock: h.clock)
    await model.open()
    return (model, engine)
}

private func reportIDs(_ h: Harness) -> [Int] { h.server.reports().compactMap { $0["episode_id"].map(Int.init) } }

// MARK: The end card and the countdown

@MainActor
@Suite("End of episode: the card and the countdown (FR-S5, FR-N3 item 4)")
struct EndOfEpisodeTests {
    @Test func countsTenSecondsDownWhenTheMediaEndsThenOpensTheNextEpisode() async throws {
        let h = await playing(answers(fresh(next: nextReady)))
        await playToTheEnd(h)
        let card = try #require(h.model.endCard)
        #expect(card.eyebrow == "Next in 10 s")
        #expect(card.heading == "Next: Episode 6")
        #expect(card.primary == .next(episodeID: 1306, number: 6))
        #expect(card.primary?.label == "Next episode")

        h.clock.advance(by: 1)
        #expect(h.model.endCard?.eyebrow == "Next in 9 s")
        h.clock.advance(by: 8)
        #expect(h.model.endCard?.eyebrow == "Next in 1 s")
        #expect(h.model.nextPlayer == nil)

        h.clock.advance(by: 1)
        let next = try #require(h.model.nextPlayer)
        #expect(next.episodeID == 1306)
        #expect(next.number == 6)
        #expect(next.opened == .link)
        #expect(next.automatic)
        // The countdown is not a press: the player stays open until the
        // screen, once the reports are answered, decides (PlayerSession).
        #expect(h.model.phase == .playing)
        #expect(h.model.mayAdvanceAutomatically)
        h.model.close()
        await h.model.settled()
    }

    @Test func doesNotCountAt130LeftOnlyOnceTheMediaHasEnded() async throws {
        let h = await playing(answers(fresh(next: nextReady)))
        h.engine.currentTime = 1340
        h.engine.tick(0.5, clock: h.clock)
        let card = try #require(h.model.endCard)
        #expect(card.eyebrow == "Up next")
        #expect(h.model.countdownLeft == nil)
        h.engine.tick(10, clock: h.clock)
        #expect(h.model.nextPlayer == nil)
        h.model.close()
        await h.model.settled()
    }

    @Test func isCancelledByKeepWatching() async {
        let h = await playing(answers(fresh(next: nextReady)))
        await playToTheEnd(h)
        h.clock.advance(by: 3)
        h.model.keepWatching()
        h.clock.advance(by: 20)
        #expect(h.model.endCard == nil)
        #expect(h.model.nextPlayer == nil)
        #expect(h.model.phase == .playing)
        h.model.close()
        await h.model.settled()
    }

    @Test func stopsWhenTheViewerPlaysAgainAfterTheEnd() async {
        let h = await playing(answers(fresh(next: nextReady)))
        await playToTheEnd(h)
        h.clock.advance(by: 2)
        h.model.seek(to: 600)
        h.engine.completeSeek()
        h.model.togglePlay()
        h.engine.deliver()
        h.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        #expect(h.model.countdownLeft == nil)
        h.model.close()
        await h.model.settled()
    }

    @Test func neverCountsDownToOrDemandsANextEpisodeThatWouldHaveToBeFetched() async throws {
        let h = await playing(answers(fresh(next: nextFetchable)), opened: .playPress)
        await playToTheEnd(h)
        let card = try #require(h.model.endCard)
        #expect(card.primary == .nextToFetch(episodeID: 1306, number: 6))
        #expect(card.secondsLeft == nil)
        #expect(card.eyebrow == "Up next")
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.model.nextPlayer == nil)
        #expect(!h.server.writes().contains { $0.hasSuffix("/demand") })
        h.model.close()
        await h.model.settled()
    }

    /// The web demands here (its Next on a fetchable episode is a press for
    /// it); the app opens the player as a link instead, whose waiting view
    /// has the explicit Fetch button. Either way the countdown never does.
    @Test func theCardsNextOnAFetchableEpisodeOpensALinkThatDoesNotDemand() async throws {
        var table = answers(fresh(next: nextFetchable))
        table["GET \(playPath(1306))"] = .json(PlaybackFixtures.playNotFetched
            .replacingOccurrences(of: #""id":1309,"number":9"#, with: #""id":1306,"number":6"#))
        let h = await playing(table, opened: .playPress)
        h.engine.currentTime = 1340
        h.engine.tick(0.5, clock: h.clock)
        h.model.playNext()
        let (next, _) = try await openNext(h)
        #expect(next.opened == PlayerModel.Opening.link)
        #expect(next.phase == .waiting)
        #expect(next.waiting?.offersFetch == true)
        await next.settled()
        #expect(!h.server.writes().contains { $0.hasSuffix("/demand") })
        next.close()
    }

    @Test func neverCountsAtASeasonsEndNextSeasonIsOfferedWithNoCountdown() async throws {
        let h = await playing(answers(seasonEnd))
        await playToTheEnd(h)
        let card = try #require(h.model.endCard)
        #expect(card.heading == "Next season: Dandadan 2 · Episode 1")
        #expect(card.primary == .nextSeason(episodeID: 7701, number: 1))
        #expect(card.primary?.label == "Next season")
        #expect(card.secondsLeft == nil)
        h.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        h.model.close()
        await h.model.settled()
    }

    @Test func neverCountsWithNoNextEpisodeOrOneThatCannotBeHad() async throws {
        let last = PlaybackFixtures.playReadyFresh.replacingOccurrences(of: nextDownloading, with: #""next":null"#)
        let h = await playing(answers(last))
        await playToTheEnd(h)
        #expect(h.model.endCard?.heading == "This was the last episode")
        #expect(h.model.endCard?.primary == nil)

        let notReady = await playing(answers(fresh(next: nextDownloading)))
        await playToTheEnd(notReady)
        #expect(notReady.model.endCard?.heading == "Episode 6 isn’t ready yet")
        #expect(notReady.model.endCard?.primary == nil)
        h.clock.advance(by: 20)
        notReady.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        #expect(notReady.model.nextPlayer == nil)
        h.model.close()
        notReady.model.close()
        await h.model.settled()
        await notReady.model.settled()
    }

    @Test func neverCountsAfterTheLastEpisodeOfARewatchPass() async throws {
        let h = await playing(answers(fresh(next: nextReady), progress: PlaybackFixtures.progressRewatchEnded))
        // A report ends the pass (FR-W7).
        h.engine.tick(1, clock: h.clock)
        h.model.togglePlay()
        h.engine.deliver()
        await h.model.settled()
        #expect(h.model.passEnded)
        h.model.togglePlay()
        await playToTheEnd(h)
        let card = try #require(h.model.endCard)
        // Next is still offered by hand; nothing counts down to it.
        #expect(card.primary == .next(episodeID: 1306, number: 6))
        #expect(card.secondsLeft == nil)
        h.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        h.model.close()
        await h.model.settled()
    }

    /// The pass's end said only by the end report's own answer: the
    /// countdown that started stops.
    @Test func aCountdownStopsWhenTheEndReportSaysThePassEnded() async {
        let h = await playing(answers(fresh(next: nextReady)))
        h.server.answer("POST \(progressPath)", .json(PlaybackFixtures.progressRewatchEnded))
        await playToTheEnd(h)
        #expect(h.model.passEnded)
        #expect(h.model.countdownLeft == nil)
        h.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        h.model.close()
        await h.model.settled()
    }

    /// FR-N3 items 4 and 5 at the wire: the advance demands nothing, even
    /// from a player that was opened by a Play press; the finished
    /// episode's reports are all sent before the next player reads `/play`;
    /// and the next one reports nothing before its own opening seek lands.
    @Test func theAdvanceSendsNoDemandAndHandsOverInOrder() async throws {
        let table = answers(fresh(next: nextReady))
        let s = ScreenHarness(opened: .playPress, table)
        let five = await s.playing()
        five.engine.tick(4, clock: s.clock)
        s.playToTheEnd(five)
        await s.settled()
        let reportsOfFive = s.server.reports().count
        #expect(reportsOfFive >= 2)
        s.clock.advance(by: 10)
        await s.settled()
        let six = try #require(s.current)
        #expect(s.builds == [.route, .link(episodeID: 1306, title: "Dandadan", number: 6)])
        // Closing sent nothing more: the end report was the last word.
        #expect(s.server.reports().count == reportsOfFive)
        #expect(Set(s.reportIDs()) == [1305])
        let keys = s.keys()
        let readOfSix = try #require(keys.firstIndex(of: "GET \(playPath(1306))"))
        let lastReportOfFive = try #require(keys.lastIndex(of: "POST \(progressPath)"))
        #expect(lastReportOfFive < readOfSix)
        #expect(!keys.contains { $0.hasSuffix("/demand") })

        // Episode 6 opens at its resume, and reports only once there.
        #expect(six.model.phase == .playing)
        #expect(six.model.opened == .link)
        six.engine.ready(duration: 1420)
        #expect(six.engine.pendingSeeks == [612.5])
        six.engine.tick(3, clock: s.clock)
        await s.settled()
        #expect(!s.reportIDs().contains(1306))
        six.engine.settle()
        await s.settled()
        let firstOfSix = try #require(s.server.reports().first { $0["episode_id"] == 1306 })
        #expect(firstOfSix["position_s"] == 612.5)
        s.session.end()
        await s.settled()
        #expect(Set(s.server.writes()) == ["POST \(progressPath)"])
    }

    @Test func playingNowFromTheCardClosesWithTheLastPositionOnce() async throws {
        let h = await playing(answers(fresh(next: nextReady)))
        h.engine.currentTime = 1340
        h.engine.tick(0.5, clock: h.clock)
        await h.model.settled()
        let before = h.server.reports().count
        h.model.playNext()
        #expect(h.model.nextPlayer?.episodeID == 1306)
        await h.model.drained()
        #expect(h.server.reports().count == before + 1)
        #expect(h.server.reports().last?["position_s"] == 1340.5)
        h.model.playNext()
        await h.model.settled()
        #expect(h.server.reports().count == before + 1)
    }
}

// MARK: Subtitles and CC

@MainActor
@Suite("Subtitles and the CC control (FR-S10, FR-S11)")
struct SubtitleModelTests {
    let withText: [String: StubServer.Reply] = [
        "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
    ]

    @Test func aTextTrackIsSelectedAndItsCuesDrawn() async {
        let h = await playing(withText)
        #expect(h.model.hasTextTrack)
        #expect(h.model.subtitlesLanguage == "en")
        #expect(!h.model.burnedIn)
        #expect(h.engine.subtitles == true)
        h.engine.show([SubtitleCue("Hello")])
        #expect(h.model.cues == [SubtitleCue("Hello")])
        #expect(h.model.drawsCues)
        h.engine.show([])
        #expect(h.model.cues.isEmpty)
        h.model.close()
        await h.model.settled()
    }

    @Test func ccTogglesTheOverlayAndTheSelectionTogether() async {
        let h = await playing(withText)
        h.engine.show([SubtitleCue("Hello")])
        h.model.setSubtitles(false)
        #expect(h.engine.subtitles == false)
        #expect(h.model.cues.isEmpty)
        #expect(!h.model.drawsCues)
        // A late batch from the output while off draws nothing.
        h.engine.show([SubtitleCue("Late")])
        #expect(h.model.cues.isEmpty)
        h.model.setSubtitles(true)
        #expect(h.engine.subtitles == true)
        #expect(h.model.drawsCues)
        h.engine.show([SubtitleCue("Back")])
        #expect(h.model.cues.map(\.text) == ["Back"])
        h.model.close()
        await h.model.settled()
        // Nothing of it is a request.
        #expect(Set(h.server.writes()).isSubset(of: ["POST \(progressPath)"]))
    }

    /// The web's `subtitlesRemembered` / `rememberSubtitles`: per account,
    /// on this device, on unless said otherwise.
    @Test func theChoiceIsRememberedPerAccountOnThisDevice() async throws {
        let name = "arc.tests.subtitles.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let mine = StoredSubtitlePreference(defaults: defaults, userID: 7)
        let theirs = StoredSubtitlePreference(defaults: defaults, userID: 8)
        #expect(mine.isOn())

        let h = await playing(withText, subtitles: mine)
        h.model.setSubtitles(false)
        h.model.close()
        await h.model.settled()
        #expect(defaults.string(forKey: "arc:subtitles-off:7") == "1")
        #expect(!mine.isOn())
        #expect(theirs.isOn())

        // The next player of this account starts with them off.
        let again = await playing(withText, subtitles: StoredSubtitlePreference(defaults: defaults, userID: 7))
        #expect(!again.model.subtitlesOn)
        #expect(again.engine.subtitles == false)
        again.model.setSubtitles(true)
        #expect(defaults.string(forKey: "arc:subtitles-off:7") == nil)
        again.model.close()
        await again.model.settled()
    }

    /// A burn-in transcode has no text track: no CC, nothing selected, and
    /// the picture is what gets fitted above the bar.
    @Test func aBurnedInEpisodeHasNoTextTrack() async {
        let h = await playing(answers(fresh(next: nextDownloading)))
        #expect(!h.model.hasTextTrack)
        #expect(h.model.burnedIn)
        #expect(h.engine.subtitles == false)
        h.model.close()
        await h.model.settled()
    }

    @Test func thePictureAspectComesFromTheEngine() async {
        let h = await playing(withText)
        #expect(h.model.videoAspect.isNaN)
        h.engine.onEvent?(.presentationSize(width: 1920, height: 1080))
        #expect(h.model.videoAspect == 1920.0 / 1080.0)
        h.model.close()
        await h.model.settled()
    }
}

// MARK: Skip 1:25 and speed

@MainActor
@Suite("Skip 1:25 and the speed (M22)")
struct SkipAndSpeedTests {
    @Test func skipJumps85SecondsAsOneSettledSeekReport() async {
        let h = await playing(answers(fresh(next: nextDownloading)))
        h.engine.tick(100, clock: h.clock)
        await h.model.settled()
        let before = h.server.reports().count
        #expect(h.model.skipAheadOffered)
        h.model.skipAhead()
        #expect(h.engine.pendingSeeks == [185])
        h.engine.completeSeek()
        h.clock.advance(by: ProgressReporter.seekDebounce)
        await h.model.settled()
        #expect(h.server.reports().count == before + 1)
        #expect(h.server.reports().last?["position_s"] == 185)
        h.model.close()
        await h.model.settled()
    }

    @Test func skipIsGoneAfterTheFirstFiveMinutes() async {
        let h = await playing(answers(fresh(next: nextDownloading)))
        h.engine.currentTime = 300
        h.engine.tick(0.5, clock: h.clock)
        #expect(!h.model.skipAheadOffered)
        h.model.skipAhead()
        #expect(h.engine.pendingSeeks.isEmpty)
        h.model.close()
        await h.model.settled()
    }

    @Test func theSpeedReachesTheEngineAndReportsStayMediaTime() async {
        let h = await playing(answers(fresh(next: nextDownloading)))
        await h.model.settled()
        #expect(h.server.reports().last?["position_s"] == 0)
        h.model.setRate(2)
        #expect(h.model.rate == 2)
        #expect(h.engine.rate == 2)
        // Ten seconds on the wall at 2× is twenty of the episode.
        h.engine.tick(10, clock: h.clock)
        await h.model.settled()
        #expect(h.server.reports().last?["position_s"] == 20)
        // Only the menu's rates.
        h.model.setRate(3)
        #expect(h.model.rate == 2)
        h.model.close()
        await h.model.settled()
    }
}

// MARK: Write safety of the whole chrome

@MainActor
@Suite("Chrome write safety (FR-N3, MAL + acquisition non-negotiables)")
struct ChromeWriteSafetyTests {
    /// A scripted session through every chrome control: CC off and on, a
    /// speed, Skip 1:25, the card put away and brought back by the end, the
    /// countdown, the next player. The only writes are progress reports;
    /// the only reads are the two `/play`s.
    @Test func theChromeAddsNoRequestButASeekReportAndTheNextRead() async throws {
        var table = answers(fresh(next: nextReady))
        table["GET \(playPath(1305))"] = .json(PlaybackFixtures.playReady
            .replacingOccurrences(of: nextDownloading, with: nextReady)
            .replacingOccurrences(of: #""resume_position":612.5"#, with: #""resume_position":null"#))
        let h = await playing(table, opened: .playPress)
        h.model.setSubtitles(false)
        h.model.setSubtitles(true)
        h.engine.show([SubtitleCue("Line")])
        h.model.setRate(1.5)
        h.engine.tick(20, clock: h.clock)
        h.model.skipAhead()
        h.engine.completeSeek()
        h.engine.tick(2, clock: h.clock)
        h.engine.currentTime = 1340
        h.engine.tick(0.5, clock: h.clock)
        await playToTheEnd(h)
        h.clock.advance(by: 10)
        let (next, engine) = try await openNext(h)
        engine.ready(duration: 1420)
        engine.settle()
        await next.settled()
        next.close()
        await next.settled()

        #expect(Set(h.server.writes()) == ["POST \(progressPath)"])
        #expect(h.server.keys().filter { $0.hasPrefix("GET ") } == ["GET \(playPath(1305))", "GET \(playPath(1306))"])
    }
}

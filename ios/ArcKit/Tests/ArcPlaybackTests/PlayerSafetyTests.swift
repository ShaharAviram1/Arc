import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// The player's two non-negotiables, tested at the wire.
//
// Acquisition (FR-A14, FR-N3 item 5): a player opened by anything but a
// Play press — a widget or notification link, the DEBUG `-arcDevOpenPlayer`,
// any programmatic route (`opened: .link`, these suites' default) — only
// reads: opening, a poll, a retry and a return to the foreground send GETs,
// and only the waiting view's explicit Fetch press sends
// `POST /api/episodes/{id}/demand`, once per press. A Play press's player
// (`opened: .playPress`) demands once on its opening answer: that rule's
// matrix is `PlayPressDemand` (PlayPressDemandTests.swift).
//
// MAL (FR-S4, FR-W7): nothing but the reporter's progress reports, the
// explicit mark / un-mark press and a demand can send a non-GET.
//
// Partly translated from client/src/pages/Player.demand.test.tsx (the
// waiting view's labels and polling, the refusal's sentence and no spinner,
// the 404 retries after an accepted demand).

private let notFetched: [String: StubServer.Reply] = [
    "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
    "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
]

@MainActor
@Suite("Demand safety")
struct DemandSafety {
    @Test func openingANotFetchedEpisodeShowsTheWaitingViewAndOnlyReads() async throws {
        let h = makePlayer(episodeID: 1309, notFetched)
        await h.model.open()
        await h.model.open()  // a second appearance of the same screen
        #expect(h.model.phase == .waiting)
        let waiting = try #require(h.model.waiting)
        #expect(waiting.showTitle == "Dandadan")
        #expect(waiting.episodeLabel == "Episode 9")
        #expect(waiting.status == "Searching")
        #expect(waiting.offersFetch)
        #expect(waiting.note == PendingRules.playsWhenReady)

        // Nothing is on its way, so nothing polls; time, the foreground and
        // leaving the app change nothing on the server.
        h.clock.advance(by: 60)
        await h.model.settled()
        await h.model.enterForeground()
        h.model.enterBackground()
        await h.model.enterForeground()
        h.clock.advance(by: 60)
        await h.model.settled()

        #expect(h.server.writes().isEmpty)
        #expect(h.server.keys().allSatisfy { $0 == "GET \(playPath(1309))" })
        #expect(h.engine.loaded.isEmpty)
    }

    @Test func aDemandedEpisodePollsEveryThreeSecondsWithReadsOnly() async throws {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playSearchingDemanded)])
        await h.model.open()
        #expect(h.model.waiting?.offersFetch == false)
        for _ in 0..<4 {
            h.clock.advance(by: PendingRules.pollInterval)
            await h.model.settled()
        }
        #expect(h.server.keys() == Array(repeating: "GET \(playPath(1309))", count: 5))

        // Downloading: the percentage and the seeders.
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playDownloadingDemanded))
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        let waiting = try #require(h.model.waiting)
        #expect(waiting.status == "Downloading 43 %")
        #expect(waiting.seeders == "12 seeders")
        #expect(waiting.spinning)

        // Ready: the player starts by itself, still without a write.
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.model.phase == .playing)
        #expect(h.engine.loaded.count == 1)
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test func aFailedPollKeepsWaitingAndOnlyReadsAgain() async {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playSearchingDemanded)])
        await h.model.open()
        h.server.answer("GET \(playPath(1309))", .json(503, #"{"detail":"down"}"#))
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.model.phase == .waiting)
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.server.keys().count == 3)
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test func aRetryAfterAFailedOpenOnlyReads() async {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(500, #"{"detail":"boom"}"#)])
        await h.model.open()
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playNotFetched))
        await h.model.retry()
        #expect(h.model.phase == .waiting)
        #expect(h.server.writes().isEmpty)
    }

    @Test func oneExplicitPressSendsExactlyOneDemandWithTheWebsBody() async throws {
        let h = makePlayer(episodeID: 1309, notFetched)
        await h.model.open()
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playSearchingDemanded))

        await h.model.pressFetch()

        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        let demand = try #require(h.server.requests.first { $0.request.httpMethod == "POST" })
        #expect(demand.body == nil || demand.body?.isEmpty == true)
        #expect(demand.header("Origin") == "https://\(h.server.server.host)")
        #expect(demand.header("Authorization") == "Bearer \(secret)")
        // The press is answered: the wait polls, and no button is offered.
        #expect(h.model.demandAccepted)
        #expect(h.model.waiting?.offersFetch == false)
        #expect(h.model.waiting?.status == "Searching")
        await h.model.pressFetch()
        for _ in 0..<3 {
            h.clock.advance(by: PendingRules.pollInterval)
            await h.model.settled()
        }
        await h.model.enterForeground()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        h.model.close()
    }

    @Test func aDoubleTapStillSendsOneDemand() async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, notFetched, hold: (key: "POST \(demandPath(1309))", gate: gate))
        await h.model.open()
        let model = h.model
        let first = Task { await model.pressFetch() }
        try await gate.arrived(within: 60)
        #expect(model.waiting?.isFetching == true)
        #expect(model.waiting?.offersFetch == false)
        await model.pressFetch()   // the second tap, while the first is in flight
        await model.pressFetch()
        gate.open()
        await first.value
        await model.settled()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        model.close()
    }

    @Test func aRefusalIsSaidAndNeverRetriedByItself() async throws {
        let refused = #"{"detail":{"code":"acquisition_paused","message":"Arc isn’t fetching anything right now."}}"#
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(409, refused),
        ])
        await h.model.open()
        await h.model.pressFetch()

        #expect(h.model.phase == .refused(DemandRefusalNotice(code: "acquisition_paused", message: "Arc isn’t fetching anything right now.")))
        #expect(!h.model.offersFetch)
        h.clock.advance(by: 120)
        await h.model.settled()
        await h.model.enterForeground()
        await h.model.retry()
        await h.model.pressFetch()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 1)
    }

    @Test func theCapRefusalShowsTheServersSentence() async throws {
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(409, PlaybackFixtures.refusedCap),
        ])
        await h.model.open()
        await h.model.pressFetch()
        guard case .refused(let notice) = h.model.phase else {
            Issue.record("not refused: \(h.model.phase)")
            return
        }
        #expect(notice.code == "demand_cap")
        #expect(notice.message == "You already have 3 episodes on request. Finish or cancel one first.")
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
    }

    /// At the cap, an episode a window is already downloading waits as
    /// usual, the refusal said above it, polling with reads only.
    @Test func atTheCapAnEpisodeOnItsWayKeepsWaiting() async throws {
        let downloading = PlaybackFixtures.playDownloadingDemanded.replacingOccurrences(of: #""demanded":true"#, with: #""demanded":false"#)
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(downloading),
            "POST \(demandPath(1309))": .json(409, PlaybackFixtures.refusedCap),
        ])
        await h.model.open()
        #expect(h.model.waiting?.offersFetch == true)
        await h.model.pressFetch()
        let waiting = try #require(h.model.waiting)
        #expect(waiting.capped?.code == "demand_cap")
        #expect(!waiting.offersFetch)
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 2)
        h.model.close()
    }

    @Test func aDemandThatGotNoAnswerSaysSoAndWaitsForAnotherPress() async {
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(502, #"{"detail":"bad gateway"}"#),
        ])
        await h.model.open()
        await h.model.pressFetch()
        #expect(h.model.waiting?.fetchError == PendingRules.demandFailed)
        #expect(h.model.waiting?.offersFetch == true)
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        // A second explicit press is a second request: one per press.
        await h.model.pressFetch()
        #expect(h.server.writes() == ["POST \(demandPath(1309))", "POST \(demandPath(1309))"])
    }

    @Test func afterAnAcceptedDemandA404IsAskedThroughThreeTimes() async {
        let h = makePlayer(episodeID: 1309, notFetched)
        await h.model.open()
        h.server.answer("GET \(playPath(1309))", .json(404, #"{"detail":"episode not playable"}"#))
        await h.model.pressFetch()
        for _ in 0..<2 {
            h.clock.advance(by: PendingRules.pollInterval)
            await h.model.settled()
        }
        #expect(h.model.phase == .waiting)
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.model.phase == .playing)
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        h.model.close()
    }

    @Test func pressingFetchOnAReadyOrPlayingEpisodeSendsNothing() async {
        let h = makePlayer(readyAnswers())
        await h.model.open()
        await h.model.pressFetch()
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
    }
}

private func readyAnswers() -> [String: StubServer.Reply] {
    [
        "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        "POST \(watchedPath(1305))": .json(PlaybackFixtures.markWatched),
        "DELETE \(watchedPath(1305))": .json(PlaybackFixtures.unmarkWatched),
    ]
}

@MainActor
@Suite("Write safety: mark watched and un-mark")
struct WriteSafety {
    @Test func markWatchedIsOnePostPerPress() async throws {
        let h = makePlayer(readyAnswers())
        await h.model.open()
        #expect(h.model.watchedButtonLabel == PlayerModel.markWatchedLabel)
        await h.model.toggleWatched()
        #expect(h.server.writes() == ["POST \(watchedPath(1305))"])
        let mark = try #require(h.server.requests.first { $0.request.httpMethod == "POST" })
        #expect(mark.body == nil || mark.body?.isEmpty == true)
        #expect(mark.header("Origin") == "https://\(h.server.server.host)")
        #expect(h.model.watched)
        #expect(h.model.watchedButtonLabel == PlayerModel.markUnwatchedLabel)
        h.model.close()
        await h.model.settled()
    }

    @Test func unmarkIsOneDeletePerPress() async {
        let h = makePlayer(episodeID: 1304, [
            "GET \(playPath(1304))": .json(PlaybackFixtures.playWatchedByArc),
            "DELETE \(watchedPath(1304))": .json(PlaybackFixtures.unmarkWatched),
        ])
        await h.model.open()
        #expect(h.model.watchedButtonLabel == PlayerModel.markUnwatchedLabel)
        await h.model.toggleWatched()
        #expect(h.server.writes() == ["DELETE \(watchedPath(1304))"])
        #expect(!h.model.watched)
        h.model.close()
        await h.model.settled()
    }

    @Test func anEpisodeWatchedByTheListsProgressOffersNothingToPress() async {
        let h = makePlayer(episodeID: 1302, ["GET \(playPath(1302))": .json(PlaybackFixtures.playWatchedByList)])
        await h.model.open()
        #expect(h.model.watchedByList)
        #expect(h.model.watchedButtonLabel == PlayerModel.watchedLabel)
        await h.model.toggleWatched()
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test func aDoublePressWhileOneIsInFlightSendsOne() async throws {
        let gate = Gate()
        let h = makePlayer(readyAnswers(), hold: (key: "POST \(watchedPath(1305))", gate: gate))
        await h.model.open()
        let model = h.model
        let first = Task { await model.toggleWatched() }
        try await gate.arrived(within: 60)
        await model.toggleWatched()
        gate.open()
        await first.value
        #expect(h.server.writes() == ["POST \(watchedPath(1305))"])
        model.close()
        await model.settled()
    }

    @Test func aFailedMarkSaysSoAndIsNotRetried() async {
        var answers = readyAnswers()
        answers["POST \(watchedPath(1305))"] = .json(503, #"{"detail":"down"}"#)
        let h = makePlayer(answers)
        await h.model.open()
        await h.model.toggleWatched()
        #expect(h.model.watchedError == PlayerModel.markWatchedFailed)
        #expect(!h.model.watched)
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.server.writes() == ["POST \(watchedPath(1305))"])
        h.model.close()
    }

    @Test func aFailedMarkGoesToTheOutboxWhenOneKeepsIt() async {
        var answers = readyAnswers()
        answers["POST \(watchedPath(1305))"] = .json(503, #"{"detail":"down"}"#)
        let outbox = RecordingOutbox()
        let h = makePlayer(answers, outbox: outbox)
        await h.model.open()
        await h.model.toggleWatched()
        #expect(outbox.kept == [.watched(episodeID: 1305, watched: true)])
        #expect(h.model.watched)
        #expect(h.model.watchedError == nil)
        h.model.close()
    }

    @Test func markingAPassesLastEpisodeSaysThePassEnded() async {
        var answers = readyAnswers()
        answers["POST \(watchedPath(1305))"] = .json(PlaybackFixtures.progressRewatchEnded)
        let h = makePlayer(answers)
        await h.model.open()
        await h.model.toggleWatched()
        #expect(h.model.receipt == PlayerModel.rewatchFinished)
        #expect(h.model.passEnded)
        h.model.close()
    }

    /// Opening, playing to the end, and everything automatic never marks:
    /// the only watched request is the press.
    @Test func nothingAutomaticMarksOrUnmarks() async {
        let h = makePlayer(readyAnswers())
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.tick(30, clock: h.clock)
        h.engine.currentTime = 1420
        h.engine.end()
        h.model.enterBackground()
        await h.model.enterForeground()
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().allSatisfy { $0 == "POST \(progressPath)" })
        #expect(!h.server.writes().isEmpty)
    }
}

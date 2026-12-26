import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// FR-N3 item 5, "Only an explicit Play press demands", at the wire: a player
// opened by a Play press (`opened: .playPress`) on an episode the server
// lacks and the viewer has not asked for sends exactly one
// `POST /api/episodes/{id}/demand` — on the answer to its opening read, and
// never on a later poll, a retry or the return to the foreground. A player
// opened any other way (`.link`) only reads and offers the Fetch button.
// The web player's rule (client/src/pages/Player.tsx `waitingOnServer`):
// `pending != null && pending.demanded !== true && playlist_url === null`
// (and no copy on the device), once per open.

private let notFetched: [String: StubServer.Reply] = [
    "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
    "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
]

private let paused = #"{"detail":{"code":"acquisition_paused","message":"Arc isn’t fetching anything right now."}}"#

private func demands(_ h: Harness) -> Int {
    h.server.writes().filter { $0 == "POST \(demandPath(1309))" }.count
}

@MainActor
@Suite("Play press demand (FR-N3 item 5)")
struct PlayPressDemand {
    @Test func aPlayPressOnANotFetchedEpisodeDemandsOnceOnItsFirstAnswer() async throws {
        let h = makePlayer(episodeID: 1309, notFetched, opened: .playPress)
        await h.model.open()
        #expect(h.server.keys() == ["GET \(playPath(1309))", "POST \(demandPath(1309))", "GET \(playPath(1309))"])
        let demand = try #require(h.server.requests.first { $0.request.httpMethod == "POST" })
        #expect(demand.body == nil || demand.body?.isEmpty == true)
        #expect(demand.header("Origin") == "https://\(h.server.server.host)")
        #expect(h.model.demandAccepted)
        #expect(h.model.waiting?.offersFetch == false)
        // Nothing after it demands again: a press, polls, the return, a reopen.
        await h.model.pressFetch()
        for _ in 0..<3 {
            h.clock.advance(by: PendingRules.pollInterval)
            await h.model.settled()
        }
        await h.model.activityChanged(from: .inactive, to: .background)
        await h.model.activityChanged(from: .background, to: .active)
        await h.model.open()
        await h.model.settled()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        h.model.close()
    }

    @Test func aLinkOnlyReadsAndOffersTheFetchButton() async {
        let h = makePlayer(episodeID: 1309, notFetched, opened: .link)
        await h.model.open()
        h.clock.advance(by: 60)
        await h.model.activityChanged(from: .inactive, to: .background)
        await h.model.activityChanged(from: .background, to: .active)
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        #expect(h.model.waiting?.offersFetch == true)
        // Its own button is the press.
        await h.model.pressFetch()
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        h.model.close()
    }

    @Test(arguments: [PlayerModel.Opening.playPress, .link])
    func anEpisodeAlreadyDemandedIsNotDemandedAgain(opened: PlayerModel.Opening) async {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playSearchingDemanded)], opened: opened)
        await h.model.open()
        // A later poll that says nobody asked (the demand dropped) is not a press.
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playNotFetched))
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(h.model.waiting?.offersFetch == true)
        await h.model.activityChanged(from: .inactive, to: .background)
        await h.model.activityChanged(from: .background, to: .active)
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test(arguments: [
        (1305, PlaybackFixtures.playReady),
        (1309, PlaybackFixtures.playOfflineOnly),
    ])
    func aPlayPressOnAnEpisodeThatNeedsNoFetchSendsNothing(id: Int, answer: String) async {
        let h = makePlayer(episodeID: id, [
            "GET \(playPath(id))": .json(answer),
            "POST \(demandPath(id))": .json(202, PlaybackFixtures.demandAccepted),
        ], opened: .playPress)
        await h.model.open()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test func aPlayPressOnAnUnknownEpisodeSendsNothing() async {
        let h = makePlayer(episodeID: 1309, ["POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted)], opened: .playPress)
        await h.model.open()
        #expect(h.model.phase == .notFound)
        await h.model.retry()
        #expect(h.server.writes().isEmpty)
    }

    /// Only the opening read's answer counts: after a failed one, Retry's
    /// answer is not a press.
    @Test func aRetryAfterAFailedOpeningReadNeverDemands() async {
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(500, #"{"detail":"boom"}"#),
            "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
        ], opened: .playPress)
        await h.model.open()
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playNotFetched))
        await h.model.retry()
        #expect(h.model.phase == .waiting)
        #expect(h.model.waiting?.offersFetch == true)
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    @Test func aRefusalIsSaidAsAFetchPressWouldAndNeverRetried() async {
        let answers: [String: StubServer.Reply] = [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(409, paused),
        ]
        let pressed = makePlayer(episodeID: 1309, answers, opened: .link)
        await pressed.model.open()
        await pressed.model.pressFetch()

        let h = makePlayer(episodeID: 1309, answers, opened: .playPress)
        await h.model.open()
        #expect(h.model.phase == pressed.model.phase)
        #expect(h.model.phase == .refused(DemandRefusalNotice(code: "acquisition_paused", message: "Arc isn’t fetching anything right now.")))
        h.clock.advance(by: 120)
        await h.model.settled()
        await h.model.activityChanged(from: .inactive, to: .background)
        await h.model.activityChanged(from: .background, to: .active)
        await h.model.retry()
        await h.model.pressFetch()
        await h.model.settled()
        #expect(demands(h) == 1)
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 1)
    }

    @Test func atTheCapAnEpisodeOnItsWayWaitsWithTheRefusalSaid() async throws {
        let downloading = PlaybackFixtures.playDownloadingDemanded.replacingOccurrences(of: #""demanded":true"#, with: #""demanded":false"#)
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(downloading),
            "POST \(demandPath(1309))": .json(409, PlaybackFixtures.refusedCap),
        ], opened: .playPress)
        await h.model.open()
        let waiting = try #require(h.model.waiting)
        #expect(waiting.capped?.code == "demand_cap")
        #expect(!waiting.offersFetch)
        h.clock.advance(by: PendingRules.pollInterval)
        await h.model.settled()
        #expect(demands(h) == 1)
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 2)
        h.model.close()
    }

    @Test func aDemandThatGotNoAnswerIsNotRetriedByItself() async {
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(502, #"{"detail":"bad gateway"}"#),
        ], opened: .playPress)
        await h.model.open()
        #expect(h.model.waiting?.fetchError == PendingRules.demandFailed)
        #expect(h.model.waiting?.offersFetch == true)
        h.clock.advance(by: 60)
        await h.model.activityChanged(from: .inactive, to: .background)
        await h.model.activityChanged(from: .background, to: .active)
        await h.model.settled()
        #expect(demands(h) == 1)
        // The button is a new press: one more.
        await h.model.pressFetch()
        #expect(demands(h) == 2)
        h.model.close()
    }

    /// The press shares the Fetch button's in-flight state.
    @Test func aFetchPressWhileThePlayPressDemandIsInFlightSendsNothing() async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, notFetched, hold: (key: "POST \(demandPath(1309))", gate: gate), opened: .playPress)
        let model = h.model
        let opening = Task { await model.open() }
        try await gate.arrived(within: 60)
        #expect(model.waiting?.isFetching == true)
        #expect(model.waiting?.offersFetch == false)
        await model.pressFetch()
        await model.pressFetch()
        gate.open()
        await opening.value
        await model.settled()
        #expect(demands(h) == 1)
        model.close()
    }

    /// The same episode opened twice by Play presses: the second player's
    /// first answer already says `demanded`, so it sends nothing.
    @Test func aSecondPlayerSeesTheFirstsDemand() async {
        let first = makePlayer(episodeID: 1309, notFetched, opened: .playPress)
        await first.model.open()
        #expect(demands(first) == 1)
        // What the server answers once the demand is in.
        let second = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playSearchingDemanded),
            "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
        ], opened: .playPress)
        await second.model.open()
        #expect(second.server.writes().isEmpty)
        first.model.close()
        second.model.close()
    }

    /// The race window, documented: two players whose opening reads both
    /// answered before either demand went out each send one. The server's
    /// demand is an upsert per user and episode under its want lock
    /// (server/arc/services/acquisition/demand.py `demand`): the second only
    /// restamps the want and never counts twice against the cap.
    @Test func twoOpeningsBeforeEitherDemandSendOneEach() async throws {
        let gate = Gate()
        let a = makePlayer(episodeID: 1309, notFetched, hold: (key: "POST \(demandPath(1309))", gate: gate), opened: .playPress)
        let b = makePlayer(episodeID: 1309, notFetched, hold: (key: "POST \(demandPath(1309))", gate: gate), opened: .playPress)
        let (modelA, modelB) = (a.model, b.model)
        let openA = Task { await modelA.open() }
        try await gate.arrived(within: 60)
        let openB = Task { await modelB.open() }
        try await gate.arrived(within: 60)
        gate.open()
        gate.open()
        await openA.value
        await openB.value
        #expect(demands(a) == 1)
        #expect(demands(b) == 1)
        modelA.close()
        modelB.close()
    }
}

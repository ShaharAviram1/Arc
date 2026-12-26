import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Synchronization
import Testing
@testable import ArcPlayback

// The player screen's coordinator (M23 T6b review fixes, H1/S1/S2/M2):
// `PlayerSession` decides when a player is built, opened, hidden, shown,
// advanced and ended. An episode nobody is watching never plays, reports or
// advances: after the screen goes away nothing new is built until it is
// back, and after a dismissal nothing ever is.

// MARK: Doubles

/// Holds the calls of one kind while `start`ed, until `release`.
final class Hold: Sendable {
    private let waiting = Mutex<[CheckedContinuation<Void, Never>]?>(nil)
    private let arrivals: AsyncStream<Void>
    private let arrival: AsyncStream<Void>.Continuation

    init() { (arrivals, arrival) = AsyncStream.makeStream() }

    func start() { waiting.withLock { $0 = [] } }

    /// Stops holding and lets every held call go.
    func release() {
        let held = waiting.withLock { state -> [CheckedContinuation<Void, Never>] in
            defer { state = nil }
            return state ?? []
        }
        held.forEach { $0.resume() }
    }

    func pass() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let holding = waiting.withLock { state -> Bool in
                guard state != nil else { return false }
                state?.append(continuation)
                return true
            }
            if holding { arrival.yield() } else { continuation.resume() }
        }
    }

    /// Waits until a call is held.
    func arrived() async throws {
        try await withTimeout(60) { [arrivals] in
            for await _ in arrivals { return }
        }
    }
}

/// The API source with reports and/or `/play` reads that can be held.
struct HoldingSource: PlayerSource {
    let base: any PlayerSource
    let reports: Hold?
    let plays: Hold?

    func play(_ episodeID: Int) async throws(APIError) -> PlayInfo {
        await plays?.pass()
        return try await base.play(episodeID)
    }

    func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult {
        await reports?.pass()
        return try await base.report(report)
    }

    func demand(_ episodeID: Int) async throws(APIError) -> DemandResult { try await base.demand(episodeID) }

    func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult {
        try await base.setWatched(episodeID, watched)
    }

    func stream(for playlistPath: String) async -> PlayerStream? { await base.stream(for: playlistPath) }
}

@MainActor
final class TestPlayer: PlayerHandle {
    let model: PlayerModel
    let engine: FakeEngine

    init(model: PlayerModel, engine: FakeEngine) {
        self.model = model
        self.engine = engine
    }
}

/// The screen as `PlayerScreen` drives it: one session over a stub server,
/// every player built through the factory recorded.
@MainActor
final class ScreenHarness {
    typealias Session = PlayerSession<TestPlayer>

    let server: PlayerServer
    let credentials = FakeCredentials(token: BearerToken(secret))
    let clock = ManualClock()
    let reports = Hold()
    let plays = Hold()
    let route: Int
    let opened: PlayerModel.Opening
    let backgroundTime: any BackgroundTime
    private(set) var builds: [Session.Build] = []
    private(set) var players: [TestPlayer] = []
    private(set) var session: Session!

    init(route: Int = 1305, opened: PlayerModel.Opening = .link, _ answers: [String: StubServer.Reply],
         activity: PlayerModel.Activity = .active, backgroundTime: any BackgroundTime = NoBackgroundTime()) {
        self.route = route
        self.opened = opened
        self.backgroundTime = backgroundTime
        server = PlayerServer(answers)
        session = Session(activity: activity) { [unowned self] build in self.make(build) }
    }

    private func make(_ build: Session.Build) -> TestPlayer? {
        builds.append(build)
        let episodeID: Int, title: String?, number: Int?, opening: PlayerModel.Opening
        switch build {
        case .route:
            (episodeID, title, number, opening) = (route, "Dandadan", nil, opened)
        case .link(let id, let name, let n):
            (episodeID, title, number, opening) = (id, name, n, .link)
        }
        let client = APIClient(address: server.server.address, credentials: credentials, configuration: server.server.configuration())
        let source = HoldingSource(
            base: APIPlayerSource(client: client, credentials: credentials), reports: reports, plays: plays)
        let engine = FakeEngine()
        let model = PlayerModel(
            episodeID: episodeID, title: title, number: number, opened: opening, source: source,
            engine: engine, clock: clock, backgroundTime: backgroundTime)
        let player = TestPlayer(model: model, engine: engine)
        players.append(player)
        return player
    }

    var current: TestPlayer? { session.current }

    /// Waits for the session's work and every player's requests.
    func settled() async {
        await session.settled()
        for player in players { await player.model.settled() }
        await session.settled()
    }

    /// Appears, opens, and plays the route's episode from where it opens.
    func playing() async -> TestPlayer {
        session.appear()
        await settled()
        let player = players[0]
        player.engine.ready(duration: 1420)
        player.engine.settle()
        await settled()
        return player
    }

    func playToTheEnd(_ player: TestPlayer) {
        player.engine.currentTime = 1419
        player.engine.tick(1, clock: clock)
        player.engine.end()
    }

    func keys() -> [String] { server.keys() }
    func reportIDs() -> [Int] { server.reports().compactMap { $0["episode_id"].map(Int.init) } }
}

// MARK: Fixtures

private let nextDownloading = #""next":{"id":1306,"number":6,"state":"downloading","ready":false,"fetchable":false}"#
private let nextReady = #""next":{"id":1306,"number":6,"state":"ready","ready":true,"fetchable":false}"#
private let episode6 = PlaybackFixtures.playReady.replacingOccurrences(of: "/media/1305/", with: "/media/1306/")
    .replacingOccurrences(of: #""id":1305,"number":5"#, with: #""id":1306,"number":6"#)

private func answers(progress: String = PlaybackFixtures.progressPlain) -> [String: StubServer.Reply] {
    [
        "GET \(playPath(1305))": .json(PlaybackFixtures.playReadyFresh.replacingOccurrences(of: nextDownloading, with: nextReady)),
        "POST \(progressPath)": .json(progress),
        "GET \(playPath(1306))": .json(episode6),
    ]
}

private let linkTo6 = ScreenHarness.Session.Build.link(episodeID: 1306, title: "Dandadan", number: 6)

// MARK: H1

@MainActor
@Suite("H1: no player is built or opened for a screen that has gone")
struct SessionGoneTests {
    @Test func aScreenThatLeftDuringTheDrainBuildsNothingUntilItIsBackAndThenOnceAsALink() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.reports.start()
        s.playToTheEnd(five)
        try await s.reports.arrived()          // the end report, slow
        five.model.playNext()                  // the viewer's tap
        s.session.disappear()                  // an iPad tab switch
        s.reports.release()
        await s.settled()
        #expect(s.builds == [.route])
        #expect(s.players.count == 1)
        #expect(!s.keys().contains("GET \(playPath(1306))"))
        #expect(Set(s.reportIDs()) == [1305])

        s.session.appear()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        let six = try #require(s.current)
        #expect(six.model.episodeID == 1306)
        #expect(six.model.opened == .link)
        #expect(six.engine.loaded.count == 1)
        // Again away and back: nothing more is built.
        s.session.disappear()
        s.session.appear()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        s.session.end()
        await s.settled()
    }

    @Test func aDismissalDuringTheDrainMeansNothingIsEverBuiltOrOpenedAgain() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.reports.start()
        s.playToTheEnd(five)
        try await s.reports.arrived()
        five.model.playNext()
        s.session.end()                        // the ✕, a pop
        s.reports.release()
        await s.settled()
        s.session.appear()
        s.clock.advance(by: 60)
        await s.settled()
        #expect(s.builds == [.route])
        #expect(!s.keys().contains("GET \(playPath(1306))"))
        #expect(five.model.phase == .closed)
    }

    @Test func endBeforeTheFirstAppearanceBuildsNothing() async {
        let s = ScreenHarness(answers())
        s.session.end()
        s.session.appear()
        await s.settled()
        #expect(s.builds.isEmpty)
        #expect(s.keys().isEmpty)
    }

    @Test func aCountdownAndTwoTapsRacingBuildOneNextPlayer() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.settled()
        s.clock.advance(by: 10)                // the countdown hands over
        five.model.playNext()                  // and the viewer taps, twice
        five.model.playNext()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        #expect(s.players.count == 2)
        #expect(s.keys().filter { $0 == "GET \(playPath(1306))" }.count == 1)
        // The finished episode's reports were all on the wire before the read.
        let keys = s.keys()
        let read = try #require(keys.firstIndex(of: "GET \(playPath(1306))"))
        let lastReport = try #require(keys.lastIndex(of: "POST \(progressPath)"))
        #expect(lastReport < read)
        s.session.end()
        await s.settled()
    }

    @Test func theCountdownAloneAdvancesOnceTheEndReportIsAnswered() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.settled()
        s.clock.advance(by: 10)
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        #expect(five.model.phase == .closed)
        #expect(s.current?.model.opened == .link)
        #expect(!s.keys().contains { $0.hasSuffix("/demand") })
        s.session.end()
        await s.settled()
    }
}

// MARK: S1

@MainActor
@Suite("S1: nothing counts down or plays off the screen")
struct SessionOffTheScreenTests {
    @Test func theAppLeavingWithinTheCountdownMeansNoAdvanceAndNoNextRead() async throws {
        let time = RecordingBackgroundTime()
        let s = ScreenHarness(answers(), backgroundTime: time)
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.settled()
        s.clock.advance(by: 4)
        s.session.activityChanged(from: .active, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .background)
        await s.settled()
        // The held background time runs out; the clock goes on.
        s.clock.advance(by: 120)
        await s.settled()
        #expect(s.builds == [.route])
        #expect(!s.keys().contains("GET \(playPath(1306))"))
        s.session.activityChanged(from: .background, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .active)
        s.clock.advance(by: 60)
        await s.settled()
        #expect(s.builds == [.route])
        let card = try #require(five.model.endCard)
        #expect(card.secondsLeft == nil)
        // The tap is how it moves on now.
        five.model.playNext()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        s.session.end()
        await s.settled()
    }

    @Test func aCountdownThatReachedZeroIsDeclinedWhenTheScreenLeavesDuringTheDrain() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.reports.start()
        s.playToTheEnd(five)
        try await s.reports.arrived()
        s.clock.advance(by: 10)                // zero, while the answer is out
        #expect(five.model.nextPlayer?.automatic == true)
        s.session.disappear()
        s.reports.release()
        await s.settled()
        s.session.appear()
        await s.settled()
        #expect(s.builds == [.route])
        #expect(five.model.nextPlayer == nil)
        #expect(five.model.endCard?.secondsLeft == nil)
        #expect(five.model.endCard?.primary == .next(episodeID: 1306, number: 6))
        s.session.end()
        await s.settled()
    }

    @Test func thePlayerIsNotVisibleTheCountdownNeverStarts() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()
        await s.settled()
        let flushed = s.server.reports().count
        // The last frames play out somewhere nobody sees: the engine ends.
        five.engine.onEvent?(.ended)
        s.clock.advance(by: 30)
        await s.settled()
        #expect(five.model.countdownLeft == nil)
        // A hidden player's end is ignored: no end report, no card (T1).
        #expect(!five.model.hasEnded)
        #expect(s.server.reports().count == flushed)
        #expect(s.builds == [.route])
        s.session.end()
        await s.settled()
    }

    @Test func aPlayerBuiltWhileTheAppIsAwayStartsBackgroundedAndPlaysOnTheReturn() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.reports.start()
        s.playToTheEnd(five)
        try await s.reports.arrived()
        five.model.playNext()
        s.session.activityChanged(from: .active, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .background)
        s.reports.release()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        let six = try #require(s.current)
        // Its `/play` is read, but a ready stream is loaded only on the
        // return (S1, second review).
        #expect(s.keys().filter { $0 == "GET \(playPath(1306))" }.count == 1)
        #expect(six.engine.loaded.isEmpty)
        six.engine.tick(30, clock: s.clock)
        await s.settled()
        #expect(!six.engine.calls.contains("play"))
        #expect(!six.model.isPlaying)
        #expect(!s.reportIDs().contains(1306))
        s.session.activityChanged(from: .background, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .active)
        await s.settled()
        #expect(s.keys().filter { $0 == "GET \(playPath(1306))" }.count == 2)
        #expect(six.engine.loaded.count == 1)
        six.engine.ready(duration: 1420)
        six.engine.settle()
        await s.settled()
        #expect(six.engine.calls.contains("play"))
        #expect(s.reportIDs().contains(1306))
        s.session.end()
        await s.settled()
    }
}

// MARK: S2

@MainActor
@Suite("S2: the end report's answer decides an automatic advance")
struct SessionEndAnswerTests {
    @Test func aLateRewatchEndedAnswerStopsTheAdvance() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.reports.start()
        s.playToTheEnd(five)
        try await s.reports.arrived()
        s.clock.advance(by: 10)                // zero before the answer
        s.server.answer("POST \(progressPath)", .json(PlaybackFixtures.progressRewatchEnded))
        s.reports.release()
        await s.settled()
        #expect(five.model.passEnded)
        #expect(s.builds == [.route])
        #expect(!s.keys().contains("GET \(playPath(1306))"))
        #expect(five.model.phase == .playing)
        #expect(five.model.endCard?.secondsLeft == nil)
        s.clock.advance(by: 30)
        await s.settled()
        #expect(s.builds == [.route])
        s.session.end()
        await s.settled()
    }

    @Test func aFailedEndReportNeverAdvancesByItselfButTheTapDoes() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.server.answer("POST \(progressPath)", .json(500, #"{"detail":"down"}"#))
        s.playToTheEnd(five)
        await s.settled()
        s.clock.advance(by: 30)
        await s.settled()
        #expect(s.builds == [.route])
        five.model.playNext()
        await s.settled()
        #expect(s.builds == [.route, linkTo6])
        s.session.end()
        await s.settled()
    }
}

// MARK: M2

@MainActor
@Suite("M2: a disappearance that is not a dismissal hides the player, never closes it")
struct SessionHiddenTests {
    @Test func aPlayPressStillDemandsOnceWhenTheScreenLeftBeforeTheAnswer() async throws {
        let s = ScreenHarness(route: 1309, opened: .playPress, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
        ])
        s.plays.start()
        s.session.appear()
        try await s.plays.arrived()
        s.session.disappear()
        s.plays.release()
        await s.settled()
        #expect(s.server.writes() == ["POST \(demandPath(1309))"])
        s.session.appear()
        await s.settled()
        s.clock.advance(by: 10)
        await s.settled()
        #expect(s.server.writes() == ["POST \(demandPath(1309))"])
        #expect(s.builds == [.route])
        s.session.end()
        await s.settled()
    }

    @Test func hidingMidPlaybackPausesWithOneReportAndShowingResumes() async throws {
        let s = ScreenHarness([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ])
        let five = await s.playing()
        five.engine.tick(3, clock: s.clock)
        await s.settled()
        let before = s.server.reports().count
        s.session.disappear()
        await s.settled()
        #expect(s.server.reports().count == before + 1)
        #expect(s.server.reports().last?["position_s"] == 615.5)
        #expect(!five.model.isPlaying)
        #expect(five.engine.calls.last == "pause")
        five.engine.deliver()
        s.clock.advance(by: 120)
        await s.settled()
        #expect(s.server.reports().count == before + 1)
        #expect(five.model.phase == .playing)

        s.session.appear()
        await s.settled()
        five.engine.deliver()
        #expect(five.model.isPlaying)
        five.engine.tick(10, clock: s.clock)
        await s.settled()
        #expect(s.server.reports().count > before + 1)
        #expect(s.builds == [.route])
        s.session.end()
        await s.settled()
        #expect(five.model.phase == .closed)
    }
}

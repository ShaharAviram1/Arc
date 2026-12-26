import ArcAPI
import ArcTestSupport
import Foundation
import Synchronization
import Testing
@testable import ArcPlayback

// The second review of the player's session (M23 T6b): an episode nobody is
// watching never plays, reports, completes or advances — whatever order the
// view's calls land in. The calls below are made WITHOUT settling between
// them (as SwiftUI can deliver them in one turn), and only then is
// everything let run.

// MARK: Fixtures

private let nextDownloading = #""next":{"id":1306,"number":6,"state":"downloading","ready":false,"fetchable":false}"#
private let nextReady = #""next":{"id":1306,"number":6,"state":"ready","ready":true,"fetchable":false}"#
private let episode6 = PlaybackFixtures.playReady.replacingOccurrences(of: "/media/1305/", with: "/media/1306/")
    .replacingOccurrences(of: #""id":1305,"number":5"#, with: #""id":1306,"number":6"#)

private func answers() -> [String: StubServer.Reply] {
    [
        "GET \(playPath(1305))": .json(PlaybackFixtures.playReadyFresh.replacingOccurrences(of: nextDownloading, with: nextReady)),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        "GET \(playPath(1306))": .json(episode6),
    ]
}

private let linkTo6 = ScreenHarness.Session.Build.link(episodeID: 1306, title: "Dandadan", number: 6)

extension ScreenHarness {
    /// Lets everything run: the session's and the players' work, and every
    /// engine's seeks and play/pause events, until quiet.
    func drained() async {
        for _ in 0..<4 {
            await settled()
            for player in players { player.engine.settle() }
        }
        await settled()
    }
}

// MARK: B1

@MainActor
@Suite("B1: a return and a hide in one turn never leave a hidden player playing")
struct SessionReturnRaceTests {
    /// After the last hide: nothing plays, nothing more is reported, the end
    /// sends nothing and counts nothing down, and no next episode is read or
    /// built.
    private func expectSilent(_ s: ScreenHarness, _ five: TestPlayer, callsAtHide: Int, reportsAfterFlush: Int) async {
        #expect(!s.session.onScreen)
        #expect(!five.engine.playing)
        #expect(!five.engine.calls[callsAtHide...].contains("play"))
        five.engine.tick(30, clock: s.clock)
        s.clock.advance(by: 60)
        await s.drained()
        #expect(s.server.reports().count == reportsAfterFlush)
        s.playToTheEnd(five)
        s.clock.advance(by: 30)
        await s.drained()
        #expect(s.server.reports().count == reportsAfterFlush)
        #expect(five.model.countdownLeft == nil)
        #expect(s.builds == [.route])
        #expect(!s.keys().contains("GET \(playPath(1306))"))
    }

    @Test func appearThenDisappearInOneTurn() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()
        await s.drained()
        let reports = s.server.reports().count
        s.session.appear()
        let calls = five.engine.calls.count
        s.session.disappear()
        await s.drained()
        // The hide's single flush, if the return had moved anything.
        let flushed = s.server.reports().count
        #expect(flushed <= reports + 1)
        await expectSilent(s, five, callsAtHide: calls, reportsAfterFlush: flushed)
        s.session.end()
        await s.drained()
    }

    @Test func activeThenBackgroundInOneTurn() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()                  // hidden first: it would resume
        s.session.activityChanged(from: .active, to: .background)
        s.session.appear()                     // visible again, the app away
        await s.drained()
        let reports = s.server.reports().count
        s.session.activityChanged(from: .background, to: .active)
        let calls = five.engine.calls.count
        s.session.activityChanged(from: .active, to: .background)
        await s.drained()
        let flushed = s.server.reports().count
        #expect(flushed <= reports + 1)
        await expectSilent(s, five, callsAtHide: calls, reportsAfterFlush: flushed)
        s.session.end()
        await s.drained()
    }

    @Test func disappearAppearDisappearInOneTurn() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        five.engine.tick(3, clock: s.clock)
        await s.drained()
        let reports = s.server.reports().count
        s.session.disappear()
        s.session.appear()
        let calls = five.engine.calls.count
        s.session.disappear()
        await s.drained()
        let flushed = s.server.reports().count
        #expect(flushed == reports + 1)
        await expectSilent(s, five, callsAtHide: calls, reportsAfterFlush: flushed)
        s.session.end()
        await s.drained()
    }

    // The mirrors: ending visible and active, the player is playing again.

    @Test func disappearThenAppearInOneTurnPlays() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()
        s.session.appear()
        await s.drained()
        #expect(five.engine.playing)
        #expect(five.model.isPlaying)
        s.session.end()
        await s.drained()
    }

    @Test func appearDisappearAppearInOneTurnPlays() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()
        await s.drained()
        s.session.appear()
        s.session.disappear()
        s.session.appear()
        await s.drained()
        #expect(five.engine.playing)
        #expect(five.model.isPlaying)
        s.session.end()
        await s.drained()
    }

    @Test func hiddenAwayAndBackInOneTurnPlays() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.session.disappear()
        s.session.activityChanged(from: .active, to: .background)
        s.session.appear()
        s.session.activityChanged(from: .background, to: .active)
        await s.drained()
        #expect(five.engine.playing)
        #expect(five.model.isPlaying)
        s.session.end()
        await s.drained()
    }
}

// MARK: B1, every order

/// `/play` and the reports, answered in memory (thousands of sessions).
final class MemorySource: PlayerSource, Sendable {
    let info: PlayInfo
    private let counts = Mutex<(plays: Int, reports: Int)>((0, 0))

    init(_ json: String) {
        // swiftlint:disable:next force_try
        info = try! ArcJSON.decoder().decode(PlayInfo.self, from: Data(json.utf8))
    }

    var plays: Int { counts.withLock { $0.plays } }
    var reports: Int { counts.withLock { $0.reports } }

    func play(_ episodeID: Int) async throws(APIError) -> PlayInfo {
        counts.withLock { $0.plays += 1 }
        return info
    }

    func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult {
        counts.withLock { $0.reports += 1 }
        // swiftlint:disable:next force_try
        return try! ArcJSON.decoder().decode(ProgressResult.self, from: Data(PlaybackFixtures.progressPlain.utf8))
    }

    func demand(_ episodeID: Int) async throws(APIError) -> DemandResult { throw .cancelled }

    func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult { throw .cancelled }

    func stream(for playlistPath: String) async -> PlayerStream? {
        PlayerStream(url: URL(string: "https://arc.test\(playlistPath)")!, cookies: [])
    }
}

@MainActor
@Suite("B1: every order of up to five view events")
struct SessionEveryOrderTests {
    enum Event: CaseIterable {
        case appear, disappear, active, inactive, background
    }

    static func sequences(upTo length: Int) -> [[Event]] {
        var all: [[Event]] = []
        var level: [[Event]] = [[]]
        for _ in 0..<length {
            level = level.flatMap { prefix in Event.allCases.map { prefix + [$0] } }
            all += level
        }
        return all
    }

    @Test func aPlayingEngineIsAlwaysOnScreenAndAShownOneThatWasPlayingPlays() async {
        var failures: [String] = []
        let all = Self.sequences(upTo: 5)
        #expect(all.count == 3905)  // 5 + 25 + 125 + 625 + 3125
        for events in all {
            if let failure = await Self.run(events) { failures.append(failure) }
            if failures.count >= 5 { break }
        }
        #expect(failures.isEmpty, "\(failures)")
    }

    /// One session playing the route on screen, then `events` with no
    /// settling, then everything let run. nil if the invariant held.
    static func run(_ events: [Event]) async -> String? {
        let source = MemorySource(PlaybackFixtures.playReady)
        let clock = ManualClock()
        let engine = FakeEngine()
        let model = PlayerModel(episodeID: 1305, opened: .link, source: source, engine: engine, clock: clock)
        let session = PlayerSession<TestPlayer>(activity: .active) { _ in TestPlayer(model: model, engine: engine) }
        func drain() async {
            for _ in 0..<4 {
                await session.settled()
                await model.settled()
                engine.settle()
            }
            await session.settled()
            await model.settled()
        }
        session.appear()
        await drain()
        engine.ready(duration: 1420)
        engine.settle()
        await drain()
        guard engine.playing, session.onScreen else { return "\(events): never started" }

        var activity = PlayerModel.Activity.active
        // Playing that the viewer did not stop: a hide keeps it for the
        // return, leaving the app from the screen does not (no resume).
        var wants = true
        for event in events {
            let was = session.onScreen
            switch event {
            case .appear: session.appear()
            case .disappear: session.disappear()
            case .active, .inactive, .background:
                let new: PlayerModel.Activity = event == .active ? .active : event == .inactive ? .inactive : .background
                session.activityChanged(from: activity, to: new)
                activity = new
            }
            if was, !session.onScreen, event == .background { wants = false }
        }
        await drain()
        let onScreen = session.onScreen
        var said: [String] = []
        if engine.playing, !onScreen { said.append("plays off the screen") }
        if onScreen, wants, !engine.playing { said.append("stuck paused on the screen") }
        if !onScreen {
            let reports = source.reports
            engine.tick(30, clock: clock)
            clock.advance(by: 60)
            await drain()
            if source.reports != reports { said.append("reported off the screen") }
        }
        session.end()
        await drain()
        return said.isEmpty ? nil : "\(events): \(said.joined(separator: ", "))"
    }
}

// MARK: S1

private let searching = PlaybackFixtures.playSearchingDemanded

@MainActor
@Suite("S1: a hidden player neither polls nor loads")
struct SessionHiddenPollTests {
    @Test func aHiddenWaitingPlayerReadsNothingAndLoadsOnlyOnTheReturn() async {
        let s = ScreenHarness(route: 1309, ["GET \(playPath(1309))": .json(searching)])
        s.session.appear()
        await s.drained()
        let nine = s.players[0]
        #expect(nine.model.phase == .waiting)
        #expect(s.keys() == ["GET \(playPath(1309))"])
        s.session.disappear()
        // It became ready meanwhile: nobody is there to see it.
        s.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        s.clock.advance(by: 120)
        await s.drained()
        #expect(s.keys() == ["GET \(playPath(1309))"])
        #expect(nine.engine.loaded.isEmpty)
        #expect(nine.model.phase == .waiting)

        s.session.appear()
        await s.drained()
        #expect(s.keys() == ["GET \(playPath(1309))", "GET \(playPath(1309))"])
        #expect(nine.engine.loaded.count == 1)
        #expect(nine.model.phase == .playing)
        #expect(s.server.writes().isEmpty)
        s.session.end()
        await s.drained()
    }

    @Test func onTheReturnOneReadThenThePollGoesOn() async {
        let s = ScreenHarness(route: 1309, ["GET \(playPath(1309))": .json(searching)])
        s.session.appear()
        await s.drained()
        s.session.disappear()
        s.clock.advance(by: 120)
        await s.drained()
        #expect(s.keys().count == 1)
        s.session.appear()
        await s.drained()
        #expect(s.keys().count == 2)
        s.clock.advance(by: PendingRules.pollInterval)
        await s.drained()
        #expect(s.keys().count == 3)
        s.session.end()
        await s.drained()
    }

    @Test func aHiddenLivePlayersPollStopsAndResumes() async {
        let s = ScreenHarness(route: 1306, [
            "GET \(playPath(1306))": .json(PlaybackFixtures.playLive),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ])
        s.session.appear()
        await s.drained()
        let six = s.players[0]
        #expect(six.model.liveActive)
        s.clock.advance(by: PendingRules.livePollInterval)
        await s.drained()
        #expect(s.keys().filter { $0.hasPrefix("GET ") }.count == 2)
        s.session.disappear()
        s.clock.advance(by: 120)
        await s.drained()
        #expect(s.keys().filter { $0.hasPrefix("GET ") }.count == 2)
        s.session.appear()
        await s.drained()
        #expect(s.keys().filter { $0.hasPrefix("GET ") }.count == 3)
        s.clock.advance(by: PendingRules.livePollInterval)
        await s.drained()
        #expect(s.keys().filter { $0.hasPrefix("GET ") }.count == 4)
        s.session.end()
        await s.drained()
    }
}

// MARK: M1

@MainActor
@Suite("M1: an automatic advance is decided and made on the screen, or not at all")
struct SessionAutomaticAdvanceTests {
    /// The screen goes the moment the finished player closes: the automatic
    /// advance was already decided and made on the screen, so the next
    /// player exists, hidden; nothing was stored to autoplay later.
    @Test func aHideAsTheFinishedPlayerClosesStoresNothingAutomatic() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.drained()
        let session = s.session!
        withObservationTracking { _ = five.model.phase } onChange: {
            Task { @MainActor in session.disappear() }
        }
        s.clock.advance(by: 10)
        await s.drained()
        #expect(five.model.phase == .closed)
        #expect(s.builds == [.route, linkTo6])
        let six = try #require(s.current)
        #expect(!six.engine.playing)
        #expect(!s.reportIDs().contains(1306))
        s.session.appear()
        await s.drained()
        #expect(s.builds == [.route, linkTo6])
        s.session.end()
        await s.drained()
    }

    /// Hidden when the automatic advance is decided: declined, the finished
    /// player stays open with its card and Next, and the return builds
    /// nothing.
    @Test func hiddenAtTheDecisionTheCardStaysWithNext() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.drained()
        s.clock.advance(by: 10)                // zero: handed over
        s.session.disappear()                  // before the decision runs
        await s.drained()
        #expect(five.model.phase == .playing)
        #expect(five.model.nextPlayer == nil)
        s.session.appear()
        s.clock.advance(by: 30)
        await s.drained()
        #expect(s.builds == [.route])
        #expect(five.model.endCard?.secondsLeft == nil)
        #expect(five.model.endCard?.primary == .next(episodeID: 1306, number: 6))
        five.model.playNext()
        await s.drained()
        #expect(s.builds == [.route, linkTo6])
        s.session.end()
        await s.drained()
    }

    /// A tap is the viewer's: remembered while hidden, built as a link on
    /// the return.
    @Test func aTappedNextStoredWhileHiddenIsBuiltOnTheReturnAsALink() async throws {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        s.playToTheEnd(five)
        await s.drained()
        five.model.playNext()
        s.session.disappear()
        await s.drained()
        #expect(s.builds == [.route])
        s.session.appear()
        await s.drained()
        #expect(s.builds == [.route, linkTo6])
        #expect(s.current?.model.opened == .link)
        s.session.end()
        await s.drained()
    }
}

// MARK: M3

@MainActor
@Suite("M3: a session released without end() closes its player")
struct SessionReleaseTests {
    @Test func releasingTheSessionClosesTheModel() async {
        let source = MemorySource(PlaybackFixtures.playLive)
        let clock = ManualClock()
        let engine = FakeEngine()
        let model = PlayerModel(episodeID: 1306, opened: .link, source: source, engine: engine, clock: clock)
        weak var gone: PlayerSession<TestPlayer>?
        do {
            let session = PlayerSession<TestPlayer>(activity: .active) { _ in TestPlayer(model: model, engine: engine) }
            gone = session
            session.appear()
            await session.settled()
            await model.settled()
            engine.ready(duration: .nan)
            engine.settle()
            await model.settled()
            #expect(model.phase == .playing)
        }
        for _ in 0..<1000 where gone != nil { await Task.yield() }
        #expect(gone == nil)
        await model.settled()
        let reports = source.reports
        #expect(model.phase == .closed)
        #expect(engine.unloaded == 1)
        #expect(clock.pending == 0)
        clock.advance(by: 60)
        await model.settled()
        #expect(source.reports == reports)
        #expect(source.plays == 1)
    }
}

// MARK: T1

@MainActor
@Suite("T1: an end that arrives for a hidden player sends nothing")
struct SessionHiddenEndTests {
    @Test func aHiddenPlayersEndSendsNoReportAndCountsNothingDown() async {
        let s = ScreenHarness(answers())
        let five = await s.playing()
        five.engine.tick(3, clock: s.clock)
        await s.drained()
        s.session.disappear()
        await s.drained()
        let reports = s.server.reports().count
        five.engine.currentTime = 1420
        five.engine.onEvent?(.ended)
        s.clock.advance(by: 30)
        await s.drained()
        #expect(s.server.reports().count == reports)
        #expect(!five.model.hasEnded)
        #expect(five.model.countdownLeft == nil)
        #expect(s.builds == [.route])
        s.session.end()
        await s.drained()
    }
}

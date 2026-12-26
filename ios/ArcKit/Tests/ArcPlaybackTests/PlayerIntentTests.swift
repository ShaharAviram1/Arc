import ArcAPI
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// The third review of the player's session (M23 T6b): whether a player
// plays when it is visible again follows the USER's intent (`wantsPlay`),
// never the engine's late status events. The engine says `.playing` and
// `.paused` a hop after it was asked (AVPlayer's KVO), so the tests below
// deliver those events between the view's calls, not only at the end.

private func readyAnswers() -> [String: StubServer.Reply] {
    [
        "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
    ]
}

// MARK: S2 (a), M1: a user's pause survives a hide

@MainActor
@Suite("M1: a user's pause, delivered or not, is never resumed by a return")
struct UserPauseSurvivesHideTests {
    /// Plays, pauses by the user's tap (its `.paused` delivered or still on
    /// its way), then hides and shows the screen in one turn or two.
    private func check(pauseDelivered: Bool, sameTurn: Bool) async {
        let s = ScreenHarness(readyAnswers())
        let five = await s.playing()
        #expect(five.engine.playing)
        five.model.togglePlay()
        if pauseDelivered { five.engine.deliver() }
        let atPause = five.engine.calls.count
        s.session.disappear()
        if !sameTurn { await s.drained() }
        s.session.appear()
        await s.drained()
        #expect(s.session.onScreen)
        #expect(!five.engine.playing)
        #expect(!five.model.isPlaying)
        #expect(!five.engine.calls[atPause...].contains("play"))
        // Still the user's to start: one tap plays.
        five.model.togglePlay()
        await s.drained()
        #expect(five.engine.playing)
        s.session.end()
        await s.drained()
    }

    @Test func aDeliveredPauseThenHideAndShowInOneTurn() async {
        await check(pauseDelivered: true, sameTurn: true)
    }

    @Test func aDeliveredPauseThenHideAndShowInTwoTurns() async {
        await check(pauseDelivered: true, sameTurn: false)
    }

    @Test func aPauseNotYetDeliveredThenHideAndShowInOneTurn() async {
        await check(pauseDelivered: false, sameTurn: true)
    }

    @Test func aPauseNotYetDeliveredThenHideAndShowInTwoTurns() async {
        await check(pauseDelivered: false, sameTurn: false)
    }
}

// MARK: S1: a stale `.paused` never clears the user's wish to play

@MainActor
@Suite("S1: a late engine event never leaves a visible player stuck paused")
struct StaleEngineEventTests {
    @Test func aLatePausedBetweenShowAndHideDoesNotLoseThePlayback() async {
        let s = ScreenHarness(readyAnswers())
        let five = await s.playing()
        s.session.disappear()                   // pause asked: `.paused` queued
        s.session.appear()                      // play asked: `.playing` queued
        #expect(five.engine.deliverOne() == .paused)   // the hide's, late
        s.session.disappear()                   // before the show's `.playing`
        #expect(!five.engine.playing)
        five.engine.deliver()                   // the show's `.playing`, while hidden
        #expect(!five.engine.playing)
        await s.settled()
        s.session.appear()
        await s.drained()
        #expect(s.session.onScreen)
        #expect(five.engine.playing)
        #expect(five.model.isPlaying)
        s.session.end()
        await s.drained()
    }
}

// MARK: M2: after the app's background, only a player never started starts

@MainActor
@Suite("M2: after the app was away nothing autoplays, but a player that never started does")
struct AppBackgroundReturnTests {
    private func away(_ s: ScreenHarness) {
        s.session.activityChanged(from: .active, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .background)
    }

    private func back(_ s: ScreenHarness) {
        s.session.activityChanged(from: .background, to: .inactive)
        s.session.activityChanged(from: .inactive, to: .active)
    }

    @Test func aPlayingPlayerDoesNotResumeAfterTheAppWasAway() async {
        let s = ScreenHarness(readyAnswers())
        let five = await s.playing()
        away(s)
        let atAway = five.engine.calls.count
        await s.drained()
        back(s)
        await s.drained()
        #expect(!five.engine.playing)
        #expect(!five.engine.calls[atAway...].contains("play"))
        s.session.end()
        await s.drained()
    }

    @Test func anOpeningSeekThatLandsWhileAwayStartsOnTheReturn() async {
        let s = ScreenHarness(readyAnswers())
        s.session.appear()
        await s.drained()
        let five = s.players[0]
        five.engine.ready(duration: 1420)       // the opening seek goes out
        away(s)
        five.engine.completeSeek()              // lands while away
        await s.drained()
        #expect(!five.engine.playing)
        #expect(s.server.reports().isEmpty)
        back(s)
        await s.drained()
        #expect(five.engine.playing)
        s.session.end()
        await s.drained()
    }

    /// Its play was asked, its first `.playing` had not arrived: it never
    /// started, so the user's Play press is still the latest intent.
    @Test func aPlayerAskedToPlayButNotYetPlayingStartsOnTheReturn() async {
        let s = ScreenHarness(readyAnswers())
        s.session.appear()
        await s.drained()
        let five = s.players[0]
        five.engine.ready(duration: 1420)
        five.engine.completeSeek()              // landed: play asked
        #expect(five.engine.calls.last == "play")
        away(s)
        await s.drained()
        #expect(!five.engine.playing)
        #expect(s.server.reports().isEmpty)
        back(s)
        await s.drained()
        #expect(five.engine.playing)
        #expect(five.model.isPlaying)
        s.session.end()
        await s.drained()
    }

    /// Retry is a press too: a stream rebuilt by it and sent away before its
    /// first frame starts on the return.
    @Test func aRetriedStreamThatNeverStartedStartsOnTheReturn() async {
        let s = ScreenHarness(readyAnswers())
        let five = await s.playing()
        five.engine.onEvent?(.failed)
        #expect(five.model.phase == .failed(PendingRules.loadFailedBody))
        await five.model.retry()
        five.engine.ready(duration: 1420)
        away(s)
        await s.drained()
        #expect(!five.engine.playing)
        back(s)
        await s.drained()
        #expect(five.engine.playing)
        s.session.end()
        await s.drained()
    }
}

// MARK: S2 (e): a seek that lands while hidden

@MainActor
@Suite("S2: a seek that lands while hidden is reported once, with where it landed")
struct HiddenSeekTests {
    private func hiddenWithASeekLanded() async -> (ScreenHarness, TestPlayer, Int) {
        let s = ScreenHarness(readyAnswers())
        let five = await s.playing()
        five.engine.tick(3, clock: s.clock)
        await s.drained()
        five.model.seek(to: 700)                // in flight
        s.session.disappear()
        await s.settled()
        let afterHide = s.server.reports().count
        five.engine.completeSeek()              // lands while hidden
        five.engine.deliver()
        s.clock.advance(by: 60)
        await s.settled()
        #expect(s.server.reports().count == afterHide)
        return (s, five, afterHide)
    }

    @Test func onTheReturn() async {
        let (s, five, afterHide) = await hiddenWithASeekLanded()
        s.session.appear()
        await s.drained()
        #expect(five.engine.playing)
        s.session.end()
        await s.drained()
        #expect(s.server.reports()[afterHide...].map { $0["position_s"] } == [700])
    }

    @Test func onClose() async {
        let (s, _, afterHide) = await hiddenWithASeekLanded()
        s.session.end()
        await s.drained()
        #expect(s.server.reports()[afterHide...].map { $0["position_s"] } == [700])
    }
}

// MARK: S2 (f): a failed automatic demand is not repeated by a return

@MainActor
@Suite("S2: the return's re-read after a failed Play-press demand never demands")
struct FailedDemandReturnTests {
    @Test func aFailedFirstDemandThenHideAndReturnSendsNoSecond() async {
        let s = ScreenHarness(route: 1309, opened: .playPress, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(500, #"{"detail":"boom"}"#),
        ])
        s.session.appear()
        await s.drained()
        let nine = s.players[0]
        #expect(s.server.writes() == ["POST \(demandPath(1309))"])
        #expect(nine.model.fetchError == PendingRules.demandFailed)
        s.session.disappear()
        await s.drained()
        s.session.appear()
        await s.drained()
        s.clock.advance(by: 30)
        await s.drained()
        #expect(s.keys().filter { $0 == "GET \(playPath(1309))" }.count >= 2)
        #expect(s.server.writes() == ["POST \(demandPath(1309))"])
        s.session.end()
        await s.drained()
    }
}

// MARK: S2 (d): every start state, view events and late engine events

/// A small deterministic generator (SplitMix64) for the sampled orders.
struct SplitMix64: RandomNumberGenerator {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

@MainActor
@Suite("S2: from every start state, view events and late engine events in any order")
struct IntentEveryOrderTests {
    enum Start: CaseIterable {
        case playing, userPaused, pausePending, midOpening, notReady, endCard
    }

    /// `inactive` is left out: the session ignores it (the B1 every-order
    /// test covers it). `engine` lets the engine take its next step: a
    /// queued `.playing` / `.paused`, else a pending seek lands, else a
    /// loaded item becomes ready.
    enum Event: CaseIterable {
        case appear, disappear, active, background, engine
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

    /// Every order up to four events from each start state, the S1 order,
    /// and a fixed-seed sample of orders five to eight long (the full
    /// product up to five takes over 5 s).
    static func orders(for start: Start) -> [[Event]] {
        var random = SplitMix64(seed: 0x4152_4332_3354_3662 &+ UInt64(Start.allCases.firstIndex(of: start)!))
        let sampled = (0..<700).map { _ in
            (0..<Int.random(in: 5...8, using: &random)).map { _ in Event.allCases.randomElement(using: &random)! }
        }
        return sequences(upTo: 4) + [[.disappear, .appear, .engine, .disappear, .appear]] + sampled
    }

    @Test func theUsersIntentDecidesAndAHiddenPlayerIsSilent() async {
        #expect(Self.sequences(upTo: 4).count == 780)  // 5 + 25 + 125 + 625
        var failures: [String] = []
        for start in Start.allCases {
            for events in Self.orders(for: start) {
                if let failure = await Self.run(start, events) { failures.append(failure) }
                if failures.count >= 5 { break }
            }
        }
        #expect(failures.isEmpty, "\(failures)")
    }

    /// One session from `start`, then `events` with no task let run between
    /// them, then everything drained. nil if every invariant held.
    static func run(_ start: Start, _ events: [Event]) async -> String? {
        let source = MemorySource(PlaybackFixtures.playReady)
        let clock = ManualClock()
        let engine = FakeEngine()
        let model = PlayerModel(episodeID: 1305, opened: .link, source: source, engine: engine, clock: clock)
        let session = PlayerSession<TestPlayer>(activity: .active) { _ in TestPlayer(model: model, engine: engine) }
        func tasks() async {
            await session.settled()
            await model.settled()
            await session.settled()
        }
        func drain() async {
            for _ in 0..<4 {
                await tasks()
                if !engine.loaded.isEmpty, engine.duration.isNaN { engine.ready(duration: 1420) }
                engine.settle()
            }
            await tasks()
        }

        session.appear()
        await tasks()
        switch start {
        case .notReady:
            guard engine.loaded.count == 1, engine.duration.isNaN else { return "\(start): not loaded" }
        case .midOpening:
            engine.ready(duration: 1420)
            guard engine.pendingSeeks.count == 1 else { return "\(start): no opening seek" }
        case .playing, .userPaused, .pausePending, .endCard:
            engine.ready(duration: 1420)
            engine.settle()
            await tasks()
            guard engine.playing, model.isPlaying else { return "\(start): never started" }
            switch start {
            case .userPaused:
                model.togglePlay()
                engine.deliver()
            case .pausePending:
                model.togglePlay()
                guard model.isPlaying, engine.queuedEvents == 1 else { return "\(start): pause not pending" }
            case .endCard:
                engine.currentTime = 1419
                engine.tick(1, clock: clock)
                engine.end()
                await tasks()
                guard model.endCardShown else { return "\(start): no end card" }
            default:
                break
            }
        }

        var said: [String] = []
        // What the user wants, by the rule: the opening's intent until a
        // pause tap or the end; the app's background clears it once
        // playback has started.
        var wants = start == .playing || start == .midOpening || start == .notReady
        var started = start != .midOpening && start != .notReady
        var activity = PlayerModel.Activity.active
        for event in events {
            let was = session.onScreen
            let sent = model.reportsSent
            switch event {
            case .appear: session.appear()
            case .disappear: session.disappear()
            case .active, .background:
                let new: PlayerModel.Activity = event == .active ? .active : .background
                session.activityChanged(from: activity, to: new)
                activity = new
            case .engine:
                if engine.queuedEvents > 0 {
                    engine.deliverOne()
                } else if !engine.pendingSeeks.isEmpty {
                    engine.completeSeek()
                } else if !engine.loaded.isEmpty, engine.duration.isNaN {
                    engine.ready(duration: 1420)
                }
            }
            let now = session.onScreen
            if model.isPlaying { started = true }
            if was, !now, event == .background, started { wants = false }
            if engine.playing, !now { said.append("plays off the screen after \(event)") }
            if !model.wantsPlay, engine.playing { said.append("plays unwanted after \(event)") }
            let more = model.reportsSent - sent
            if was, !now, more > 1 { said.append("\(more) reports at the hide") }
            if !was, more > 0 { said.append("reported off the screen at \(event)") }
            if !said.isEmpty { break }
        }

        let offAtEnd = !session.onScreen
        let sentAtEnd = model.reportsSent
        await drain()
        let onScreen = session.onScreen
        if offAtEnd, model.reportsSent != sentAtEnd { said.append("reported off the screen while draining") }
        if engine.playing, !onScreen { said.append("plays off the screen") }
        if model.wantsPlay != wants { said.append("intent \(model.wantsPlay), expected \(wants)") }
        if onScreen, wants, !engine.playing || !model.isPlaying { said.append("stuck paused on the screen") }
        if !model.wantsPlay, engine.playing { said.append("plays unwanted") }
        if !onScreen {
            let reports = model.reportsSent
            engine.tick(30, clock: clock)
            clock.advance(by: 60)
            await drain()
            if model.reportsSent != reports { said.append("reported off the screen") }
            if engine.playing { said.append("plays off the screen later") }
        }
        session.end()
        await drain()
        return said.isEmpty ? nil : "\(start) \(events): \(said.joined(separator: ", "))"
    }
}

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

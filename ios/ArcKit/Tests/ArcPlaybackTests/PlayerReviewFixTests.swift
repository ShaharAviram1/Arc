import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// The T6b review's model-level findings (M23 T6b review fixes): the
// countdown off the screen (S1), a failed end report (S2), stale cues after
// Retry (M1) and a tick during a seek in flight (M3). The screen-level ones
// (H1, S1's born-in-the-background player, S2's late answer, M2) are in
// PlayerSessionTests.

private let nextDownloading = #""next":{"id":1306,"number":6,"state":"downloading","ready":false,"fetchable":false}"#
private let nextReady = #""next":{"id":1306,"number":6,"state":"ready","ready":true,"fetchable":false}"#

private func freshWithReadyNext() -> String {
    PlaybackFixtures.playReadyFresh.replacingOccurrences(of: nextDownloading, with: nextReady)
}

@MainActor
private func playingFresh(_ progress: StubServer.Reply = .json(PlaybackFixtures.progressPlain)) async -> Harness {
    let h = makePlayer([
        "GET \(playPath(1305))": .json(freshWithReadyNext()),
        "POST \(progressPath)": progress,
        "GET \(playPath(1306))": .json(PlaybackFixtures.playReady),
    ])
    await h.model.open()
    h.engine.ready(duration: 1420)
    h.engine.settle()
    await h.model.settled()
    return h
}

@MainActor
private func playToTheEnd(_ h: Harness) async {
    h.engine.currentTime = 1419
    h.engine.tick(1, clock: h.clock)
    h.engine.end()
    await h.model.settled()
}

@MainActor
@Suite("S1: the countdown never runs off the screen")
struct CountdownOffTheScreenTests {
    @Test func leavingTheAppStopsTheCountdownAndTheCardStaysWithoutOne() async throws {
        let time = RecordingBackgroundTime()
        let h = makePlayer([
            "GET \(playPath(1305))": .json(freshWithReadyNext()),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ], backgroundTime: time)
        time.server = h.server
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        await h.model.settled()
        await playToTheEnd(h)
        #expect(h.model.countdownLeft == 10)
        h.clock.advance(by: 3)
        h.model.enterBackground()
        await h.model.settled()
        #expect(h.model.countdownLeft == nil)
        // The held background time runs out; no countdown is left to fire.
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.model.nextPlayer == nil)
        await h.model.enterForeground()
        // Back: the card is still up, with no countdown; it does not restart.
        let card = try #require(h.model.endCard)
        #expect(card.secondsLeft == nil)
        #expect(card.primary == .next(episodeID: 1306, number: 6))
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.model.nextPlayer == nil)
        #expect(!h.server.keys().contains("GET \(playPath(1306))"))
        // The tap still moves on.
        h.model.playNext()
        #expect(h.model.nextPlayer?.episodeID == 1306)
        h.model.close()
        await h.model.settled()
    }

    @Test func aTickThatFiresWhileBackgroundedDoesNothing() async {
        let h = await playingFresh()
        await playToTheEnd(h)
        // The timer was already scheduled; it fires after the app left.
        h.model.enterBackground()
        h.clock.advance(by: 20)
        #expect(h.model.nextPlayer == nil)
        h.model.close()
        await h.model.settled()
    }
}

@MainActor
@Suite("S2: a failed end report never advances by itself")
struct FailedEndReportTests {
    @Test func theCountdownStopsWhenTheEndReportFailsAndTheTapStillWorks() async throws {
        let h = await playingFresh()
        h.server.answer("POST \(progressPath)", .json(500, #"{"detail":"boom"}"#))
        await playToTheEnd(h)
        #expect(h.model.countdownLeft == nil)
        h.clock.advance(by: 20)
        await h.model.settled()
        #expect(h.model.nextPlayer == nil)
        #expect(!h.model.mayAdvanceAutomatically)
        let card = try #require(h.model.endCard)
        #expect(card.primary == .next(episodeID: 1306, number: 6))
        h.model.playNext()
        let next = try #require(h.model.nextPlayer)
        #expect(next.episodeID == 1306)
        #expect(!next.automatic)
        #expect(next.opened == .link)
        h.model.close()
        await h.model.settled()
    }
}

@MainActor
@Suite("M1: no cue of an earlier stream on the new one")
struct StaleCueTests {
    @Test func aFailureClearsTheCuesAndABatchBeforeTheRetriedStreamIsReadyIsDropped() async {
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ])
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        await h.model.settled()
        h.engine.show([SubtitleCue("Old line")])
        #expect(h.model.cues.map(\.text) == ["Old line"])
        h.engine.onEvent?(.failed)
        #expect(h.model.cues.isEmpty)
        await h.model.retry()
        #expect(h.model.phase == .playing)
        #expect(h.engine.loaded.count == 2)
        // A batch the old item queued before it was let go, arriving now.
        h.engine.show([SubtitleCue("Old line")])
        #expect(h.model.cues.isEmpty)
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.show([SubtitleCue("New line")])
        #expect(h.model.cues.map(\.text) == ["New line"])
        h.model.close()
        await h.model.settled()
    }
}

@MainActor
@Suite("M3: a tick during a seek in flight reports where the playhead landed")
struct SeekInFlightTests {
    @Test func theTargetIsNeverReportedBeforeTheSeekLands() async throws {
        let h = await playingFresh()
        h.engine.seekMovesPlayheadAtOnce = true
        h.engine.tick(12, clock: h.clock)
        await h.model.settled()
        let landed = try #require(h.server.reports().last?["position_s"])
        #expect(landed > 0 && landed < 20)
        let before = h.server.reports().count
        h.model.seek(to: 1000)
        // AVPlayer already says 1000; the seek has not landed. The 10 s tick fires.
        h.engine.tick(10, clock: h.clock)
        await h.model.settled()
        let during = h.server.reports().dropFirst(before).compactMap { $0["position_s"] }
        #expect(during.allSatisfy { $0 < 100 }, "reported an in-flight target: \(during)")
        h.engine.completeSeek()
        h.clock.advance(by: ProgressReporter.seekDebounce)
        await h.model.settled()
        #expect(h.server.reports().last?["position_s"] == 1000)
        h.model.close()
        await h.model.settled()
    }
}

import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// The opening of a stream, against an engine as asynchronous as AVPlayer
// (FakeEngine): an EVENT playlist opens at its live edge, seeks complete
// later, `.playing` arrives later. Playback starts, and the reporter is
// armed, only after the opening seek completed; until then nothing the
// engine says about its playhead reaches the server (FR-N3 items 2, 3, 6;
// FR-S3, FR-S4).

/// Episode 6 streaming with its download at 92 % of the expected 1440 s.
private func liveAt92(resume: Double?) -> String {
    PlaybackFixtures.playLive
        .replacingOccurrences(of: #""front_seconds":300.0"#, with: #""front_seconds":1324.8"#)
        .replacingOccurrences(of: #""resume_position":750.0"#, with: resume.map { #""resume_position":\#($0)"# } ?? #""resume_position":null"#)
}

private let liveEdge = 1323.8

@MainActor
private func openLive(resume: Double?) async -> Harness {
    let h = makePlayer(episodeID: 1306, [
        "GET \(playPath(1306))": .json(liveAt92(resume: resume)),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
    ])
    h.engine.loadsAt = liveEdge
    h.engine.seekableEnds = [1324.8]
    await h.model.open()
    h.engine.ready(duration: .nan)
    return h
}

private let readyAnswers: [String: StubServer.Reply] = [
    "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
    "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
]

@MainActor
@Suite("Opening seek first (S1)")
struct OpeningSeekFirst {
    @Test(arguments: [nil, 750.0] as [Double?])
    func aLiveStreamsFirstReportIsTheResumeTargetNeverTheEdge(resume: Double?) async {
        let h = await openLive(resume: resume)
        // Whatever AVPlayer says before the opening seek lands is not a
        // position the viewer chose.
        h.engine.deliver()
        h.engine.onEvent?(.time(liveEdge))
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        #expect(h.model.position == (resume ?? 0))
        h.engine.settle()
        h.engine.tick(1, clock: h.clock)
        await h.model.settled()
        #expect(h.server.reports().first?["position_s"] == (resume ?? 0))
        #expect(h.server.reports().allSatisfy { ($0["position_s"] ?? 0) < 1000 })
        h.model.close()
        await h.model.settled()
        #expect(h.server.reports().allSatisfy { ($0["position_s"] ?? 0) < 1000 })
    }

    @Test func aVODResumeIsReportedFromTheResumeNotFromZero() async {
        let h = makePlayer(readyAnswers)
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.deliver()
        h.engine.onEvent?(.time(0))
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        #expect(h.model.position == 612.5)
        h.engine.settle()
        await h.model.settled()
        #expect(h.server.reports().map { $0["position_s"] } == [612.5])
        h.model.close()
        await h.model.settled()
    }

    @Test func aPlayingEventBeforeTheOpeningSeekCompletesSendsNothing() async {
        let h = await openLive(resume: 750)
        h.engine.onEvent?(.playing)
        h.engine.tick(12, clock: h.clock)
        h.model.enterBackground()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
    }

    @Test func aFailedOpeningSeekSendsNothingAndOffersRetry() async {
        let h = await openLive(resume: 750)
        h.engine.completeSeek(finished: false)
        h.engine.deliver()
        h.engine.tick(12, clock: h.clock)
        await h.model.settled()
        #expect(h.model.phase == .failed(PendingRules.loadFailedBody))
        #expect(!h.engine.calls.contains("play"))
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
    }
}

@MainActor
@Suite("Leaving after a Retry (S2)")
struct LeavingAfterRetry {
    /// Plays from 612.5 for 4 s, fails, and is retried: a fresh item that
    /// has not become ready (its playhead is 0).
    private func failedAndRetried() async -> Harness {
        let h = makePlayer(readyAnswers)
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.tick(4, clock: h.clock)
        await h.model.settled()
        h.engine.onEvent?(.failed)
        await h.model.retry()
        #expect(h.engine.loaded.count == 2)
        #expect(h.engine.currentTime == 0)
        return h
    }

    @Test func closingBeforeTheNewItemIsReadyNeverReportsZero() async {
        let h = await failedAndRetried()
        h.model.close()
        await h.model.settled()
        let positions = h.server.reports().compactMap { $0["position_s"] }
        #expect(!positions.contains(0))
        #expect(positions.last == 616.5)
    }

    @Test func backgroundingBeforeTheNewItemIsReadyNeverReportsZero() async {
        let h = await failedAndRetried()
        h.model.enterBackground()
        await h.model.settled()
        let positions = h.server.reports().compactMap { $0["position_s"] }
        #expect(!positions.contains(0))
        h.model.close()
        await h.model.settled()
        #expect(!h.server.reports().compactMap { $0["position_s"] }.contains(0))
    }
}

@MainActor
@Suite("A failed stream stops reporting (M3)")
struct FailedStreamStopsReporting {
    @Test func theTimerStopsWhenPlaybackFails() async {
        let h = makePlayer(readyAnswers)
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.tick(3, clock: h.clock)
        await h.model.settled()
        let sent = h.server.reports().count
        h.engine.onEvent?(.failed)
        h.clock.advance(by: 60)
        await h.model.settled()
        #expect(h.server.reports().count == sent)
    }
}

@MainActor
@Suite("Ready while in the background (M4)")
struct ReadyWhileBackgrounded {
    @Test func anItemThatBecomesReadyInTheBackgroundWaitsForTheReturn() async {
        let h = makePlayer(readyAnswers)
        await h.model.open()
        h.model.enterBackground()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.tick(12, clock: h.clock)
        await h.model.settled()
        #expect(!h.engine.calls.contains("play"))
        #expect(!h.model.isPlaying)
        #expect(h.server.writes().isEmpty)
        await h.model.enterForeground()
        h.engine.settle()
        await h.model.settled()
        #expect(h.engine.calls.last == "play")
        #expect(h.model.isPlaying)
        #expect(h.server.reports().map { $0["position_s"] } == [612.5])
        h.model.close()
        await h.model.settled()
    }
}

/// Records background-time grants, and how many requests the server had
/// seen at each moment.
@MainActor
final class RecordingBackgroundTime: BackgroundTime {
    var server: PlayerServer?
    private(set) var events: [(String, Int)] = []
    private var next = 0

    func begin(name: String) -> BackgroundTimeToken? {
        next += 1
        events.append(("begin \(next)", server?.requests.count ?? -1))
        return BackgroundTimeToken(next)
    }

    func end(_ token: BackgroundTimeToken) {
        events.append(("end \(token.raw)", server?.requests.count ?? -1))
    }

    var names: [String] { events.map(\.0) }
}

@MainActor
@Suite("Background time for the last report (S3)")
struct BackgroundTimeForTheLastReport {
    private func playingWith(_ progress: StubServer.Reply, hold: (key: String, gate: Gate)? = nil) async -> (Harness, RecordingBackgroundTime) {
        let time = RecordingBackgroundTime()
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": progress,
        ], hold: hold, backgroundTime: time)
        time.server = h.server
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        await h.model.settled()
        h.engine.tick(3, clock: h.clock)
        return (h, time)
    }

    @Test func leavingTheAppHoldsTimeUntilTheReportHasGone() async throws {
        let (h, time) = await playingWith(.json(PlaybackFixtures.progressPlain))
        let before = h.server.requests.count
        h.model.enterBackground()
        await h.model.settled()
        #expect(time.names == ["begin 1", "end 1"])
        #expect(time.events.first?.1 == before)
        #expect(time.events.last?.1 == before + 1)
        #expect(h.server.reports().last?["position_s"] == 615.5)
    }

    @Test func theTimeIsGivenBackOnceWhenTheReportFails() async {
        let (h, time) = await playingWith(.json(503, #"{"detail":"down"}"#))
        h.model.enterBackground()
        await h.model.settled()
        #expect(time.names == ["begin 1", "end 1"])
        #expect(h.server.reports().last?["position_s"] == 615.5)
        h.model.close()
        await h.model.settled()
        #expect(time.names == ["begin 1", "end 1"])
    }

    @Test func theTimeLastsUntilTheChainDrains() async throws {
        let gate = Gate()
        let time = RecordingBackgroundTime()
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ], hold: (key: "POST \(progressPath)", gate: gate), backgroundTime: time)
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()               // the play report, held at the gate
        try await gate.arrived(within: 60)
        h.engine.tick(3, clock: h.clock)
        h.model.enterBackground()       // the last report waits behind it
        #expect(time.names == ["begin 1"])
        gate.open()
        try await gate.arrived(within: 60)        // the last report, held in turn
        #expect(time.names == ["begin 1"])
        gate.open()
        await h.model.settled()
        #expect(time.names == ["begin 1", "end 1"])
        #expect(h.server.reports().map { $0["position_s"] } == [612.5, 615.5])
    }
}

@MainActor
@Suite("A demand answered after close (M1)")
struct DemandAnsweredAfterClose {
    @Test(arguments: [
        PlaybackFixtures.refusedCap,
        #"{"detail":{"code":"acquisition_paused","message":"Arc isn’t fetching anything right now."}}"#,
    ])
    func aRefusalAfterCloseChangesNothingAndPollsNothing(refusal: String) async throws {
        let gate = Gate()
        // Downloading for a window, so a cap refusal would otherwise poll.
        let downloading = PlaybackFixtures.playDownloadingDemanded.replacingOccurrences(of: #""demanded":true"#, with: #""demanded":false"#)
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(downloading),
            "POST \(demandPath(1309))": .json(409, refusal),
        ], hold: (key: "POST \(demandPath(1309))", gate: gate))
        await h.model.open()
        let model = h.model
        let press = Task { await model.pressFetch() }
        try await gate.arrived(within: 60)
        model.close()
        gate.open()
        await press.value
        h.clock.advance(by: 60)
        await model.settled()
        #expect(model.phase == .closed)
        #expect(model.refusal == nil)
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 1)
    }

    @Test func anAcceptanceAfterCloseReadsNothing() async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
        ], hold: (key: "POST \(demandPath(1309))", gate: gate))
        await h.model.open()
        let model = h.model
        let press = Task { await model.pressFetch() }
        try await gate.arrived(within: 60)
        model.close()
        gate.open()
        await press.value
        h.clock.advance(by: 60)
        await model.settled()
        #expect(model.phase == .closed)
        #expect(!model.demandAccepted)
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == 1)
    }
}

@MainActor
@Suite("A completion the server counted (M5)")
struct CompletionShowsOnTheControl {
    @Test func aNewCompletionOffersTheUnmarkAndSendsNothingForIt() async {
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressCompleted),
            "DELETE \(watchedPath(1305))": .json(PlaybackFixtures.unmarkWatched),
        ])
        await h.model.open()
        #expect(h.model.watchedButtonLabel == PlayerModel.markWatchedLabel)
        h.engine.ready(duration: 1420)
        h.engine.settle()
        await h.model.settled()
        #expect(h.model.watched)
        #expect(h.model.watchedButtonLabel == PlayerModel.markUnwatchedLabel)
        #expect(h.server.writes() == ["POST \(progressPath)"])
        // The press is now the un-mark.
        await h.model.toggleWatched()
        #expect(h.server.writes() == ["POST \(progressPath)", "DELETE \(watchedPath(1305))"])
        h.model.close()
        await h.model.settled()
    }

    @Test func aRewatchPassCompletionLeavesTheControlAsItWas() async {
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressRewatching),
        ])
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        await h.model.settled()
        #expect(!h.model.watched)
        #expect(h.model.watchedButtonLabel == PlayerModel.markWatchedLabel)
        h.model.close()
        await h.model.settled()
    }
}

@MainActor
@Suite("One stream at a time (M6)")
struct OneStreamAtATime {
    @Test func aPollAndTheReturnBothSeeingThePlaylistLoadOnce() async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playSearchingDemanded)],
                           hold: (key: "GET \(playPath(1309))", gate: gate))
        let model = h.model
        let opening = Task { await model.open() }
        try await gate.arrived(within: 60)
        gate.open()
        await opening.value
        #expect(model.phase == .waiting)
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        h.clock.advance(by: PendingRules.pollInterval)       // the poll's read
        try await gate.arrived(within: 60)
        let back = Task { await model.enterForeground() }    // the return's read
        try await gate.arrived(within: 60)
        gate.open()
        gate.open()
        await back.value
        await model.settled()
        #expect(model.phase == .playing)
        #expect(h.engine.loaded.count == 1)
        model.close()
    }
}

@MainActor
@Suite("The return to the foreground (M2)")
struct ReturnToTheForeground {
    /// The scene goes active → inactive → background, and back through
    /// inactive: the return is seen, and a waiting episode is read again.
    @Test func aRealTripToTheBackgroundIsTheReturn() async {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched)])
        await h.model.open()
        await h.model.activityChanged(from: .active, to: .inactive)
        await h.model.activityChanged(from: .inactive, to: .background)
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        await h.model.activityChanged(from: .background, to: .inactive)
        #expect(h.server.keys().count == 1)
        await h.model.activityChanged(from: .inactive, to: .active)
        #expect(h.server.keys() == ["GET \(playPath(1309))", "GET \(playPath(1309))"])
        #expect(h.model.phase == .playing)
        #expect(h.server.writes().isEmpty)
        h.model.close()
    }

    /// An inactive moment alone (a banner, the app switcher) is no return.
    @Test func anInactiveMomentIsNotAReturn() async {
        let h = makePlayer(episodeID: 1309, ["GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched)])
        await h.model.open()
        await h.model.activityChanged(from: .active, to: .inactive)
        await h.model.activityChanged(from: .inactive, to: .active)
        #expect(h.server.keys().count == 1)
        h.model.close()
    }

    /// A stream that became ready in the background plays on the return.
    @Test func aStreamReadyInTheBackgroundPlaysOnTheReturn() async {
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ])
        await h.model.open()
        await h.model.activityChanged(from: .active, to: .inactive)
        await h.model.activityChanged(from: .inactive, to: .background)
        h.engine.ready(duration: 1420)
        h.engine.settle()
        #expect(!h.engine.calls.contains("play"))
        await h.model.activityChanged(from: .background, to: .inactive)
        await h.model.activityChanged(from: .inactive, to: .active)
        h.engine.settle()
        await h.model.settled()
        #expect(h.model.isPlaying)
        #expect(h.server.reports().map { $0["position_s"] } == [612.5])
        h.model.close()
        await h.model.settled()
    }
}

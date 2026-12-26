import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// PlayerModel against a stub server (fixtures from the server's own models)
// and a fake engine; time moves only through the manual clock. Translated
// web cases are named per group. The safety suites — what the player may
// send, and when — are `DemandSafety`, `WriteSafety` and `ReportTiming`.

private let readyAnswers: [String: StubServer.Reply] = [
    "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
    "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
]

@MainActor
private func opened(_ answers: [String: StubServer.Reply] = readyAnswers, episodeID: Int = 1305,
                    outbox: any OutboxHandoff = NoOutbox()) async -> Harness {
    let h = makePlayer(episodeID: episodeID, answers, outbox: outbox)
    await h.model.open()
    return h
}

/// Opens playReady and starts playback from the resume (612.5 s): the
/// opening seek lands, then `.playing` arrives.
@MainActor
private func playing(_ answers: [String: StubServer.Reply] = readyAnswers, outbox: any OutboxHandoff = NoOutbox()) async -> Harness {
    let h = await opened(answers, outbox: outbox)
    h.engine.ready(duration: 1420)
    h.engine.settle()
    await h.model.settled()
    return h
}

@MainActor
@Suite("PlayerModel: loading and playback")
struct PlayerModelLoadingTests {
    @Test func opensAReadyEpisodeWithTheSessionCookieOnTheAsset() async throws {
        let h = await opened()
        #expect(h.model.phase == .playing)
        #expect(h.server.keys() == ["GET \(playPath(1305))"])
        #expect(h.server.requests[0].header("Authorization") == "Bearer \(secret)")
        let stream = try #require(h.engine.loaded.first)
        #expect(stream.url.absoluteString == "https://\(h.server.server.host)/media/1305/index.m3u8")
        let cookie = try #require(stream.cookies.first)
        #expect(cookie.name == "arc_session")
        #expect(cookie.value == secret)
        #expect(cookie.domain == h.server.server.host)
        #expect(cookie.path == "/")
        #expect(cookie.isSecure)
        #expect(h.model.title == "Dandadan")
        #expect(h.model.episodeLabel == "Episode 5")
    }

    @Test func resumesFromTheServersPositionThenPlaysOnItsOwn() async {
        let h = await playing()
        #expect(h.engine.calls == ["load", "seek 612.5", "play"])
        #expect(h.model.isPlaying)
        #expect(h.model.resumedAt == 612.5)
        // The notice takes itself away after five seconds.
        h.engine.tick(5, clock: h.clock)
        #expect(h.model.resumedAt == nil)
        h.model.close()
        await h.model.settled()
    }

    @Test func startsAtZeroWithNothingToResume() async {
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReadyFresh),
            "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
        ])
        #expect(h.engine.calls == ["load", "play"])
        #expect(h.model.resumedAt == nil)
        h.model.close()
        await h.model.settled()
    }

    @Test func aDevicePositionNewerThanTheServersWins() async {
        struct Newer: DevicePositions {
            func position(for episodeID: Int) -> ResumeRule.DevicePosition? {
                ResumeRule.DevicePosition(position: 900, duration: 1420, writtenAt: Date(timeIntervalSince1970: 1_798_300_000))
            }
            func isQueued(_ episodeID: Int) -> Bool { false }
        }
        let h = makePlayer(readyAnswers, devicePositions: Newer())
        await h.model.open()
        h.engine.ready(duration: 1420)
        #expect(h.engine.calls == ["load", "seek 900.0"])
        h.engine.settle()
        #expect(h.engine.calls == ["load", "seek 900.0", "play"])
        h.model.close()
        await h.model.settled()
    }

    @Test func aNotFoundEpisodeSaysSoAndRetryOnlyReads() async {
        let h = await opened([:])
        #expect(h.model.phase == .notFound)
        await h.model.retry()
        #expect(h.model.phase == .notFound)
        #expect(h.server.keys() == ["GET \(playPath(1305))", "GET \(playPath(1305))"])
    }

    @Test func aFailedLoadOffersARetryThatReadsAgain() async {
        let h = await opened(["GET \(playPath(1305))": .json(500, #"{"detail":"boom"}"#)])
        #expect(h.model.phase == .failed(PendingRules.loadFailedBody))
        h.server.answer("GET \(playPath(1305))", .json(PlaybackFixtures.playReady))
        await h.model.retry()
        #expect(h.model.phase == .playing)
        #expect(h.server.writes().isEmpty)
    }

    @Test func aTripCopyOnlyEpisodeSaysToKeepItOfflineFirst() async {
        let h = await opened(["GET \(playPath(1309))": .json(PlaybackFixtures.playOfflineOnly)], episodeID: 1309)
        #expect(h.model.phase == .offlineOnly)
        #expect(h.engine.loaded.isEmpty)
    }

    @Test func a401OnPlayEndsTheSessionThroughTheCredentialStore() async {
        let h = await opened(["GET \(playPath(1305))": .json(401, #"{"detail":"not authenticated"}"#)])
        #expect(await h.credentials.rejections == [BearerToken(secret)])
        #expect(h.model.phase == .failed(PendingRules.loadFailedBody))
    }

    @Test func a401OnAReportEndsTheSessionThroughTheCredentialStore() async {
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(401, #"{"detail":"not authenticated"}"#),
        ])
        #expect(h.server.writes() == ["POST \(progressPath)"])
        #expect(await h.credentials.rejections == [BearerToken(secret)])
        h.model.close()
        await h.model.settled()
    }

    @Test func aPlaybackFailureRetriesFromWhereTheReporterWas() async {
        let h = await playing()
        h.engine.tick(4, clock: h.clock)
        h.engine.onEvent?(.failed)
        #expect(h.model.phase == .failed(PendingRules.loadFailedBody))
        await h.model.retry()
        #expect(h.model.phase == .playing)
        h.engine.ready(duration: 1420)
        h.engine.settle()
        #expect(h.engine.calls.suffix(3) == ["load", "seek 616.5", "play"])
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().allSatisfy { $0 == "POST \(progressPath)" })
    }

    @Test func mediaPathsComeOnlyFromArcsMediaRoutes() {
        let address = ServerAddress(string: "https://arc.example")!
        #expect(APIPlayerSource.mediaURL("/media/1305/index.m3u8", on: address)?.absoluteString
            == "https://arc.example/media/1305/index.m3u8")
        #expect(APIPlayerSource.mediaURL("https://evil.example/media/1/index.m3u8", on: address) == nil)
        #expect(APIPlayerSource.mediaURL("/api/episodes/1/play", on: address) == nil)
        #expect(APIPlayerSource.mediaURL("/media/../api/x", on: address) == nil)
        #expect(APIPlayerSource.mediaURL("/media//evil.example/x", on: address) == nil)
        #expect(APIPlayerSource.mediaURL("/media/1/index.m3u8?x=1", on: address) == nil)
    }
}

// MARK: Reports: the payload and when they are sent (FR-S3, FR-N3 item 3)

@MainActor
@Suite("PlayerModel: report timing")
struct ReportTiming {
    /// The full set of non-GET requests for a scripted session: open a ready
    /// episode, play, pause, seek, leave the app, close. Exactly the
    /// progress reports, with the web's body.
    @Test func aScriptedSessionSendsExactlyTheProgressReports() async throws {
        let h = await playing()
        h.engine.tick(10.5, clock: h.clock)       // the 10 s report
        h.model.togglePlay()                      // pause
        h.engine.deliver()
        h.model.seek(to: 700)                     // a settled seek
        h.engine.settle()
        h.clock.advance(by: ProgressReporter.seekDebounce)
        h.model.enterBackground()                 // nothing new to say
        h.model.close()                           // nothing new to say
        await h.model.settled()

        #expect(h.server.writes() == Array(repeating: "POST \(progressPath)", count: 4))
        let reports = h.server.reports()
        #expect(reports.map { $0["position_s"] } == [612.5, 622.5, 623, 700])
        #expect(reports.allSatisfy { $0["episode_id"] == 1305 && $0["duration_s"] == 1420 })
        #expect(reports.allSatisfy { $0.keys.sorted() == ["duration_s", "episode_id", "position_s"] })
        let first = try #require(h.server.requests.first { $0.request.httpMethod == "POST" })
        #expect(first.header("Origin") == "https://\(h.server.server.host)")
        #expect(first.header("Content-Type") == "application/json")
        #expect(h.engine.calls.last == "unload")
    }

    @Test func noReportBeforePlaybackActuallyStarts() async {
        let h = makePlayer(readyAnswers)
        h.engine.refusesPlay = true
        await h.model.open()
        h.engine.ready(duration: 1420)            // the resume seek happens
        h.engine.settle()
        h.engine.tick(30, clock: h.clock)
        h.model.seek(to: 800)
        h.engine.settle()
        h.clock.advance(by: 1)
        h.model.enterBackground()
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
    }

    @Test func noReportAfterCloseBeyondTheFinalOne() async {
        let h = await playing()
        h.engine.tick(3, clock: h.clock)
        h.model.close()                           // the final report: 615.5
        await h.model.settled()
        let sent = h.server.reports().count
        h.clock.advance(by: 60)
        h.model.enterBackground()
        h.model.togglePlay()
        h.model.seek(to: 100)
        await h.model.toggleWatched()
        await h.model.settled()
        #expect(h.server.reports().count == sent)
        #expect(h.server.reports().last?["position_s"] == 615.5)
        #expect(h.server.writes() == Array(repeating: "POST \(progressPath)", count: sent))
    }

    @Test func noReportWhilePausedBeyondThePauseReport() async {
        let h = await playing()
        h.model.togglePlay()
        h.engine.deliver()
        await h.model.settled()
        let sent = h.server.reports().count
        h.engine.tick(60, clock: h.clock)
        await h.model.settled()
        #expect(h.server.reports().count == sent)
        h.model.close()
        await h.model.settled()
        #expect(h.server.reports().count == sent)
    }

    @Test func leavingTheAppPausesAndSavesThePosition() async {
        let h = await playing()
        h.engine.tick(3, clock: h.clock)
        h.model.enterBackground()
        await h.model.settled()
        #expect(!h.model.isPlaying)
        #expect(h.engine.calls.last == "pause")
        #expect(h.server.reports().map { $0["position_s"] } == [612.5, 615.5])
        h.model.close()
        await h.model.settled()
        #expect(h.server.reports().count == 2)
    }

    @Test func theEndSendsTheFinalReport() async {
        let h = await playing()
        h.engine.currentTime = 1420
        h.engine.end()
        await h.model.settled()
        #expect(h.model.hasEnded)
        #expect(h.server.reports().last?["position_s"] == 1420)
        let sent = h.server.reports().count
        h.model.close()
        await h.model.settled()
        #expect(h.server.reports().count == sent)
    }
}

// MARK: Completion and rewatch answers (Player.test.tsx receipts; FR-S4, FR-W7)

@MainActor
@Suite("PlayerModel: completion and rewatch")
struct CompletionAnswers {
    private func answering(_ progress: String) async -> Harness {
        await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(progress),
        ])
    }

    @Test func aNewCompletionShowsTheReceiptForFourSeconds() async {
        let h = await answering(PlaybackFixtures.progressCompleted)
        #expect(h.model.receipt == PlayerModel.markedWatched)
        h.engine.tick(4, clock: h.clock)
        #expect(h.model.receipt == nil)
        h.model.close()
        await h.model.settled()
    }

    /// A rewatch pass touches no list: no receipt, nothing about the entry.
    @Test func aRewatchPassCompletionChangesNothingAndSaysNothing() async {
        let h = await answering(PlaybackFixtures.progressRewatching)
        #expect(h.model.receipt == nil)
        #expect(h.model.watchedOverride == nil)
        #expect(!h.model.passEnded)
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().allSatisfy { $0 == "POST \(progressPath)" })
    }

    @Test func theEndOfAPassShowsThePassMessageAndNoListChange() async {
        let h = await answering(PlaybackFixtures.progressRewatchEnded)
        #expect(h.model.receipt == PlayerModel.rewatchFinished)
        #expect(h.model.passEnded)
        #expect(h.model.watchedOverride == nil)
        #expect(!h.model.watched)
        h.engine.tick(5, clock: h.clock)
        #expect(h.model.receipt == PlayerModel.rewatchFinished)
        h.engine.tick(1, clock: h.clock)
        #expect(h.model.receipt == nil)
        h.model.close()
        await h.model.settled()
        #expect(h.server.writes().allSatisfy { $0 == "POST \(progressPath)" })
    }

    @Test func theReceiptRuleIsTheWebs() throws {
        func answer(_ json: String) throws -> ProgressResult {
            try ArcJSON.decoder().decode(ProgressResult.self, from: Data(json.utf8))
        }
        #expect(PlayerModel.receipt(for: try answer(PlaybackFixtures.progressPlain)) == nil)
        #expect(PlayerModel.receipt(for: try answer(PlaybackFixtures.progressCompleted)) == PlayerModel.markedWatched)
        #expect(PlayerModel.receipt(for: try answer(PlaybackFixtures.progressRewatching)) == nil)
        #expect(PlayerModel.receipt(for: try answer(PlaybackFixtures.progressRewatchEnded)) == PlayerModel.rewatchFinished)
    }

    @Test func threeFailedReportsInARowWarn() async {
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(503, #"{"detail":"down"}"#),
        ])
        h.engine.tick(20.5, clock: h.clock)
        await h.model.settled()
        #expect(h.model.progressFailures == 3)
        #expect(h.model.progressWarning == PlayerModel.progressUnsaved)
        h.model.dismissProgressWarning()
        #expect(h.model.progressWarning == nil)
        h.model.close()
        await h.model.settled()
    }
}

// MARK: Outbox handoff (ProgressReporter.test.ts 'when the report cannot go out (FR-S8)')

@MainActor
@Suite("PlayerModel: outbox handoff")
struct OutboxHandoffTests {
    @Test func aReportThatCannotGoOutIsHandedToTheOutbox() async {
        let outbox = RecordingOutbox()
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(503, #"{"detail":"down"}"#),
        ], outbox: outbox)
        h.model.close()
        await h.model.settled()
        // It failed for certain, so past the mark it could mint a completion.
        #expect(outbox.kept == [.position(episodeID: 1305, position: 612.5, duration: 1420, allowCompletion: true)])
    }

    @Test func aRefusedReportIsFinalAndNotKept() async {
        let outbox = RecordingOutbox()
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(422, #"{"detail":[{"loc":["body","duration_s"],"msg":"bad","type":"x"}]}"#),
        ], outbox: outbox)
        h.model.close()
        await h.model.settled()
        #expect(outbox.kept.isEmpty)
    }

    @Test func queuesNothingForAReportThatWentOut() async {
        let outbox = RecordingOutbox()
        let h = await playing(outbox: outbox)
        h.engine.tick(3, clock: h.clock)
        h.model.close()
        await h.model.settled()
        #expect(outbox.kept.isEmpty)
    }

    @Test func queuesNothingPastTheMarkOnceTheServerAnsweredCompleted() async {
        let outbox = RecordingOutbox()
        let h = await playing([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressCompleted),
        ], outbox: outbox)
        h.server.answer("POST \(progressPath)", .json(503, #"{"detail":"down"}"#))
        h.model.seek(to: 1350)
        h.engine.settle()
        h.clock.advance(by: ProgressReporter.seekDebounce)
        await h.model.settled()
        h.model.close()
        await h.model.settled()
        #expect(outbox.kept.isEmpty)
    }
}

// MARK: Live streams (Player.live.test.tsx; FR-P8, FR-N3 item 2)

@MainActor
@Suite("PlayerModel: live streams")
struct LiveStreamTests {
    private let answers: [String: StubServer.Reply] = [
        "GET \(playPath(1306))": .json(PlaybackFixtures.playLive),
        "POST \(progressPath)": .json(PlaybackFixtures.progressPlain),
    ]

    @Test func reportsTheExpectedDurationEvenWhenThePlayersLooksFinal() async {
        let h = makePlayer(episodeID: 1306, answers)
        await h.model.open()
        // AVPlayer opens an EVENT playlist at the live edge, with a finite
        // duration as long as what has downloaded.
        h.engine.seekableEnds = [300]
        h.engine.loadsAt = 299
        h.engine.ready(duration: 300)
        #expect(h.model.liveActive)
        #expect(h.model.duration == 1440)
        h.engine.settle()
        h.engine.tick(10.5, clock: h.clock)
        await h.model.settled()
        let reports = h.server.reports()
        #expect(!reports.isEmpty)
        #expect(reports.allSatisfy { $0["duration_s"] == 1440 })
        h.model.close()
        await h.model.settled()
        #expect(h.server.reports().allSatisfy { $0["duration_s"] == 1440 })
    }

    @Test func aResumePastTheFrontWaitsAndReportsTheResumePosition() async {
        let h = makePlayer(episodeID: 1306, answers)
        await h.model.open()
        h.engine.seekableEnds = [300]
        h.engine.ready(duration: .nan, at: 299)
        // The opening goes as far as the front allows; the resume waits.
        #expect(h.engine.calls == ["load", "seek 299.0"])
        #expect(h.model.pendingSeek == 750)
        #expect(h.model.resumedAt == nil)
        #expect(h.model.liveLine == "Downloading — 43 % · 12 seeders · will jump to 12:30")
        h.engine.settle()
        await h.model.settled()
        #expect(h.server.reports().first?["position_s"] == 750)

        // The front passes the target by six seconds: the jump, with its notice.
        h.engine.seekableEnds = [756]
        h.engine.tick(0.5, clock: h.clock)
        h.engine.settle()
        #expect(h.model.pendingSeek == nil)
        #expect(h.model.resumedAt == 750)
        #expect(h.engine.calls.contains("seek 750.0"))
        h.model.close()
        await h.model.settled()
    }

    @Test func aResumeBelowTheFrontSeeksBackFromTheLiveEdge() async {
        let h = makePlayer(episodeID: 1306, answers)
        await h.model.open()
        h.engine.seekableEnds = [900]
        h.engine.ready(duration: .nan, at: 899)
        #expect(h.engine.calls == ["load", "seek 750.0"])
        #expect(h.model.resumedAt == nil)
        h.engine.settle()
        #expect(h.engine.calls == ["load", "seek 750.0", "play"])
        #expect(h.model.resumedAt == 750)
        h.model.close()
        await h.model.settled()
    }

    @Test func withNothingToResumeALiveStreamStartsAtZeroNotTheEdge() async {
        let fresh = PlaybackFixtures.playLive.replacingOccurrences(of: #""resume_position":750.0"#, with: #""resume_position":null"#)
        let h = makePlayer(episodeID: 1306, ["GET \(playPath(1306))": .json(fresh), "POST \(progressPath)": .json(PlaybackFixtures.progressPlain)])
        await h.model.open()
        h.engine.seekableEnds = [300]
        h.engine.ready(duration: .nan, at: 299)
        #expect(h.engine.calls == ["load", "seek 0.0"])
        h.engine.settle()
        #expect(h.engine.calls == ["load", "seek 0.0", "play"])
        h.model.close()
        await h.model.settled()
    }

    @Test func aSeekPastTheFrontWaitsAndUserSeeksAreClamped() async {
        let h = makePlayer(episodeID: 1306, answers)
        await h.model.open()
        h.engine.seekableEnds = [300]
        h.engine.ready(duration: .nan, at: 299)
        h.engine.settle()
        h.engine.seekableEnds = [900]
        h.engine.tick(0.5, clock: h.clock)          // the resume jumps to 750
        h.engine.settle()
        h.model.seek(to: 1000)
        #expect(h.model.pendingSeek == 1000)
        // Never past the episode's expected length.
        h.model.seek(to: 5000)
        #expect(h.model.pendingSeek == 1440)
        h.model.seek(to: 100)
        #expect(h.model.pendingSeek == nil)
        #expect(h.engine.calls.last == "seek 100.0")
        h.model.close()
        await h.model.settled()
    }

    @Test func pollsPlayEveryFiveSecondsWhileLiveAndOnlyReads() async {
        let h = makePlayer(episodeID: 1306, answers)
        await h.model.open()
        h.engine.seekableEnds = [900]
        h.engine.ready(duration: .nan, at: 899)
        h.engine.settle()
        await h.model.settled()
        for _ in 0..<3 {
            h.engine.tick(5, clock: h.clock)
            await h.model.settled()
        }
        #expect(h.server.keys().filter { $0 == "GET \(playPath(1306))" }.count == 4)
        #expect(h.server.writes().allSatisfy { $0 == "POST \(progressPath)" })

        // Adopted: `live` gone, the poll stops, the expected duration stays
        // until the player's own is 90 % of it.
        h.server.answer("GET \(playPath(1306))", .json(PlaybackFixtures.playReady))
        h.engine.tick(5, clock: h.clock)
        await h.model.settled()
        #expect(!h.model.liveActive)
        #expect(h.model.duration == 1440)
        let gets = h.server.keys().filter { $0.hasPrefix("GET") }.count
        h.engine.tick(20, clock: h.clock)
        await h.model.settled()
        #expect(h.server.keys().filter { $0.hasPrefix("GET") }.count == gets)
        h.model.close()
        await h.model.settled()
    }

    @Test func saysFewSeedersUntilDismissed() async {
        let few = PlaybackFixtures.playLive.replacingOccurrences(of: #""seeders":12"#, with: #""seeders":2"#)
        let h = makePlayer(episodeID: 1306, ["GET \(playPath(1306))": .json(few)])
        await h.model.open()
        #expect(h.model.fewSeedersNote == LiveWindow.fewSeedersNote)
        h.model.dismissFewSeeders()
        #expect(h.model.fewSeedersNote == nil)
        h.model.close()
    }
}

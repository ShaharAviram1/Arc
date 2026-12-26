import ArcAPI
import Foundation
import Testing
@testable import ArcPlayback

// The player's pure rules, translated from the web suites named per group.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try ArcJSON.decoder().decode(type, from: Data(json.utf8))
}

// MARK: client/src/player/ProgressReporter.test.ts — describe('resolveDuration')

@Suite("DurationRule.resolve (ProgressReporter.test.ts resolveDuration)")
struct ResolveDurationTests {
    @Test func takesTheServerDurationWhileLiveEvenOverAFiniteMediaDuration() {
        #expect(DurationRule.resolve(media: 300, server: 1440, live: true) == 1440)
    }

    @Test func neverReportsTheMediaDurationWhileLive() {
        for media in [300, 1440, 2000, Double.nan, .infinity, 0] {
            #expect(DurationRule.resolve(media: media, server: 1440, live: true) == 1440)
        }
        // A server with no duration yet gives 0, which the API refuses.
        #expect(DurationRule.resolve(media: 300, server: 0, live: true) == 0)
    }

    @Test func keepsPreferringTheMediaDurationWhenNotLive() {
        #expect(DurationRule.resolve(media: 1436.8, server: 1420) == 1436.8)
        #expect(DurationRule.resolve(media: 1436.8, server: 1420, live: false) == 1436.8)
        #expect(DurationRule.resolve(media: 300, server: 1440, live: false) == 300)
    }

    @Test func fallsBackToTheServerDurationWhenTheMediaHasNone() {
        #expect(DurationRule.resolve(media: .nan, server: 1420) == 1420)
        #expect(DurationRule.resolve(media: .infinity, server: 1420) == 1420)
        #expect(DurationRule.resolve(media: 0, server: 1420) == 1420)
        #expect(DurationRule.resolve(media: -1, server: 0) == 0)
    }
}

// MARK: client/src/player/liveSeek.test.ts — describe('measureDuration (FR-S4)')

@Suite("DurationRule.measure (liveSeek.test.ts measureDuration)")
struct MeasureDurationTests {
    @Test func isTheServersWhileLiveWhateverThePlayerSays() {
        #expect(DurationRule.measure(media: 300, fallback: 1440, live: true, seenExpected: 1440) == 1440)
        // FR-N3 item 2: even when the player's looks final.
        #expect(DurationRule.measure(media: 1436.8, fallback: 1440, live: true, seenExpected: 1440) == 1440)
    }

    @Test func afterAdoptionRefusesAStaleShortDurationUntilNinetyPercent() {
        #expect(DurationRule.measure(media: 1200, fallback: 1440, live: false, seenExpected: 1440) == 1440)
        #expect(DurationRule.measure(media: .nan, fallback: 0, live: false, seenExpected: 1440) == 1440)
        #expect(DurationRule.measure(media: 1296, fallback: 1440, live: false, seenExpected: 1440) == 1296)
        #expect(DurationRule.measure(media: 1450, fallback: 1440, live: false, seenExpected: 1440) == 1450)
    }

    @Test func isTheMediasOwnOnAPlayerThatNeverSawLive() {
        #expect(DurationRule.measure(media: 1436.8, fallback: 1400, live: false, seenExpected: nil) == 1436.8)
        #expect(DurationRule.measure(media: .infinity, fallback: 1400, live: false, seenExpected: nil) == 1400)
    }

    @Test func crossesCompletionAtNinetyPercent() {
        #expect(DurationRule.crossesCompletion(position: 1296, duration: 1440))
        #expect(!DurationRule.crossesCompletion(position: 1295, duration: 1440))
        #expect(!DurationRule.crossesCompletion(position: 10, duration: 0))
    }
}

// MARK: client/src/player/liveSeek.test.ts

@Suite("LiveWindow (liveSeek.test.ts)")
struct LiveWindowTests {
    typealias Plan = LiveWindow.SeekPlan

    @Test(arguments: [
        // (target, front, now, pending)
        (750.0, 300.0, 299.0, 750.0 as Double?),
        (100, 300, 100, nil),
        // Exactly at the edge is immediate; a hair past it waits.
        (299, 300, 299, nil),
        (299.5, 300, 299, 299.5),
        // Nothing downloaded yet: wait at zero.
        (10, 0, 0, 10),
        (0, 0, 0, nil),
        // Below zero is zero; a non-number is zero.
        (-5, 300, 0, nil),
        (.nan, 300, 0, nil),
    ])
    func planSeek(_ target: Double, _ front: Double, _ now: Double, _ pending: Double?) {
        #expect(LiveWindow.planSeek(target, front: front) == Plan(now: now, pending: pending))
    }

    @Test func isTheExampleInThePlan() {
        #expect(LiveWindow.planSeek(750, front: 300) == Plan(now: 299, pending: 750))
    }

    @Test func settleWaitsUntilTheFrontIsSixSecondsPastTheTargetThenJumps() {
        #expect(LiveWindow.jumpLead == 6)
        func at(_ front: Double) -> LiveWindow.PendingVerdict {
            LiveWindow.settlePending(750, front: front, position: 299, ended: false)
        }
        #expect(at(300) == .wait)
        #expect(at(755.9) == .wait)
        #expect(at(756) == .jump(at: 750))
        #expect(at(900) == .jump(at: 750))
    }

    @Test func settleDropsTheTargetOncePlaybackReachedItByItself() {
        #expect(LiveWindow.settlePending(305, front: 306, position: 305.2, ended: false) == .drop)
    }

    @Test func onceEndedJumpsWithinSixSecondsHeldToTheFront() {
        #expect(LiveWindow.settlePending(1430, front: 1428, position: 299, ended: true) == .jump(at: 1427))
        #expect(LiveWindow.settlePending(750, front: 1420, position: 299, ended: true) == .jump(at: 750))
    }

    @Test func stillWaitsAfterTheEndWhileThePlayerHasNotCaughtUp() {
        #expect(LiveWindow.settlePending(750, front: 300, position: 299, ended: true) == .wait)
        #expect(LiveWindow.settlePending(750, front: 0, position: 0, ended: true) == .wait)
    }

    @Test func aSeekBelowTheFrontIsImmediate() {
        #expect(LiveWindow.planSeek(120, front: 300).pending == nil)
    }

    @Test func clampHoldsAnImmediateSeekToThePlayableEdge() {
        #expect(LiveWindow.clampToFront(302, front: 300, current: 297) == 299)
        #expect(LiveWindow.clampToFront(1440, front: 300, current: 120) == 299)
        #expect(LiveWindow.clampToFront(105, front: 300, current: 100) == 105)
    }

    @Test func clampNeverPullsAPlayheadInTheLastSecondBack() {
        #expect(LiveWindow.clampToFront(304.6, front: 300, current: 299.6) == 299.6)
    }

    @Test func readFrontIsTheEndOfTheLastRangeOrTheFallback() {
        #expect(LiveWindow.readFront([312], fallback: 300) == 312)
        #expect(LiveWindow.readFront([10, 330], fallback: 300) == 330)
        #expect(LiveWindow.readFront([], fallback: 300) == 300)
        #expect(LiveWindow.readFront([.infinity], fallback: 300) == 300)
        #expect(LiveWindow.readFront([.nan], fallback: 42) == 42)
    }

    @Test func saysTheDownloadTheSeedersAndTheJump() {
        #expect(LiveWindow.statusLabel(downloadProgress: 0.43, seeders: 12, pending: 750)
            == "Downloading — 43 % · 12 seeders · will jump to 12:30")
        #expect(LiveWindow.statusLabel(downloadProgress: 0.29, seeders: 1, pending: nil) == "Downloading — 29 % · 1 seeder")
        #expect(LiveWindow.statusLabel(downloadProgress: 0.999, seeders: nil, pending: nil) == "Downloading — 99 %")
    }

    @Test func callsFewerThanThreeSeedersFew() {
        #expect(LiveWindow.isFewSeeders(2))
        #expect(LiveWindow.isFewSeeders(0))
        #expect(!LiveWindow.isFewSeeders(3))
        #expect(!LiveWindow.isFewSeeders(nil))
    }

    // describe('the playhead counts as reachable (Safari plays past its range)')
    @Test func aSeekBackFromPastTheRangeIsImmediate() {
        #expect(LiveWindow.planSeek(20, front: 16, current: 30) == Plan(now: 20, pending: nil))
        #expect(LiveWindow.planSeek(10, front: 0, current: 30) == Plan(now: 10, pending: nil))
    }

    @Test func aSeekAheadWaitsFromWhereThePlayheadIs() {
        #expect(LiveWindow.planSeek(40, front: 16, current: 30) == Plan(now: 30, pending: 40))
    }

    @Test func aKeySeekAheadIsHeldToTheLargerFrontOrStaysPut() {
        #expect(LiveWindow.clampToFront(35, front: 40, current: 30) == 35)
        #expect(LiveWindow.clampToFront(35, front: 16, current: 30) == 30)
    }

    // describe('settlePending past the real end')
    @Test func resolvesToTheEndOnceThePlayerHasTheWholeFile() {
        #expect(LiveWindow.settlePending(1435, front: 1420, position: 299, ended: true, finalFront: 1420) == .jump(at: 1419))
    }

    @Test func waitsWhileThePlayerIsShortOfTheFinalFront() {
        #expect(LiveWindow.settlePending(1435, front: 1300, position: 299, ended: true, finalFront: 1420) == .wait)
        #expect(LiveWindow.settlePending(1435, front: 1420, position: 299, ended: false) == .wait)
    }
}

// MARK: client/src/player/source.test.ts — newerResume (with `resume_at`)

@Suite("ResumeRule (source.test.ts newerResume, playback.ts shouldResume)")
struct ResumeRuleTests {
    static let t0 = ArcJSON.parseDate("2026-10-08T09:00:00Z")!
    static let t1 = ArcJSON.parseDate("2026-10-08T10:00:00Z")!

    func local(_ position: Double, _ at: Date) -> ResumeRule.DevicePosition {
        ResumeRule.DevicePosition(position: position, duration: 1436.8, writtenAt: at)
    }

    @Test func isTheServerWithNothingOnTheDevice() {
        #expect(ResumeRule.newer(serverAt: Self.t0, device: nil, queued: true) == .server)
    }

    @Test func takesTheDevicePositionWhenItWasWrittenAfterTheServers() {
        #expect(ResumeRule.newer(serverAt: Self.t0, device: local(488, Self.t1), queued: false) == .device)
    }

    @Test func takesTheServerPositionWhenItWasWrittenAfterTheDevices() {
        #expect(ResumeRule.newer(serverAt: Self.t1, device: local(488, Self.t0), queued: false) == .server)
    }

    @Test func takesTheDevicePositionWhenTheServerHasNoRowAtAll() {
        #expect(ResumeRule.newer(serverAt: nil, device: local(488, Self.t0), queued: false) == .device)
    }

    @Test func stillTakesTheDevicePositionWhileItsProgressWaitsInTheOutbox() {
        #expect(ResumeRule.newer(serverAt: Self.t1, device: local(488, Self.t0), queued: true) == .device)
    }

    @Test func startIsTheServersWithNoDeviceRecord() throws {
        let info = try decode(PlayInfo.self, PlaybackFixtures.playReady)
        #expect(ResumeRule.start(info: info, device: nil, queued: false) == 612.5)
        #expect(ResumeRule.start(info: info, device: local(900, Date(timeIntervalSince1970: 1_798_300_000)), queued: false) == 900)
    }

    @Test func resumesOnlyPastTenSecondsAndShortOfNinetyFivePercent() {
        #expect(!ResumeRule.shouldResume(nil, duration: 1420))
        #expect(!ResumeRule.shouldResume(10, duration: 1420))
        #expect(ResumeRule.shouldResume(10.5, duration: 1420))
        #expect(ResumeRule.shouldResume(1348, duration: 1420))
        #expect(!ResumeRule.shouldResume(1349, duration: 1420))
        // An unknown duration is a reason not to seek.
        #expect(!ResumeRule.shouldResume(300, duration: .nan))
        #expect(!ResumeRule.shouldResume(300, duration: 0))
    }

    @Test func labelsTheResumeAndFormatsClocks() {
        #expect(ResumeRule.label(753) == "Resumed from 12:33")
        #expect(ClockText.format(3753) == "1:02:33")
        #expect(ClockText.format(5) == "0:05")
        #expect(ClockText.format(.nan) == "0:00")
        #expect(ClockText.format(-1) == "0:00")
    }
}

// MARK: client/src/lib/playback.ts pendingLabel / stillComing (exercised by
// Player.demand.test.tsx's waiting view)

@Suite("PendingRules")
struct PendingRulesTests {
    func pending(_ state: PlaybackEpisodeState, progress: Double? = nil) -> PendingInfo {
        PendingInfo(progress: progress, state: state)
    }

    @Test func saysWhereTheEpisodeIs() {
        #expect(PendingRules.label(pending(.searching)) == "Searching")
        #expect(PendingRules.label(pending(.wanted)) == "Searching")
        #expect(PendingRules.label(pending(.downloading)) == "Downloading")
        #expect(PendingRules.label(pending(.downloading, progress: 0.29)) == "Downloading 29 %")
        #expect(PendingRules.label(pending(.downloading, progress: 0.999)) == "Downloading 99 %")
        #expect(PendingRules.label(pending(.preparing)) == "Preparing")
        #expect(PendingRules.label(pending(.matched)) == "Preparing")
        #expect(PendingRules.label(pending(.unavailable)) == "No release found yet; Arc looks again every day")
    }

    @Test func nothingIsComingForAnUnwantedOrUnavailableEpisode() {
        #expect(!PendingRules.stillComing(pending(.not_wanted)))
        #expect(!PendingRules.stillComing(pending(.unavailable)))
        #expect(PendingRules.stillComing(pending(.searching)))
        #expect(PendingRules.stillComing(pending(.downloading)))
    }
}

// MARK: NextEpisodeRule (spec FR-S5 item 2, FR-N3 items 4 and 5)

@Suite("NextEpisodeRule")
struct NextEpisodeRuleTests {
    func ref(_ id: Int, ready: Bool, fetchable: Bool?) -> EpisodeRef {
        EpisodeRef(fetchable: fetchable, id: id, number: id % 100, ready: ready, state: ready ? .ready : .not_wanted)
    }

    @Test func aPressIsOfferedAReadyOrFetchableEpisode() {
        #expect(NextEpisodeRule.offer(ref(1306, ready: true, fetchable: false)) == .open(episodeID: 1306))
        #expect(NextEpisodeRule.offer(ref(1306, ready: false, fetchable: true)) == .fetchable(episodeID: 1306))
        #expect(NextEpisodeRule.offer(ref(1306, ready: false, fetchable: false)) == .unavailable)
        #expect(NextEpisodeRule.offer(ref(1306, ready: false, fetchable: nil)) == .unavailable)
        #expect(NextEpisodeRule.offer(nil) == .unavailable)
    }

    /// The countdown is not a press: never a fetchable episode, never after a
    /// pass's end, never at a season's end.
    @Test func anAutomaticAdvanceOpensOnlyAReadyEpisode() {
        #expect(NextEpisodeRule.autoAdvance(ref(1306, ready: true, fetchable: false), passEnded: false) == 1306)
        #expect(NextEpisodeRule.autoAdvance(ref(1306, ready: false, fetchable: true), passEnded: false) == nil)
        #expect(NextEpisodeRule.autoAdvance(ref(1306, ready: true, fetchable: false), passEnded: true) == nil)
        #expect(NextEpisodeRule.autoAdvance(nil, passEnded: false) == nil)
    }
}

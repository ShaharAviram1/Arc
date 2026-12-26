import Testing
@testable import ArcPlayback

// Translated from client/src/player/ProgressReporter.test.ts. The web's
// beacon cases become the app's last report: an ordinary request through the
// same `report` closure (see ProgressReporter's comment), so "beacons the
// last position on unload" is "flush sends the last position once", and the
// beacon-specific ones are not ported:
// - 'falls back to a keepalive fetch when there is no sendBeacon' (no beacon);
// - 'a crossing beacon while online queues nothing replayable as a
//   completion (B1)' (an app report's fate is known: it lands or fails).
// The outbox cases ('when the report cannot go out (FR-S8)') are about the
// player's handling of a failed report: PlayerModelTests, "outbox handoff".

private let duration = 1436.0

@MainActor
private func reporter() -> (ProgressReporter, ManualClock, Calls) {
    let clock = ManualClock()
    let calls = Calls()
    let instance = ProgressReporter(clock: clock) { position, duration in calls.list.append([position, duration]) }
    return (instance, clock, calls)
}

@MainActor
private final class Calls {
    var list: [[Double]] = []
    var last: [Double]? { list.last }
}

@MainActor
@Suite("ProgressReporter")
struct ProgressReporterTests {
    @Test func reportsEveryTenSecondsWhilePlaying() {
        let (instance, clock, report) = reporter()

        instance.play(30, duration)
        #expect(report.list == [[30, duration]])

        instance.update(40, duration)
        clock.advance(by: ProgressReporter.reportInterval)
        #expect(report.last == [40, duration])

        instance.update(50, duration)
        clock.advance(by: ProgressReporter.reportInterval)
        #expect(report.last == [50, duration])
        #expect(report.list.count == 3)

        instance.close()
    }

    @Test func reportsImmediatelyOnPauseAndStopsTheTimer() {
        let (instance, clock, report) = reporter()

        instance.play(30, duration)
        report.list = []

        instance.pause(31, duration)
        #expect(report.list == [[31, duration]])

        clock.advance(by: ProgressReporter.reportInterval * 3)
        #expect(report.list.count == 1)

        instance.close()
    }

    @Test func waitsForASeekToSettleBeforeReportingIt() {
        let (instance, clock, report) = reporter()

        instance.seek(100, duration)
        instance.seek(200, duration)
        clock.advance(by: ProgressReporter.seekDebounce - 0.001)
        #expect(report.list.isEmpty)

        instance.seek(300, duration)
        clock.advance(by: ProgressReporter.seekDebounce)
        #expect(report.list == [[300, duration]])

        instance.close()
    }

    @Test func neverSendsTwoOrdinaryReportsInsideTwoSeconds() {
        let (instance, clock, report) = reporter()

        // A pause is deliberate, so it goes out whatever the clock says.
        instance.pause(30, duration)
        #expect(report.list.count == 1)

        clock.advance(by: ProgressReporter.minReportGap - 0.001)
        instance.play(30, duration)
        #expect(report.list.count == 1)

        // The interval that the same `play` started is far enough away to send.
        clock.advance(by: ProgressReporter.reportInterval)
        #expect(report.list.count == 2)

        instance.close()
    }

    /// 'beacons the last position on unload, as JSON': the app's flush.
    @Test func flushSendsTheLastPositionOnce() {
        let (instance, _, report) = reporter()

        instance.play(30, duration)
        instance.update(42.5, duration)
        instance.flush()

        #expect(report.list == [[30, duration], [42.5, duration]])
        // Flushing again with nothing new sends nothing.
        instance.flush()
        #expect(report.list.count == 2)

        instance.close()
    }

    @Test func sendsOneFinalReportWhenTheMediaEndsThenGoesQuiet() {
        let (instance, clock, report) = reporter()

        instance.play(1400, duration)
        report.list = []

        instance.end(duration, duration)
        #expect(report.list == [[duration, duration]])

        // Nothing afterwards — a stray time update, a seek back to zero —
        // reopens the episode.
        instance.update(0, duration)
        instance.seek(0, duration)
        instance.pause(0, duration)
        clock.advance(by: ProgressReporter.reportInterval * 3)
        instance.flush()
        instance.close()

        #expect(report.list.count == 1)
    }

    /// 'beacons an unsaved position when the player unmounts'.
    @Test func sendsAnUnsavedPositionWhenThePlayerCloses() {
        let (instance, _, report) = reporter()

        instance.play(30, duration)
        instance.update(35, duration)
        instance.close()

        #expect(report.list == [[30, duration], [35, duration]])
    }

    @Test func sendsNothingOnCloseWhenTheServerAlreadyHasThePosition() {
        let (instance, _, report) = reporter()

        instance.pause(30, duration)
        instance.close()

        #expect(report.list.count == 1)
    }

    @Test func sendsNothingOnFlushWhenTheServerAlreadyHasThePosition() {
        let (instance, _, report) = reporter()

        instance.play(30, duration)
        instance.flush()

        #expect(report.list.count == 1)
        instance.close()
    }

    @Test func nothingAfterCloseEvenTheTimer() {
        let (instance, clock, report) = reporter()

        instance.play(30, duration)
        instance.update(40, duration)
        instance.close()
        let sent = report.list.count
        instance.update(50, duration)
        instance.play(50, duration)
        instance.pause(51, duration)
        instance.flush()
        clock.advance(by: ProgressReporter.reportInterval * 3)

        #expect(report.list.count == sent)
    }

    /// `POST /api/progress` requires `duration_s > 0`.
    @Test func holdsBackASampleWithNoDurationUntilOneArrives() {
        let (instance, clock, report) = reporter()

        instance.play(30, .nan)
        #expect(report.list.isEmpty)

        // Nor does leaving the app send the unusable sample.
        instance.flush()
        #expect(report.list.isEmpty)

        // The first duration makes the position sendable, and the timer
        // `play` started carries it out.
        instance.update(40, duration)
        clock.advance(by: ProgressReporter.reportInterval)
        #expect(report.list == [[40, duration]])

        instance.close()
    }

    @Test func reportsThePositionOnPauseOnceADurationIsKnown() {
        let (instance, _, report) = reporter()

        instance.play(30, 0)
        #expect(report.list.isEmpty)

        instance.pause(31, duration)
        #expect(report.list == [[31, duration]])

        instance.close()
    }

    @Test func exposesTheLastPositionItWasToldAbout() {
        let (instance, _, _) = reporter()

        #expect(instance.lastPosition == nil)

        instance.play(30, duration)
        #expect(instance.lastPosition == 30)

        instance.update(88.5, duration)
        #expect(instance.lastPosition == 88.5)

        instance.close()
    }
}

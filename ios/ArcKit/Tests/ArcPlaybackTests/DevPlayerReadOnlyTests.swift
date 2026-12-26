#if DEBUG
import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// S4: a DEBUG dev launch that opens or times the player (`DevSignIn
// .playerIsReadOnly`) builds every player over `ReadOnlyPlayerSource`, so
// an automated open against the local server (which may hold a real MAL
// link) can only read: no report, demand, mark or un-mark leaves the app,
// whatever the playback, and even for a Play press.

@MainActor
@Suite("Dev launch player is read-only (S4)")
struct DevPlayerReadOnly {
    @Test func aWholeSessionPastTheMarkSendsOnlyReads() async {
        let h = makePlayer([
            "GET \(playPath(1305))": .json(PlaybackFixtures.playReady),
            "POST \(progressPath)": .json(PlaybackFixtures.progressCompleted),
            "POST \(watchedPath(1305))": .json(PlaybackFixtures.markWatched),
        ], opened: .link, source: { ReadOnlyPlayerSource(base: $0) })
        await h.model.open()
        h.engine.ready(duration: 1420)
        h.engine.settle()
        h.engine.tick(30, clock: h.clock)
        h.model.seek(to: 1400)
        h.engine.settle()
        h.clock.advance(by: 1)
        h.model.enterBackground()
        await h.model.enterForeground()
        h.engine.currentTime = 1420
        h.engine.end()
        await h.model.toggleWatched()
        h.model.close()
        await h.model.settled()
        #expect(h.model.receipt == nil)
        #expect(h.server.writes().isEmpty)
        #expect(h.server.keys().allSatisfy { $0.hasPrefix("GET ") })
    }

    @Test(arguments: [PlayerModel.Opening.playPress, .link])
    func noDemandLeavesEvenForAPress(opened: PlayerModel.Opening) async {
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(PlaybackFixtures.playNotFetched),
            "POST \(demandPath(1309))": .json(202, PlaybackFixtures.demandAccepted),
        ], opened: opened, source: { ReadOnlyPlayerSource(base: $0) })
        await h.model.open()
        await h.model.pressFetch()
        await h.model.settled()
        #expect(h.server.writes().isEmpty)
        #expect(h.model.phase == .waiting)
        h.model.close()
    }
}
#endif

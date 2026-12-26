import ArcAPI
import Foundation
import Testing
@testable import ArcShow

// What a pick in the list controls means and what it sends. Translated:
// client/src/components/ListStatusControl.test.tsx (nothing sent for "Not on
// list" on a show that is not on it; the DELETE), Show.test.tsx "PUTs the
// chosen status" / "PUTs the chosen score" (the exact bodies), and
// lib/anime.ts listErrorMessage.

@Suite("List changes")
struct ListChangeTests {
    @Test func aStatusPickSendsOnlyTheStatus() {
        #expect(String(decoding: ListChange.status(.watching).body!, as: UTF8.self) == #"{"status":"watching"}"#)
        #expect(String(decoding: ListChange.status(.on_hold).body!, as: UTF8.self) == #"{"status":"on_hold"}"#)
    }

    @Test func aScorePickSendsOnlyTheScoreAndAnExplicitNullToClearIt() {
        #expect(String(decoding: ListChange.score(.rated(7)).body!, as: UTF8.self) == #"{"score":7}"#)
        #expect(String(decoding: ListChange.score(.cleared).body!, as: UTF8.self) == #"{"score":null}"#)
        // Valid JSON, with the key present and null (not absent).
        let object = try? JSONSerialization.jsonObject(with: ListChange.score(.cleared).body!) as? [String: Any]
        #expect(object?.keys.sorted() == ["score"])
        #expect(object?["score"] is NSNull)
    }

    @Test func theRemovalHasNoBody() {
        #expect(ListChange.remove.body == nil)
    }

    @Test func picksTheStatusItAlreadyHasSendNothing() {
        #expect(ListRules.change(pickingStatus: .watching, current: .watching) == nil)
        #expect(ListRules.change(pickingStatus: .completed, current: .watching) == .status(.completed))
        #expect(ListRules.change(pickingStatus: .planned, current: nil) == .status(.planned))
    }

    @Test func notOnListDeletesOnlyWhenThereIsAnEntry() {
        // ListStatusControl.test.tsx: 'deletes the entry when the show is
        // taken off the list' and 'sends nothing when a show that is
        // already off the list is set to "Not on list"'.
        #expect(ListRules.change(pickingStatus: nil, current: .watching) == .remove)
        #expect(ListRules.change(pickingStatus: nil, current: nil) == nil)
    }

    @Test func scorePicks() {
        let entry = listEntry(progress: 4, score: 9)
        #expect(ListRules.change(pickingScore: 9, entry: entry) == nil)
        #expect(ListRules.change(pickingScore: 7, entry: entry) == .score(.rated(7)))
        #expect(ListRules.change(pickingScore: nil, entry: entry) == .score(.cleared))
        #expect(ListRules.change(pickingScore: nil, entry: listEntry(score: nil)) == nil)
        // No entry, no score control: nothing to send.
        #expect(ListRules.change(pickingScore: 7, entry: nil) == nil)
    }

    @Test func labelsInTheWebsOrder() {
        #expect(ListRules.statuses.map(ListRules.label) == ["Watching", "Plan to watch", "On hold", "Dropped", "Completed"])
        #expect(ListRules.scores == [10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
        #expect(ListRules.scoreLabel(nil) == "Not rated")
        #expect(ListRules.scoreLabel(7) == "Rated 7")
    }

    @Test func errorMessagesAreTheWebs() {
        #expect(ListRules.errorMessage(.server(status: 500, detail: .message("boom"))) == "Could not save that change. Try again.")
        #expect(ListRules.errorMessage(.notFound(nil)) == "Not on your list.")
        #expect(ListRules.errorMessage(.unprocessable(.message("status is required when adding a show"))) == "status is required when adding a show")
        #expect(ListRules.errorMessage(.unprocessable(nil)) == "That change was rejected.")
        #expect(ListRules.errorMessage(.rateLimited(retryAfter: nil, detail: nil)) == "Too many changes at once — try again shortly.")
        #expect(ListRules.errorMessage(.transport(.notConnectedToInternet)) == "Could not reach the server.")
    }
}

import ArcAPI
import Foundation

// The list status and score controls: what a pick means, and the exact body
// it sends. Ports of client/src/components/ListStatusControl.tsx, Show.tsx
// ScoreControl and lib/anime.ts (LIST_STATUSES, LIST_STATUS_LABELS,
// listErrorMessage, useSetListEntry, useRemoveListEntry).
//
// **MAL non-negotiable.** These are the only writes on the show page, and
// each is made only from an explicit pick by the user (spec FR-N2). The
// server queues the MyAnimeList write for a field the PUT actually moved.

/// The value a score is set to: a number, or cleared.
public enum ScoreValue: Sendable, Hashable {
    case rated(Int)
    case cleared

    public init(_ score: Int?) {
        self = score.map(ScoreValue.rated) ?? .cleared
    }

    public var number: Int? {
        if case .rated(let value) = self { return value }
        return nil
    }
}

/// One explicit change to the viewer's list entry: one request.
public enum ListChange: Sendable, Hashable {
    /// `PUT /api/list/{id}` with `{"status": …}` only.
    case status(ListStatus)
    /// `PUT /api/list/{id}` with `{"score": n}` or `{"score": null}` only.
    case score(ScoreValue)
    /// `DELETE /api/list/{id}`: "Not on list".
    case remove

    /// The JSON body: exactly the field the user changed, nothing else, and
    /// an explicit `null` for a cleared score (the server reads an absent
    /// `score` as "leave it" and `null` as "clear it", by `model_fields_set`).
    /// The generated `ListEntryPatch` drops nil fields, so it cannot say the
    /// second; this is written by hand. nil for the DELETE, which has none.
    public var body: Data? {
        switch self {
        case .status(let status):
            Data(#"{"status":"\#(status.rawValue)"}"#.utf8)
        case .score(.rated(let value)):
            Data(#"{"score":\#(value)}"#.utf8)
        case .score(.cleared):
            Data(#"{"score":null}"#.utf8)
        case .remove:
            nil
        }
    }
}

public enum ListRules {
    /// Order shown in every status control.
    public static let statuses: [ListStatus] = [.watching, .planned, .on_hold, .dropped, .completed]

    public static func label(_ status: ListStatus) -> String {
        switch status {
        case .watching: "Watching"
        case .planned: "Plan to watch"
        case .on_hold: "On hold"
        case .dropped: "Dropped"
        case .completed: "Completed"
        }
    }

    /// The status control's "off" choice.
    public static let offList = "Not on list"

    /// Highest first, as the web's select.
    public static let scores: [Int] = Array((1...10).reversed())

    /// "Rated 7", or "Not rated".
    public static func scoreLabel(_ score: Int?) -> String {
        score.map { "Rated \($0)" } ?? "Not rated"
    }

    /// What picking `choice` in the status control asks for, given the
    /// status the show has now: nil when nothing is to be sent (the value
    /// already set; "Not on list" for a show that is not on it).
    public static func change(pickingStatus choice: ListStatus?, current: ListStatus?) -> ListChange? {
        guard let choice else { return current == nil ? nil : .remove }
        return choice == current ? nil : .status(choice)
    }

    /// What picking `choice` in the score control asks for: nil for the
    /// score already set, or when the show is not on the list (the control
    /// is not offered then).
    public static func change(pickingScore choice: Int?, entry: ListEntryOut?) -> ListChange? {
        guard let entry else { return nil }
        return choice == entry.score ? nil : .score(ScoreValue(choice))
    }

    /// `listErrorMessage`: a sentence a person can act on.
    public static func errorMessage(_ error: APIError) -> String {
        switch error {
        case .notFound:
            "Not on your list."
        case .unprocessable(let detail):
            detail?.message ?? "That change was rejected."
        case .rateLimited:
            "Too many changes at once — try again shortly."
        case .transport, .cancelled, .redirected:
            "Could not reach the server."
        default:
            "Could not save that change. Try again."
        }
    }
}

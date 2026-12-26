import ArcAPI
import ArcShared
import Foundation
import OpenAPIRuntime

// The viewer's own failures (spec FR-W6, M16): one row per failure, quiet,
// dismissable per account on this device, three and then a fold. A port of
// the failure banner in client/src/pages/Home.tsx.

public typealias FailureEntry = Components.Schemas.FailureEntry

/// Where a failure row's link goes.
public enum FailureLink: Sendable, Hashable {
    /// The show's page, where the per-episode state and the admin retry live.
    case show(AppRoute)
    /// The MyAnimeList sync log, which stays on the web (FR-N2): opened in
    /// Safari at this path under the server's address.
    case web(path: String)
}

public enum FailureRules {
    /// How many rows show before the "+N more" fold.
    public static let shownBeforeFold = 3
    public static let regionTitle = "Problems on your shows"

    /// "Download failed" / "Preparing failed" / "MyAnimeList update failed".
    public static func label(_ failure: FailureEntry) -> String {
        if failure.kind == .mal { return "MyAnimeList update failed" }
        return failure.state == .failed ? "Preparing failed" : "Download failed"
    }

    /// A write-log value worth printing: a non-empty string or a number.
    static func valueText(_ value: OpenAPIValueContainer?) -> String? {
        switch value?.value {
        case let text as String: text.isEmpty ? nil : text
        case let number as Int: String(number)
        case let number as Double: number == number.rounded() && abs(number) < 1e15 ? String(Int(number)) : String(number)
        default: nil
        }
    }

    /// "Frieren · Episode 14", or "Frieren · progress 12 → 13".
    public static func subject(_ failure: FailureEntry) -> String {
        let title = failure.anime.title.preferred
        if failure.kind == .mal {
            guard let field = failure.field else { return title }
            let change: String
            if let to = valueText(failure.new_value) {
                change = "\(field) \(valueText(failure.old_value) ?? "—") → \(to)"
            } else {
                change = field
            }
            return "\(title) · \(change)"
        }
        guard let number = failure.episode_number else { return title }
        return "\(title) · Episode \(number)"
    }

    public static func link(_ failure: FailureEntry) -> FailureLink {
        failure.kind == .mal
            ? .web(path: "/mal")
            : .show(.show(animeID: failure.anime.id, title: failure.anime.title.preferred))
    }

    public static func linkText(_ failure: FailureEntry) -> String {
        failure.kind == .mal ? "Sync log" : "Show page"
    }

    /// The dismiss button's name: "Dismiss Download failed: Frieren · Episode 14".
    public static func dismissName(_ failure: FailureEntry) -> String {
        "Dismiss \(label(failure)): \(subject(failure))"
    }
}

/// Dismissed failure rows, per account, on this device: no round trip (the
/// server is told nothing, M16). Pruned to the keys the server still reports
/// every time it is read, so it cannot grow a key a day for ever.
///
/// Stored as one string array per account under
/// `arc.failureDismissed.<userID>` in the given defaults.
@MainActor
public final class FailureDismissals {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, userID: Int) {
        self.defaults = defaults
        self.key = "arc.failureDismissed.\(userID)"
    }

    /// The dismissed keys the server still reports; the others are forgotten.
    public func prune(live: [String]) -> Set<String> {
        let stored = defaults.stringArray(forKey: key) ?? []
        let wanted = Set(live)
        let kept = stored.filter(wanted.contains)
        if kept.count != stored.count {
            if kept.isEmpty { defaults.removeObject(forKey: key) } else { defaults.set(kept, forKey: key) }
        }
        return Set(kept)
    }

    public func remember(_ failureKey: String) {
        var stored = defaults.stringArray(forKey: key) ?? []
        guard !stored.contains(failureKey) else { return }
        stored.append(failureKey)
        defaults.set(stored, forKey: key)
    }

    /// Everything stored for this account (for tests).
    public var stored: [String] { defaults.stringArray(forKey: key) ?? [] }
}

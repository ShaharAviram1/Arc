import Foundation

/// Whether this account wants subtitles on this device (FR-S10): the web's
/// `subtitlesRemembered` / `rememberSubtitles` (client/src/player/subtitles.ts),
/// a per-device convenience with nothing sent to the server. On unless the
/// account said otherwise.
@MainActor
public protocol SubtitlePreference {
    func isOn() -> Bool
    func remember(_ on: Bool)
}

/// Remembers nothing: subtitles start on, and a choice lasts for the player.
public struct UnrememberedSubtitles: SubtitlePreference {
    public init() {}
    public func isOn() -> Bool { true }
    public func remember(_ on: Bool) {}
}

/// The choice in `UserDefaults`, per account, under the web's key shape
/// (`arc:subtitles-off:<user id>` = "1" while off; removed when on).
@MainActor
public final class StoredSubtitlePreference: SubtitlePreference {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, userID: Int) {
        self.defaults = defaults
        key = "arc:subtitles-off:\(userID)"
    }

    public func isOn() -> Bool { defaults.string(forKey: key) != "1" }

    public func remember(_ on: Bool) {
        if on {
            defaults.removeObject(forKey: key)
        } else {
            defaults.set("1", forKey: key)
        }
    }
}

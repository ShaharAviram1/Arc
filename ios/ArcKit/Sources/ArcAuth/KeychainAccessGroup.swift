import Foundation

/// The Keychain Sharing group the app and widget share,
/// `$(AppIdentifierPrefix)$(ARC_KEYCHAIN_GROUP)` as the entitlements spell it.
///
/// The app reads the two halves from its Info.plist (`ArcAppIdentifierPrefix`,
/// `ArcKeychainGroup`), filled in by the build, so no team id is written
/// anywhere. An unsigned build (the simulator in CI) has no prefix: then
/// there is no shared group, and `KeychainStore` uses the app's default one.
public enum KeychainAccessGroup {
    /// `prefix + group`, or `nil` when either is missing. Xcode's prefix is
    /// the team id followed by a dot (`ABCDE12345.`); a missing dot is added.
    public static func resolve(prefix: String?, group: String?) -> String? {
        let prefix = (prefix ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let group = (group ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prefix.isEmpty, !group.isEmpty, !prefix.contains("$("), !group.contains("$(") else { return nil }
        return prefix.hasSuffix(".") ? prefix + group : prefix + "." + group
    }
}

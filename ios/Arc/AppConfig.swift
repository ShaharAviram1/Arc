import ArcAuth
import Foundation
import ArcShared

/// Build-time configuration the app reads at run time, from Info.plist keys
/// the build fills in from Config/Base.xcconfig (and, for a signed build,
/// Xcode's own `AppIdentifierPrefix`).
enum AppConfig {
    /// The server this build talks to (`ArcBaseURL`, from `ARC_BASE_URL`).
    static var baseURL: String {
        string("ArcBaseURL") ?? "(not set)"
    }

    /// The Keychain Sharing group, `$(AppIdentifierPrefix)$(ARC_KEYCHAIN_GROUP)`
    /// as the entitlements spell it; `nil` in an unsigned build, which has no
    /// team prefix (the Keychain then uses the app's default group).
    static var keychainAccessGroup: String? {
        KeychainAccessGroup.resolve(prefix: string("ArcAppIdentifierPrefix"), group: string("ArcKeychainGroup"))
    }

    /// The App Group shared with the widget.
    static let appGroup = AppGroup.identifier

    /// "0.1.0 (1)".
    static var version: String {
        let short = string("CFBundleShortVersionString") ?? "?"
        let build = string("CFBundleVersion") ?? "?"
        return "\(short) (\(build))"
    }

    private static func string(_ key: String) -> String? {
        Bundle.main.object(forInfoDictionaryKey: key) as? String
    }
}

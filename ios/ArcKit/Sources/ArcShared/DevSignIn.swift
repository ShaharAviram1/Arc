#if DEBUG
import Foundation

/// The DEBUG-only development sign-in: `-arcDevSignIn` signs the simulator
/// app in to a server on **this machine** with credentials passed in the
/// launch environment (`ARC_DEV_EMAIL`, `ARC_DEV_PASSWORD`, set with
/// `SIMCTL_CHILD_…` on `xcrun simctl launch`), through the ordinary
/// `Session.signIn` path. Never compiled into Release.
///
/// **The gate.** `init` returns nil unless the argument is present, the
/// build's base URL is an http(s) URL whose host is exactly `localhost`,
/// `127.0.0.1` or `::1`, and both variables are set and non-empty. Only then
/// may the app sign in (if it is signed out) and honour
/// `-arcDevOpenShow <anime id>`, which opens that show's page on Home,
/// `-arcDevOpenPlayer <episode id>`, which opens the player on that episode
/// as a `.link` (never a Play press: a not-ready episode shows the waiting
/// view), and `-arcDevAutoplaySeconds <n>` (1–120), which closes the player
/// n seconds after playback first starts, so a simulator look needs no tap.
///
/// **A dev player can only read.** The local server may hold a real
/// MyAnimeList link, and an automated open plays and closes with no tap. So
/// when either player argument is given (`playerIsReadOnly`), every player
/// of that launch is built with inert writes: no progress report, demand,
/// mark or un-mark is sent (`ReadOnlyPlayerSource`). A launch without them
/// — the sign-in alone, or with `-arcDevOpenShow` — plays as any build does.
public struct DevSignIn: Sendable, Hashable {
    public static let argument = "-arcDevSignIn"
    public static let openShowArgument = "-arcDevOpenShow"
    public static let openPlayerArgument = "-arcDevOpenPlayer"
    public static let autoplaySecondsArgument = "-arcDevAutoplaySeconds"
    public static let emailVariable = "ARC_DEV_EMAIL"
    public static let passwordVariable = "ARC_DEV_PASSWORD"

    public let email: String
    public let password: String
    /// `-arcDevOpenShow <anime id>`: a positive id, or nil.
    public let openShowID: Int?
    /// `-arcDevOpenPlayer <episode id>`: a positive id, or nil.
    public let openPlayerID: Int?
    /// `-arcDevAutoplaySeconds <n>`: 1–120, or nil.
    public let autoplaySeconds: Int?
    /// Either player argument was given (even with an unusable value): the
    /// launch's players send no write.
    public let playerIsReadOnly: Bool

    public init?(arguments: [String], environment: [String: String], baseURL: String) {
        guard arguments.contains(Self.argument), Self.isLoopback(baseURL) else { return nil }
        guard let email = environment[Self.emailVariable], !email.isEmpty,
              let password = environment[Self.passwordVariable], !password.isEmpty
        else { return nil }
        self.email = email
        self.password = password
        openShowID = Self.value(after: Self.openShowArgument, in: arguments).flatMap { $0 > 0 ? $0 : nil }
        openPlayerID = Self.value(after: Self.openPlayerArgument, in: arguments).flatMap { $0 > 0 ? $0 : nil }
        autoplaySeconds = Self.value(after: Self.autoplaySecondsArgument, in: arguments)
            .flatMap { (1...120).contains($0) ? $0 : nil }
        playerIsReadOnly = arguments.contains(Self.openPlayerArgument) || arguments.contains(Self.autoplaySecondsArgument)
    }

    /// The player route the launch opens: always a `.link`, never a press.
    public var playerRoute: AppRoute? {
        openPlayerID.map { .player(episodeID: $0, title: nil, number: nil, opened: .link) }
    }

    /// The integer after `flag`, if any.
    private static func value(after flag: String, in arguments: [String]) -> Int? {
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
        return Int(arguments[index + 1])
    }

    /// True only for an http(s) URL whose host is exactly a loopback name.
    public static func isLoopback(_ baseURL: String) -> Bool {
        guard let components = URLComponents(string: baseURL),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              components.user == nil, components.password == nil,
              let host = components.host
        else { return false }
        return ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
    }
}

extension DevSignIn: CustomStringConvertible {
    /// Never the credentials.
    public var description: String {
        "DevSignIn(openShowID: \(openShowID.map(String.init) ?? "nil"), openPlayerID: \(openPlayerID.map(String.init) ?? "nil"), autoplaySeconds: \(autoplaySeconds.map(String.init) ?? "nil"), playerIsReadOnly: \(playerIsReadOnly))"
    }
}
#endif

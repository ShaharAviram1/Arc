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
/// `-arcDevOpenShow <anime id>`, which opens that show's page on Home.
public struct DevSignIn: Sendable, Hashable {
    public static let argument = "-arcDevSignIn"
    public static let openShowArgument = "-arcDevOpenShow"
    public static let emailVariable = "ARC_DEV_EMAIL"
    public static let passwordVariable = "ARC_DEV_PASSWORD"

    public let email: String
    public let password: String
    /// `-arcDevOpenShow <anime id>`: a positive id, or nil.
    public let openShowID: Int?

    public init?(arguments: [String], environment: [String: String], baseURL: String) {
        guard arguments.contains(Self.argument), Self.isLoopback(baseURL) else { return nil }
        guard let email = environment[Self.emailVariable], !email.isEmpty,
              let password = environment[Self.passwordVariable], !password.isEmpty
        else { return nil }
        self.email = email
        self.password = password
        if let index = arguments.firstIndex(of: Self.openShowArgument), index + 1 < arguments.count,
           let id = Int(arguments[index + 1]), id > 0 {
            openShowID = id
        } else {
            openShowID = nil
        }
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
    public var description: String { "DevSignIn(openShowID: \(openShowID.map(String.init) ?? "nil"))" }
}
#endif

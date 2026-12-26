import ArcAPI
import Foundation

/// The cookie AVPlayer carries (architecture §3 "iOS client (M23)": the
/// device token as `arc_session`, which `deps.get_optional_user` accepts for
/// a device session). Pass it only through `AVURLAssetHTTPCookiesKey`; spike
/// S1 showed `HTTPCookieStorage.shared` does not reach the player's loading
/// connection, and the token must not sit in a shared jar anyway.
public enum PlayerCookie {
    /// The server's session cookie name (`arc.services.auth.sessions.COOKIE_NAME`).
    public static let name = "arc_session"

    /// Host-only (no leading-dot domain), path `/`, `Secure` when the server
    /// is https, a session cookie (no expiry). `nil` only if Foundation
    /// refuses the properties.
    public static func make(for address: ServerAddress, token: BearerToken) -> HTTPCookie? {
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: token.secret,
            .domain: address.host,
            .path: "/",
        ]
        if address.isSecure { properties[.secure] = "TRUE" }
        return HTTPCookie(properties: properties)
    }
}

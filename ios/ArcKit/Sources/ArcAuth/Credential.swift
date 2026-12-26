import ArcAPI
import Foundation

/// The signed-in device session: its token, whose account it is, and when
/// the server said it expires (it slides, so this is a lower bound).
///
/// Printing, interpolating, dumping or reflecting a `Credential` never shows
/// the token.
public struct Credential: Sendable, Equatable, Codable {
    public let token: BearerToken
    public let userID: Int
    public let expiresAt: Date

    public init(token: BearerToken, userID: Int, expiresAt: Date) {
        self.token = token
        self.userID = userID
        self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey {
        case token
        case userID = "user_id"
        case expiresAt = "expires_at"
    }
}

extension Credential: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String { "Credential(user: \(userID), token: redacted)" }
    public var debugDescription: String { description }
    public var customMirror: Mirror {
        Mirror(self, children: ["userID": userID, "expiresAt": expiresAt], displayStyle: .struct)
    }
}

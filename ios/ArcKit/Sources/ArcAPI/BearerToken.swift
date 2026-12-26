/// A device session's token (spec FR-N1, §7): the secret the app sends as
/// `Authorization: Bearer` and AVPlayer carries as the `arc_session` cookie.
///
/// Wrapped so it cannot leak by accident: `description`, `debugDescription`
/// and the reflection mirror (what `print`, `dump`, string interpolation and
/// `String(reflecting:)` use) never contain it. Only `secret`, read on
/// purpose where a request or the Keychain needs it, does.
public struct BearerToken: Sendable, Hashable {
    private let storage: String

    public init(_ secret: String) {
        storage = secret
    }

    /// The token itself. Read only to put it on the wire or in the Keychain.
    public var secret: String { storage }
}

extension BearerToken: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String { "BearerToken(redacted)" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: [], displayStyle: .struct) }
}

extension BearerToken: Codable {
    public init(from decoder: any Decoder) throws {
        storage = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(storage)
    }
}

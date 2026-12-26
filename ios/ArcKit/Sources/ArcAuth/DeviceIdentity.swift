import Foundation

/// This install's device id (spec FR-N1): a version-4 UUID minted once and
/// kept in the Keychain, surviving sign-out, sent as `device_id` at sign-in
/// and used for holdings. The server stores it canonical (lower-case,
/// hyphenated: `arc.services.trips.device.canonical_device_id`); the app
/// sends it that way so the two never disagree.
public enum DeviceIdentity {
    /// A new id, canonical.
    public static func mint() -> String {
        UUID().uuidString.lowercased()
    }

    /// `text` in canonical form if it is a version-4 UUID, else `nil`.
    public static func canonical(_ text: String) -> String? {
        guard let uuid = UUID(uuidString: text) else { return nil }
        let canonical = uuid.uuidString.lowercased()
        let version = canonical[canonical.index(canonical.startIndex, offsetBy: 14)]
        let variant = canonical[canonical.index(canonical.startIndex, offsetBy: 19)]
        guard version == "4", "89ab".contains(variant) else { return nil }
        return canonical
    }
}

/// The device's name as the session label the server shows in "signed-in
/// devices": control characters removed (the server refuses them), trimmed,
/// and cut to the server's 64 code points (`SESSION_LABEL_LENGTH`) without
/// splitting a character. `nil` when nothing is left.
public enum DeviceLabel {
    public static let maxLength = 64

    public static func make(_ deviceName: String) -> String? {
        let scalars = deviceName.unicodeScalars.filter { $0.properties.generalCategory != .control }
        let cleaned = String(String.UnicodeScalarView(scalars)).trimmingCharacters(in: .whitespacesAndNewlines)
        var label = ""
        var length = 0
        for character in cleaned {
            let size = character.unicodeScalars.count
            if length + size > maxLength { break }
            label.append(character)
            length += size
        }
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

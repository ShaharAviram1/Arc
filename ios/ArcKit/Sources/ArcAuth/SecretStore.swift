import Foundation
import Security
import Synchronization

/// The secrets ArcAuth keeps, one Keychain item each.
public enum SecretKey: String, Sendable, CaseIterable {
    /// The signed-in credential (token, user id, expiry) as JSON.
    case credential = "device-session"
    /// This install's device UUID; survives sign-out.
    case deviceID = "device-id"
}

/// A failed secret-store operation (an `OSStatus` from Keychain Services).
public struct SecretStoreError: Error, Sendable, Equatable {
    public let status: Int32
    public init(status: Int32) { self.status = status }
}

/// Where secrets live: the Keychain in the app, `InMemorySecretStore` in tests.
public protocol SecretStore: Sendable {
    func read(_ key: SecretKey) throws(SecretStoreError) -> Data?
    func write(_ data: Data, for key: SecretKey) throws(SecretStoreError)
    /// Deleting what is not there is not an error.
    func delete(_ key: SecretKey) throws(SecretStoreError)
}

/// Generic-password items in the Keychain, readable after the first unlock
/// (`kSecAttrAccessibleAfterFirstUnlock`) so background downloads and the
/// widget can use the token while the phone is locked (architecture §3,
/// Persistence), never synchronised to iCloud.
///
/// `accessGroup` is passed in by the app (its Keychain Sharing group,
/// `$(TeamID).dev.atomworks.arc.shared`), so no team id appears here; `nil`
/// uses the app's default group.
public final class KeychainStore: SecretStore {
    public let service: String
    public let accessGroup: String?

    /// When the items can be read: the one place this is set.
    static var accessibility: CFString { kSecAttrAccessibleAfterFirstUnlock }

    public init(service: String = "dev.atomworks.arc", accessGroup: String?) {
        self.service = service
        self.accessGroup = accessGroup
    }

    private func query(_ key: SecretKey) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.rawValue,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
    }

    public func read(_ key: SecretKey) throws(SecretStoreError) -> Data? {
        var query = query(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess: return result as? Data
        case errSecItemNotFound: return nil
        default: throw SecretStoreError(status: status)
        }
    }

    public func write(_ data: Data, for key: SecretKey) throws(SecretStoreError) {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: Self.accessibility,
        ]
        let updated = SecItemUpdate(query(key) as CFDictionary, attributes as CFDictionary)
        switch updated {
        case errSecSuccess:
            return
        case errSecItemNotFound:
            let added = SecItemAdd(query(key).merging(attributes) { $1 } as CFDictionary, nil)
            guard added == errSecSuccess else { throw SecretStoreError(status: added) }
        default:
            throw SecretStoreError(status: updated)
        }
    }

    public func delete(_ key: SecretKey) throws(SecretStoreError) {
        let status = SecItemDelete(query(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SecretStoreError(status: status)
        }
    }
}

/// An in-memory `SecretStore` for tests and previews. `failing` makes the
/// named operations throw, to exercise the error paths.
public final class InMemorySecretStore: SecretStore {
    public enum Operation: Sendable, Hashable { case read, write, delete }

    private struct State {
        var items: [SecretKey: Data] = [:]
        var failing: Set<Operation> = []
    }

    private let state = Mutex(State())

    public init(items: [SecretKey: Data] = [:]) {
        state.withLock { $0.items = items }
    }

    public func setFailing(_ operations: Set<Operation>) {
        state.withLock { $0.failing = operations }
    }

    /// What is stored, without going through the failure switch.
    public func peek(_ key: SecretKey) -> Data? {
        state.withLock { $0.items[key] }
    }

    public func read(_ key: SecretKey) throws(SecretStoreError) -> Data? {
        try state.withLock { (state) throws(SecretStoreError) -> Data? in
            if state.failing.contains(.read) { throw SecretStoreError(status: errSecInteractionNotAllowed) }
            return state.items[key]
        }
    }

    public func write(_ data: Data, for key: SecretKey) throws(SecretStoreError) {
        try state.withLock { (state) throws(SecretStoreError) in
            if state.failing.contains(.write) { throw SecretStoreError(status: errSecInteractionNotAllowed) }
            state.items[key] = data
        }
    }

    public func delete(_ key: SecretKey) throws(SecretStoreError) {
        try state.withLock { (state) throws(SecretStoreError) in
            if state.failing.contains(.delete) { throw SecretStoreError(status: errSecInteractionNotAllowed) }
            state.items[key] = nil
        }
    }
}

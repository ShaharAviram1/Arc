import ArcAPI
import ArcTestSupport
import Foundation
import Security
import Testing
@testable import ArcAuth

@Test func moduleLinks() {
    #expect(ArcAuth.name == "ArcAuth")
}

let secret = "tok-SECRET-abcdefghij0123456789"
let email = "viewer@arc.test"
let password = "pass-WORD-9876"

let tokenAnswer = """
{"token": "\(secret)", "expires_at": "2027-06-24T10:00:00.123456Z",
 "user": {"id": 7, "email": "\(email)", "role": "user", "timezone": "UTC",
          "created_at": "2026-12-26T10:00:00Z", "is_demo": false}}
"""

struct Harness {
    let server: StubServer
    let secrets: InMemorySecretStore
    let store: CredentialStore
    let client: APIClient
    let auth: DeviceAuth

    init(scheme: String = "https", handler: @escaping StubServer.Handler) {
        server = StubServer(scheme: scheme, handler: handler)
        secrets = InMemorySecretStore()
        store = CredentialStore(secrets: secrets)
        client = APIClient(address: server.address, credentials: store, configuration: server.configuration())
        auth = DeviceAuth(client: client, store: store)
    }

    func signedIn() async throws -> Harness {
        try await store.save(Credential(token: BearerToken(secret), userID: 7, expiresAt: .distantFuture))
        return self
    }
}

/// Every sign-out signal `store` has sent. Call once every action under test
/// has returned: the stream is finished first, so this reads exactly what was
/// sent and returns (no clock involved); the bound only turns a hang into a
/// failure.
func signals(_ store: CredentialStore) async throws -> [SignOutReason] {
    await store.finishSignOuts()
    return try await withTimeout(60) {
        var reasons: [SignOutReason] = []
        for await reason in store.signOuts { reasons.append(reason) }
        return reasons
    }
}

@Suite("Sign-in")
struct SignInTests {
    @Test func storesTheTokenAndSendsTheRightBody() async throws {
        let h = Harness { _, _ in .json(tokenAnswer, headers: ["Cache-Control": "no-store"]) }
        let user = try await h.auth.signIn(email: email, password: password, deviceName: "Shahar’s iPad")
        #expect(user.id == 7)
        #expect(user.email == email)

        let request = try #require(h.server.requests.first)
        #expect(request.request.httpMethod == "POST")
        #expect(request.request.url?.path() == "/api/auth/token")
        #expect(request.header("Authorization") == nil)
        #expect(request.header("Origin") == "https://\(h.server.host)")
        #expect(request.header("Content-Type") == "application/json")
        let body = try #require(request.body)
        let sent = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
        let deviceID = try await h.store.deviceID()
        #expect(sent == ["email": email, "password": password, "device_id": deviceID, "label": "Shahar’s iPad"])

        let stored = try #require(await h.store.credential())
        #expect(stored.token == BearerToken(secret))
        #expect(stored.userID == 7)
        #expect(await h.store.bearerToken() == BearerToken(secret))
    }

    @Test func labelIsOmittedWhenNothingIsLeft() async throws {
        let h = Harness { _, _ in .json(tokenAnswer) }
        _ = try await h.auth.signIn(email: email, password: password, deviceName: " \u{7}\t ")
        let body = try #require(h.server.requests.first?.body)
        let sent = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
        #expect(sent["label"] == nil)
        #expect(Set(sent.keys) == ["email", "password", "device_id"])
    }

    @Test func laterRequestsCarryTheNewToken() async throws {
        let h = Harness { request, _ in
            request.url?.path() == "/api/auth/token" ? .json(tokenAnswer) : .json(#"{"ok": 1}"#)
        }
        _ = try await h.auth.signIn(email: email, password: password, deviceName: "iPad")
        _ = try await h.client.send(Endpoint<[String: Int]>(.get, "/api/home"))
        #expect(h.server.requests.last?.header("Authorization") == "Bearer \(secret)")
    }

    private func refusal(_ reply: StubServer.Reply) async -> SignInError? {
        let h = Harness { _, _ in reply }
        // The catch only records the error and the checks run after it: Swift
        // 6.3.3 (Xcode 26.6, the CI image) crashed compiling this file in
        // MandatoryAllocBoxToStack while the checks sat inside typed catches.
        var refused: SignInError?
        do {
            _ = try await h.auth.signIn(email: email, password: password, deviceName: "iPad")
        } catch {
            refused = error
        }
        guard let refused else { return nil }
        #expect(await h.store.credential() == nil)
        for text in [email, password] {
            #expect(!String(describing: refused).contains(text))
            #expect(!String(reflecting: refused).contains(text))
        }
        return refused
    }

    @Test func refusals() async {
        #expect(await refusal(.json(401, #"{"detail": "invalid credentials"}"#)) == .invalidCredentials)
        #expect(await refusal(.json(429, #"{"detail": "too many login attempts"}"#, headers: ["Retry-After": "300"]))
            == .rateLimited(retryAfter: 300))
        #expect(await refusal(.json(422, #"{"detail": [{"type": "value_error", "loc": ["body", "device_id"], "msg": "device_id must be a version 4 UUID"}]}"#))
            == .rejected(fields: ["device_id"]))
        #expect(await refusal(.json(422, #"{"detail": [{"type": "json_invalid", "loc": ["body"], "msg": "JSON decode error"}]}"#))
            == .rejected(fields: []))
        #expect(await refusal(.json(403, #"{"detail": "origin not allowed"}"#)) == .server(status: 403))
        #expect(await refusal(.json(502, "bad gateway")) == .server(status: 502))
        #expect(await refusal(.json(200, #"{"token": 5}"#)) == .unexpectedResponse)
    }

    @Test func networkFailure() async {
        let h = Harness { _, _ in throw URLError(.timedOut) }
        await #expect(throws: SignInError.network(.timedOut)) {
            _ = try await h.auth.signIn(email: email, password: password, deviceName: "iPad")
        }
    }

    @Test func keychainFailureOnSave() async throws {
        let h = Harness { _, _ in .json(tokenAnswer) }
        _ = try await h.store.deviceID()
        h.secrets.setFailing([.write])
        await #expect(throws: SignInError.storage(SecretStoreError(status: errSecInteractionNotAllowed))) {
            _ = try await h.auth.signIn(email: email, password: password, deviceName: "iPad")
        }
    }

    @Test func requestBodyIsRedacted() {
        let body = TokenRequest(email: email, password: password, deviceID: "d", label: nil)
        for text in [String(describing: body), String(reflecting: body)] {
            #expect(!text.contains(password))
            #expect(!text.contains(email))
        }
    }
}

let secondSecret = "tok-SECOND-zyxwvutsrq9876543210"
let secondTokenAnswer = tokenAnswer.replacingOccurrences(of: secret, with: secondSecret)
let notAuthenticated = StubServer.Reply.json(401, #"{"detail": "not authenticated"}"#)

@Suite("Sign-out")
struct SignOutTests {
    @Test func forgetsTheTokenBeforeTheServerAnswers() async throws {
        let gate = Gate()
        let h = try await Harness { _, _ in
            gate.pass()
            return .noContent
        }.signedIn()
        let deviceID = try await h.store.deviceID()

        let signingOut = Task { try await h.auth.signOut() }
        try await gate.arrived()
        // The DELETE is on the wire and unanswered: the device is already
        // signed out locally.
        #expect(await h.store.credential() == nil)
        #expect(await h.store.bearerToken() == nil)
        #expect(h.secrets.peek(.credential) == nil)
        gate.open()
        try await signingOut.value

        let request = try #require(h.server.requests.first)
        #expect(h.server.requests.count == 1)
        #expect(request.request.httpMethod == "DELETE")
        #expect(request.request.url?.path() == "/api/auth/token")
        #expect(request.header("Authorization") == "Bearer \(secret)")
        #expect(request.header("Origin") == "https://\(h.server.host)")
        #expect(request.request.timeoutInterval == DeviceAuth.signOutTimeout)
        #expect(try await h.store.deviceID() == deviceID)
        #expect(try await signals(h.store) == [.signedOut])
    }

    @Test func a401ToAnInFlightRequestAfterSignOutIsStillSignedOut() async throws {
        // A session request sent before sign-out is answered 401 after it
        // (the server ended the session): the reason stays "signed out".
        let gate = Gate()
        let h = try await Harness { request, _ in
            if request.url?.path() == "/api/slow" { gate.pass() }
            return notAuthenticated
        }.signedIn()
        let slow = Task { try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/slow")) }
        try await gate.arrived()

        try await h.auth.signOut()
        gate.open()
        await #expect(throws: APIError.unauthorized) { try await slow.value }

        #expect(await h.store.credential() == nil)
        #expect(try await signals(h.store) == [.signedOut])
    }

    enum Failure: CaseIterable, Sendable { case offline, serverError, refused }

    @Test(arguments: Failure.allCases)
    func endsSignedOutWhateverTheServerSays(failure: Failure) async throws {
        let h = try await Harness { _, _ in
            switch failure {
            case .offline: throw URLError(.notConnectedToInternet)
            case .serverError: return .json(500, "boom")
            case .refused: return notAuthenticated  // already revoked
            }
        }.signedIn()
        let deviceID = try await h.store.deviceID()
        try await h.auth.signOut()
        #expect(await h.store.credential() == nil)
        #expect(h.secrets.peek(.credential) == nil)
        #expect(try await h.store.deviceID() == deviceID)
        // A 401 to the explicit-token DELETE raises no second signal.
        #expect(try await signals(h.store) == [.signedOut])
    }

    @Test func cancellationStillEndsSignedOut() async throws {
        let gate = Gate()
        let h = try await Harness { _, _ in
            gate.pass()
            return .noContent
        }.signedIn()
        let signingOut = Task { try await h.auth.signOut() }
        try await gate.arrived()
        signingOut.cancel()
        try await withTimeout(60) { try await signingOut.value }
        gate.open()
        #expect(await h.store.credential() == nil)
        #expect(h.secrets.peek(.credential) == nil)
        #expect(try await signals(h.store) == [.signedOut])
    }

    @Test func aFailedKeychainDeleteIsReportedAndTheTokenIsNeverSentAgain() async throws {
        let h = try await Harness { _, _ in .noContent }.signedIn()
        h.secrets.setFailing([.delete])
        await #expect(throws: SecretStoreError(status: errSecInteractionNotAllowed)) {
            try await h.auth.signOut()
        }
        // The server was still told, once.
        #expect(h.server.requests.count == 1)
        #expect(h.server.requests.first?.request.httpMethod == "DELETE")
        // The Keychain still holds it, but this process never uses it again.
        #expect(h.secrets.peek(.credential) != nil)
        #expect(await h.store.credential() == nil)
        #expect(await h.store.bearerToken() == nil)
        await #expect(throws: APIError.unauthorized) {
            _ = try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/home"))
        }
        #expect(h.server.requests.count == 1)
        #expect(try await signals(h.store) == [.signedOut])
    }

    @Test func clearReportsAFailedKeychainDelete() async throws {
        let h = try await Harness { _, _ in .noContent }.signedIn()
        h.secrets.setFailing([.delete])
        await #expect(throws: SecretStoreError(status: errSecInteractionNotAllowed)) {
            try await h.store.clear()
        }
        #expect(await h.store.bearerToken() == nil)
        // Clearing again still reports it: the item is still there.
        await #expect(throws: SecretStoreError(status: errSecInteractionNotAllowed)) {
            try await h.store.clear()
        }
        h.secrets.setFailing([])
        try await h.store.clear()
        #expect(h.secrets.peek(.credential) == nil)
        #expect(try await signals(h.store) == [.signedOut])
    }

    @Test func signedOutSendsNothing() async throws {
        let h = Harness { _, _ in .noContent }
        try await h.auth.signOut()
        #expect(h.server.requests.isEmpty)
        #expect(try await signals(h.store) == [])
    }
}

@Suite("401 mid-session")
struct SessionEndedTests {
    @Test func concurrent401sClearOnceAndSignalOnce() async throws {
        let h = try await Harness { _, _ in notAuthenticated }.signedIn()
        let deviceID = try await h.store.deviceID()

        await withTaskGroup(of: Void.self) { group in
            for index in 0..<8 {
                group.addTask {
                    _ = try? await h.client.send(Endpoint<EmptyResponse>(.get, "/api/thing/\(index)"))
                }
            }
        }

        #expect(await h.store.credential() == nil)
        #expect(await h.store.bearerToken() == nil)
        #expect(try await h.store.deviceID() == deviceID)

        // Nothing more is sent with the old token.
        let sent = h.server.requests.count
        await #expect(throws: APIError.unauthorized) {
            _ = try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/home"))
        }
        #expect(h.server.requests.count == sent)
        #expect(try await signals(h.store) == [.sessionEnded])
    }

    @Test func aFailedKeychainDeleteStillStopsTheToken() async throws {
        let h = try await Harness { _, _ in .json(401, "{}") }.signedIn()
        h.secrets.setFailing([.delete])

        _ = try? await h.client.send(Endpoint<EmptyResponse>(.get, "/api/a"))
        await #expect(throws: APIError.unauthorized) {
            _ = try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/b"))
        }
        #expect(h.server.requests.count == 1)
        // The Keychain still holds the refused token; the store never hands
        // it out, as a credential or as a bearer.
        #expect(h.secrets.peek(.credential) != nil)
        #expect(await h.store.credential() == nil)
        #expect(await h.store.bearerToken() == nil)
        #expect(await h.store.isSignedIn == false)
        #expect(try await signals(h.store) == [.sessionEnded])
    }

    @Test func aStale401DoesNotSignOutANewerSession() async throws {
        let h = try await Harness { _, _ in .noContent }.signedIn()
        await h.store.tokenRejected(BearerToken("an-older-token"))
        #expect(await h.store.bearerToken() == BearerToken(secret))
        #expect(try await signals(h.store) == [])
    }

    @Test func a401ToTheOldTokenAfterANewSignInKeepsTheNewOne() async throws {
        // Request A leaves with token A and is held; the user signs in again
        // (token B is stored); A is then answered 401. B must survive and no
        // signal may fire.
        let gate = Gate()
        let h = try await Harness { request, _ in
            switch request.url?.path() {
            case "/api/slow":
                gate.pass()
                return notAuthenticated
            case "/api/auth/token":
                return .json(secondTokenAnswer)
            default:
                return .noContent
            }
        }.signedIn()

        let slow = Task { try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/slow")) }
        try await gate.arrived()
        #expect(h.server.requests.first?.header("Authorization") == "Bearer \(secret)")

        _ = try await h.auth.signIn(email: email, password: password, deviceName: "iPad")
        #expect(await h.store.bearerToken() == BearerToken(secondSecret))

        gate.open()
        await #expect(throws: APIError.unauthorized) { try await slow.value }

        #expect(await h.store.bearerToken() == BearerToken(secondSecret))
        #expect(h.secrets.peek(.credential) != nil)
        _ = try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/home"))
        #expect(h.server.requests.last?.header("Authorization") == "Bearer \(secondSecret)")
        #expect(try await signals(h.store) == [])
    }
}

@Suite("Credential and device identity")
struct CredentialTests {
    @Test func credentialNeverShowsItsToken() {
        let credential = Credential(token: BearerToken(secret), userID: 7, expiresAt: .distantFuture)
        for text in [String(describing: credential), String(reflecting: credential), "\(credential)", "\(Optional(credential) as Any)"] {
            #expect(!text.contains(secret), "\(text)")
        }
        var dumped = ""
        dump(credential, to: &dumped)
        #expect(!dumped.contains(secret))
        #expect(dumped.contains("7"))
    }

    @Test func deviceIDIsAPersistentLowercaseV4() async throws {
        let secrets = InMemorySecretStore()
        let store = CredentialStore(secrets: secrets)
        let id = try await store.deviceID()
        #expect(id == id.lowercased())
        #expect(DeviceIdentity.canonical(id) == id)
        #expect(id.count == 36)
        #expect(Array(id)[14] == "4")
        #expect(try await store.deviceID() == id)
        // A new store over the same Keychain (an app relaunch) keeps it.
        #expect(try await CredentialStore(secrets: secrets).deviceID() == id)
    }

    @Test func canonicalDeviceID() {
        #expect(DeviceIdentity.canonical("9F1C2B3A-4D5E-4F60-8A7B-0C1D2E3F4A5B") == "9f1c2b3a-4d5e-4f60-8a7b-0c1d2e3f4a5b")
        #expect(DeviceIdentity.canonical("9f1c2b3a-4d5e-1f60-8a7b-0c1d2e3f4a5b") == nil)  // v1
        #expect(DeviceIdentity.canonical("not a uuid") == nil)
        let minted = (0..<50).map { _ in DeviceIdentity.mint() }
        #expect(minted.allSatisfy { DeviceIdentity.canonical($0) == $0 })
    }

    @Test func labels() {
        #expect(DeviceLabel.make("Shahar’s iPad") == "Shahar’s iPad")
        #expect(DeviceLabel.make("  iPad\u{0}\n Pro\u{7F}\u{85} ") == "iPad Pro")
        #expect(DeviceLabel.make("") == nil)
        #expect(DeviceLabel.make("\u{1}\u{2}") == nil)
        let long = String(repeating: "a", count: 100)
        #expect(DeviceLabel.make(long) == String(repeating: "a", count: 64))
        // Cut on a character boundary, counting code points as the server does.
        let flags = String(repeating: "🇮🇱", count: 40)  // two scalars each
        let cut = DeviceLabel.make(flags)
        #expect(cut?.unicodeScalars.count == 64)
        #expect(cut == String(repeating: "🇮🇱", count: 32))
        let family = "a" + String(repeating: "👨‍👩‍👧", count: 20)  // five scalars each
        #expect((DeviceLabel.make(family)?.unicodeScalars.count ?? 99) <= 64)
    }

    @Test func clearingWhenSignedOutSignalsNothing() async throws {
        let store = CredentialStore(secrets: InMemorySecretStore())
        try await store.clear()
        #expect(try await signals(store) == [])
    }
}

@Suite("Player cookie")
struct PlayerCookieTests {
    @Test func httpsCookie() throws {
        let address = try #require(ServerAddress(string: "https://arc.atomworks.dev"))
        let cookie = try #require(PlayerCookie.make(for: address, token: BearerToken(secret)))
        #expect(cookie.name == "arc_session")
        #expect(cookie.value == secret)
        #expect(cookie.domain == "arc.atomworks.dev")
        #expect(!cookie.domain.hasPrefix("."))
        #expect(cookie.path == "/")
        #expect(cookie.isSecure)
        #expect(cookie.isSessionOnly)
        // Host-only: it would go to the host itself and not to a subdomain.
        let jar = HTTPCookieStorage.sharedCookieStorage(forGroupContainerIdentifier: "arc-test-\(UUID().uuidString)")
        jar.setCookie(cookie)
        #expect(jar.cookies(for: URL(string: "https://arc.atomworks.dev/media/1/index.m3u8")!)?.count == 1)
        #expect(jar.cookies(for: URL(string: "https://x.arc.atomworks.dev/")!)?.isEmpty ?? true)
        jar.deleteCookie(cookie)
    }

    @Test func localhostCookieIsNotSecure() throws {
        let address = try #require(ServerAddress(string: "http://localhost:8000"))
        let cookie = try #require(PlayerCookie.make(for: address, token: BearerToken(secret)))
        #expect(cookie.domain == "localhost")
        #expect(!cookie.isSecure)
        #expect(cookie.path == "/")
    }

    @Test func doesNotTouchTheSharedJar() throws {
        let address = try #require(ServerAddress(string: "https://arc.atomworks.dev"))
        let before = HTTPCookieStorage.shared.cookies?.count ?? 0
        _ = PlayerCookie.make(for: address, token: BearerToken(secret))
        #expect((HTTPCookieStorage.shared.cookies?.count ?? 0) == before)
        #expect(!(HTTPCookieStorage.shared.cookies ?? []).contains { $0.value == secret })
    }
}

@Suite("Keychain")
struct KeychainTests {
    /// The real Keychain in the simulator, default access group (the test
    /// runner has no Keychain Sharing entitlement, so the app's shared group
    /// cannot be exercised here).
    @Test func roundTrip() throws {
        let service = "dev.atomworks.arc.tests.\(UUID().uuidString)"
        let keychain = KeychainStore(service: service, accessGroup: nil)
        var firstWrite: SecretStoreError?
        do {
            try keychain.write(Data("one".utf8), for: .credential)
        } catch {
            firstWrite = error
        }
        if let firstWrite {
            guard firstWrite.status == errSecMissingEntitlement else { throw firstWrite }
            withKnownIssue("""
                the test runner has no Keychain entitlement on this platform: this run proved \
                nothing about the Keychain (round trip, accessibility, iCloud sync); the \
                simulator run under make ios-test is the one that counts
                """) {
                throw firstWrite
            }
            return
        }
        defer { try? keychain.delete(.credential) }
        #expect(try keychain.read(.credential) == Data("one".utf8))
        try keychain.write(Data("two".utf8), for: .credential)
        #expect(try keychain.read(.credential) == Data("two".utf8))

        // The item as the Keychain holds it, found whether or not it syncs.
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: SecretKey.credential.rawValue,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecUseDataProtectionKeychain as String: true,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var result: CFTypeRef?
        #expect(SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess)
        let items = try #require(result as? [[String: Any]])
        #expect(items.count == 1)
        let attributes = try #require(items.first)
        #expect(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlock as String)
        #expect(attributes[kSecAttrAccessible as String] as? String == KeychainStore.accessibility as String)
        #expect((attributes[kSecAttrSynchronizable as String] as? NSNumber)?.boolValue ?? false == false)

        #expect(try keychain.read(.deviceID) == nil)
        try keychain.delete(.credential)
        #expect(try keychain.read(.credential) == nil)
        try keychain.delete(.credential)
    }
}

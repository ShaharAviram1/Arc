import ArcAPI
import ArcTestSupport
import Foundation
import Synchronization
import Testing
@testable import ArcAuth

let meAnswer = """
{"id": 7, "email": "\(email)", "role": "admin", "timezone": "UTC",
 "created_at": "2026-12-26T10:00:00Z", "is_demo": false}
"""

let viewer = Account(userID: 7, profile: Account.Profile(email: email, role: .user))
let admin = Account(userID: 7, profile: Account.Profile(email: email, role: .admin))

@MainActor
extension Harness {
    func session() -> Session {
        Session(auth: auth, deviceName: "Test iPad")
    }
}

/// Ends the store's signal stream and lets `session` act on everything sent
/// so far, then returns: no clock involved (the bound only turns a hang into
/// a failure).
@MainActor
func drain(_ session: Session, _ store: CredentialStore) async throws {
    await store.finishSignOuts()
    try await withTimeout(60) { await session.listen() }
}

func path(_ request: URLRequest) -> String { request.url?.path() ?? "" }

@MainActor
@Suite("Session: launch")
struct SessionLaunchTests {
    @Test func noCredentialShowsSignIn() async throws {
        let h = Harness { _, _ in .json(meAnswer) }
        let session = h.session()
        #expect(session.state == .launching)
        await session.launch()
        #expect(session.state == .signedOut(nil))
        #expect(h.server.requests.isEmpty)
    }

    @Test func confirmedCredentialSignsIn() async throws {
        let h = try await Harness { _, _ in .json(meAnswer) }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedIn(admin))

        let request = try #require(h.server.requests.first)
        #expect(request.request.httpMethod == "GET")
        #expect(path(request.request) == "/api/auth/me")
        #expect(request.header("Authorization") == "Bearer \(secret)")
        #expect(h.server.requests.count == 1)
    }

    @Test func refusedCredentialSignsOutOnce() async throws {
        let h = try await Harness { _, _ in .json(401, #"{"detail": "not authenticated"}"#) }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedOut(.sessionEnded))
        #expect(h.secrets.peek(.credential) == nil)
        #expect(await h.store.credential() == nil)

        try await drain(session, h.store)
        #expect(session.handledSignals == [.sessionEnded])
        #expect(session.state == .signedOut(.sessionEnded))
    }

    @Test func offlineLaunchStaysSignedInAndLaterFillsTheProfile() async throws {
        let online = Mutex(false)
        let h = try await Harness { _, _ in
            guard online.withLock({ $0 }) else { throw URLError(.notConnectedToInternet) }
            return .json(meAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedIn(Account(userID: 7, profile: nil)))
        #expect(h.secrets.peek(.credential) != nil)

        // Still offline: nothing changes.
        await session.refreshProfile()
        #expect(session.state == .signedIn(Account(userID: 7, profile: nil)))

        online.withLock { $0 = true }
        await session.refreshProfile()
        #expect(session.state == .signedIn(admin))

        try await drain(session, h.store)
        #expect(session.handledSignals.isEmpty)
    }

    @Test(arguments: [500, 502, 503])
    func serverErrorAtLaunchStaysSignedIn(status: Int) async throws {
        let h = try await Harness { _, _ in .json(status, #"{"detail": "down"}"#) }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedIn(Account(userID: 7, profile: nil)))
        #expect(h.secrets.peek(.credential) != nil)
    }

    @Test func refreshProfileAfterA401EndsTheSession() async throws {
        let online = Mutex(false)
        let h = try await Harness { _, _ in
            guard online.withLock({ $0 }) else { throw URLError(.timedOut) }
            return .json(401, "{}")
        }.signedIn()
        let session = h.session()
        await session.launch()
        online.withLock { $0 = true }
        await session.refreshProfile()
        try await drain(session, h.store)
        #expect(session.state == .signedOut(.sessionEnded))
        #expect(session.handledSignals == [.sessionEnded])
    }

    @Test func runStartsOnce() async throws {
        let h = Harness { _, _ in .json(meAnswer) }
        let session = h.session()
        // Whichever call comes second returns at once rather than iterating
        // the stream a second time (an AsyncStream has one consumer).
        let first = Task { await session.run() }
        let second = Task { await session.run() }
        await h.store.finishSignOuts()
        try await withTimeout(60) {
            await first.value
            await second.value
        }
        #expect(session.state == .signedOut(nil))
    }
}

@MainActor
@Suite("Session: sign in")
struct SessionSignInTests {
    @Test func successSignsIn() async throws {
        let h = Harness { _, _ in .json(tokenAnswer) }
        let session = h.session()
        await session.launch()
        await session.signIn(email: "  \(email) ", password: password)
        #expect(session.state == .signedIn(viewer))
        #expect(session.signInError == nil)
        #expect(session.isSigningIn == false)
        #expect(await h.store.bearerToken() == BearerToken(secret))

        let body = try #require(h.server.requests.first?.body)
        let sent = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
        #expect(sent["email"] == email)
        #expect(sent["label"] == "Test iPad")
    }

    @Test func emptyFieldsSendNothing() async throws {
        let h = Harness { _, _ in .json(tokenAnswer) }
        let session = h.session()
        await session.launch()
        await session.signIn(email: " ", password: password)
        await session.signIn(email: email, password: "")
        #expect(h.server.requests.isEmpty)
        #expect(session.state == .signedOut(nil))
    }

    struct Refusal: Sendable, CustomTestStringConvertible {
        let name: String
        let reply: @Sendable () throws -> StubServer.Reply
        let message: String
        var testDescription: String { name }
    }

    nonisolated static let refusals: [Refusal] = [
        Refusal(name: "401", reply: { .json(401, #"{"detail": "invalid credentials"}"#) }, message: "Wrong email or password."),
        Refusal(
            name: "422",
            reply: { .json(422, #"{"detail": [{"loc": ["body", "email"], "msg": "bad", "type": "value_error"}]}"#) },
            message: "Check the details you entered and try again."),
        Refusal(
            name: "429 with Retry-After",
            reply: { .json(429, #"{"detail": "too many"}"#, headers: ["Retry-After": "600"]) },
            message: "Too many attempts, try again in 10 minutes."),
        Refusal(
            name: "429 with a short Retry-After",
            reply: { .json(429, #"{"detail": "too many"}"#, headers: ["Retry-After": "30"]) },
            message: "Too many attempts, try again in 30 seconds."),
        Refusal(
            name: "429 without Retry-After",
            reply: { .json(429, #"{"detail": "too many"}"#) },
            message: "Too many attempts, try again in a little while."),
        Refusal(
            name: "transport",
            reply: { throw URLError(.cannotConnectToHost) },
            message: "Could not reach the server. Check your connection and try again."),
        Refusal(name: "500", reply: { .json(500, #"{"detail": "boom"}"#) }, message: "Something went wrong. Please try again."),
        Refusal(name: "503", reply: { .json(503, "") }, message: "Something went wrong. Please try again."),
    ]

    @Test(arguments: refusals)
    func refusalsBecomeSentences(_ refusal: Refusal) async throws {
        let h = Harness { _, _ in try refusal.reply() }
        let session = h.session()
        await session.launch()
        await session.signIn(email: email, password: password)
        #expect(session.state == .signedOut(nil))
        #expect(session.signInError == refusal.message)
        #expect(session.isSigningIn == false)
        #expect(await h.store.credential() == nil)
        let shown = try #require(session.signInError)
        #expect(!shown.contains(email))
        #expect(!shown.contains(password))

        session.clearSignInError()
        #expect(session.signInError == nil)
    }

    @Test func signingInClearsTheNote() async throws {
        let h = try await Harness { request, _ in
            path(request) == "/api/auth/me" ? .json(401, "{}") : .json(tokenAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedOut(.sessionEnded))
        await session.signIn(email: email, password: password)
        #expect(session.state == .signedIn(viewer))
    }
}

@MainActor
@Suite("Session: sign out")
struct SessionSignOutTests {
    @Test func signOutForgetsTheTokenAndTellsTheServer() async throws {
        let h = try await Harness { request, _ in
            request.httpMethod == "DELETE" ? .noContent : .json(meAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        await session.signOut()
        #expect(session.state == .signedOut(nil))
        #expect(h.secrets.peek(.credential) == nil)

        let delete = try #require(h.server.requests.last)
        #expect(delete.request.httpMethod == "DELETE")
        #expect(path(delete.request) == "/api/auth/token")
        #expect(delete.header("Authorization") == "Bearer \(secret)")

        // The store's `.signedOut` signal leaves the state as sign-out set it.
        try await drain(session, h.store)
        #expect(session.handledSignals == [.signedOut])
        #expect(session.state == .signedOut(nil))
    }

    @Test func failedKeychainDeleteStillSignsOutAndSaysSo() async throws {
        let h = try await Harness { request, _ in
            request.httpMethod == "DELETE" ? .noContent : .json(meAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        h.secrets.setFailing([.delete])
        await session.signOut()
        #expect(session.state == .signedOut(.signOutNotForgotten))
        #expect(h.secrets.peek(.credential) != nil)
        #expect(await h.store.bearerToken() == nil)

        try await drain(session, h.store)
        #expect(session.state == .signedOut(.signOutNotForgotten))
    }

    @Test func serverUnreachableAtSignOutChangesNothing() async throws {
        let h = try await Harness { request, _ in
            if request.httpMethod == "DELETE" { throw URLError(.notConnectedToInternet) }
            return .json(meAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        await session.signOut()
        #expect(session.state == .signedOut(nil))
        #expect(h.secrets.peek(.credential) == nil)
    }

    @Test func aLateSignOutDoesNotUndoANewerSignIn() async throws {
        let gate = Gate()
        let h = try await Harness { request, _ in
            switch (request.httpMethod, path(request)) {
            case ("DELETE", _):
                gate.pass()
                return .noContent
            case ("POST", _): return .json(tokenAnswer)
            default: return .json(meAnswer)
            }
        }.signedIn()
        let session = h.session()
        await session.launch()
        h.secrets.setFailing([.delete])
        let signingOut = Task { await session.signOut() }
        try await gate.arrived()
        #expect(session.state == .signedOut(nil))

        h.secrets.setFailing([])
        await session.signIn(email: email, password: password)
        #expect(session.state == .signedIn(viewer))

        gate.open()
        await signingOut.value
        #expect(session.state == .signedIn(viewer))
    }

    @Test func sessionEndedMidSessionShowsSignInWithTheNote() async throws {
        let h = try await Harness { request, _ in
            path(request) == "/api/home" ? .json(401, #"{"detail": "not authenticated"}"#) : .json(meAnswer)
        }.signedIn()
        let session = h.session()
        await session.launch()
        #expect(session.state == .signedIn(admin))

        await #expect(throws: APIError.unauthorized) {
            _ = try await h.client.send(Endpoint<EmptyResponse>(.get, "/api/home"))
        }
        try await drain(session, h.store)
        #expect(session.state == .signedOut(.sessionEnded))
        #expect(session.handledSignals == [.sessionEnded])
        #expect(h.secrets.peek(.credential) == nil)
    }
}

@Suite("Session: helpers")
struct SessionHelperTests {
    @Test(arguments: [
        (1.0, "1 second"), (0.2, "1 second"), (30, "30 seconds"), (89, "89 seconds"),
        (90, "2 minutes"), (600, "10 minutes"), (601, "11 minutes"),
    ] as [(TimeInterval, String)])
    func waitPhrase(seconds: TimeInterval, phrase: String) {
        #expect(SignInMessage.waitPhrase(seconds) == phrase)
    }

    @Test func cancelledSignInSaysNothing() {
        #expect(SignInMessage.text(for: .cancelled) == nil)
    }

    @Test func accessGroupNeedsBothHalves() {
        #expect(KeychainAccessGroup.resolve(prefix: "ABCDE12345.", group: "dev.atomworks.arc.shared") == "ABCDE12345.dev.atomworks.arc.shared")
        #expect(KeychainAccessGroup.resolve(prefix: "ABCDE12345", group: "dev.atomworks.arc.shared") == "ABCDE12345.dev.atomworks.arc.shared")
        #expect(KeychainAccessGroup.resolve(prefix: "", group: "dev.atomworks.arc.shared") == nil)
        #expect(KeychainAccessGroup.resolve(prefix: nil, group: "dev.atomworks.arc.shared") == nil)
        #expect(KeychainAccessGroup.resolve(prefix: "ABCDE12345.", group: nil) == nil)
        #expect(KeychainAccessGroup.resolve(prefix: "$(AppIdentifierPrefix)", group: "x") == nil)
    }

    @MainActor
    @Test func deviceLabelIsTheCleanedName() {
        let session = Session.preview(.signedIn(viewer), deviceName: "  Shahar’s iPad\n")
        #expect(session.deviceLabel == "Shahar’s iPad")
    }
}

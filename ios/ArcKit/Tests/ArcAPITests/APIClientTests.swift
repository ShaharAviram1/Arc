import ArcAPI
import ArcTestSupport
import Foundation
import Testing

private let token = BearerToken("tok-SECRET-1234567890")

private func client(_ server: StubServer, token: BearerToken? = token) -> (APIClient, FakeCredentials) {
    let credentials = FakeCredentials(token: token)
    return (APIClient(address: server.address, credentials: credentials, configuration: server.configuration()), credentials)
}

private struct Echo: Codable, Sendable, Equatable { let ok: Bool }

@Suite("APIClient headers")
struct APIClientHeaderTests {
    @Test func bearerOnEveryAuthenticatedRequest() async throws {
        let server = StubServer { _, _ in .json(#"{"ok": true}"#) }
        let (api, _) = client(server)
        let echo = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        #expect(echo == Echo(ok: true))
        _ = try await api.send(try Endpoint<Echo>.json(.post, "/api/x", body: ["a": 1]))
        #expect(server.requests.count == 2)
        for recorded in server.requests {
            #expect(recorded.header("Authorization") == "Bearer tok-SECRET-1234567890")
            #expect(recorded.header("Accept") == "application/json")
        }
    }

    @Test func noBearerOnAnUnauthenticatedRequest() async throws {
        let server = StubServer { _, _ in .noContent }
        let (api, _) = client(server)
        _ = try await api.send(Endpoint<EmptyResponse>(.post, "/api/auth/token", authorization: .none))
        #expect(server.requests.first?.header("Authorization") == nil)
    }

    @Test func explicitTokenIsSent() async throws {
        let server = StubServer { _, _ in .noContent }
        let (api, _) = client(server, token: nil)
        _ = try await api.send(Endpoint<EmptyResponse>(.delete, "/api/auth/token", authorization: .token(BearerToken("other"))))
        #expect(server.requests.first?.header("Authorization") == "Bearer other")
    }

    @Test(arguments: [HTTPMethod.post, .put, .patch, .delete])
    func originOnUnsafeMethods(method: HTTPMethod) async throws {
        let server = StubServer { _, _ in .noContent }
        let (api, _) = client(server)
        _ = try await api.send(Endpoint<EmptyResponse>(method, "/api/thing/1"))
        let recorded = try #require(server.requests.first)
        #expect(recorded.request.httpMethod == method.rawValue)
        #expect(recorded.header("Origin") == "https://\(server.host)")
    }

    @Test func noOriginOnGet() async throws {
        // The server's CSRF check ignores reads (csrf.py), so none is sent.
        let server = StubServer { _, _ in .json(#"{"ok": true}"#) }
        let (api, _) = client(server)
        _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        #expect(server.requests.first?.header("Origin") == nil)
    }

    @Test func jsonBodyAndQuery() async throws {
        let server = StubServer { _, _ in .noContent }
        let (api, _) = client(server)
        var endpoint = try Endpoint<EmptyResponse>.json(.post, "/api/things", body: ["name": "x"])
        endpoint.query = [URLQueryItem(name: "page", value: "2")]
        _ = try await api.send(endpoint)
        let recorded = try #require(server.requests.first)
        #expect(recorded.request.url?.absoluteString == "https://\(server.host)/api/things?page=2")
        #expect(recorded.header("Content-Type") == "application/json")
        let body = try #require(recorded.body)
        #expect(try JSONDecoder().decode([String: String].self, from: body) == ["name": "x"])
    }

    @Test func neverSendsOrKeepsCookies() async throws {
        let server = StubServer { _, _ in
            .json(#"{"ok": true}"#, headers: ["Set-Cookie": "arc_session=from-server; Path=/; Secure"])
        }
        // A cookie for this host in the shared jar must not ride along either.
        let planted = try #require(HTTPCookie(properties: [
            .name: "arc_session", .value: "planted", .domain: server.host, .path: "/", .secure: "TRUE",
        ]))
        HTTPCookieStorage.shared.setCookie(planted)
        defer { HTTPCookieStorage.shared.deleteCookie(planted) }

        let (api, _) = client(server)
        _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        _ = try await api.send(Endpoint<Echo>(.post, "/api/home"))
        #expect(server.requests.count == 2)
        for recorded in server.requests {
            #expect(recorded.header("Cookie") == nil)
            #expect(recorded.request.httpShouldHandleCookies == false)
        }
    }

    @Test func sessionConfigurationHasNoCookieJarOrCache() {
        let configuration = APIClient.sessionConfiguration()
        #expect(configuration.httpCookieStorage == nil)
        #expect(configuration.httpShouldSetCookies == false)
        #expect(configuration.httpCookieAcceptPolicy == .never)
        #expect(configuration.urlCache == nil)
        #expect(configuration.httpAdditionalHeaders?["Authorization"] == nil)
    }

    @Test func baseURLPathIsKept() async throws {
        let server = StubServer { _, _ in .noContent }
        let address = try #require(ServerAddress(string: "https://\(server.host)/arc/"))
        let api = APIClient(address: address, credentials: FakeCredentials(token: token), configuration: server.configuration())
        _ = try await api.send(Endpoint<EmptyResponse>(.get, "/api/health"))
        #expect(server.requests.first?.request.url?.path() == "/arc/api/health")
    }
}

@Suite("APIClient 401 handling")
struct APIClient401Tests {
    @Test func unauthorizedWithTheStoredTokenRejectsIt() async throws {
        let server = StubServer { _, _ in .json(401, #"{"detail": "not authenticated"}"#) }
        let (api, credentials) = client(server)
        await #expect(throws: APIError.unauthorized) {
            _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        }
        #expect(await credentials.rejections == [token])
        #expect(await credentials.token == nil)
    }

    @Test func noStoredTokenFailsWithoutARequest() async throws {
        let server = StubServer { _, _ in .json(#"{"ok": true}"#) }
        let (api, _) = client(server, token: nil)
        await #expect(throws: APIError.unauthorized) {
            _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        }
        #expect(server.requests.isEmpty)
    }

    @Test func unauthorizedOnSignInOrExplicitTokenRejectsNothing() async throws {
        let server = StubServer { _, _ in .json(401, #"{"detail": "invalid credentials"}"#) }
        let (api, credentials) = client(server)
        await #expect(throws: APIError.unauthorized) {
            _ = try await api.send(Endpoint<Echo>(.post, "/api/auth/token", authorization: .none))
        }
        await #expect(throws: APIError.unauthorized) {
            _ = try await api.send(Endpoint<EmptyResponse>(.delete, "/api/auth/token", authorization: .token(token)))
        }
        #expect(await credentials.rejections.isEmpty)
        #expect(await credentials.token == token)
    }
}

@Suite("APIClient error mapping")
struct APIClientErrorTests {
    private func failure(_ reply: StubServer.Reply) async -> APIError? {
        let server = StubServer { _, _ in reply }
        let (api, _) = client(server)
        do throws(APIError) {
            _ = try await api.send(Endpoint<Echo>(.post, "/api/thing"))
            return nil
        } catch {
            return error
        }
    }

    @Test func statuses() async {
        #expect(await failure(.json(401, #"{"detail": "x"}"#)) == .unauthorized)
        #expect(await failure(.json(403, #"{"detail": "origin not allowed"}"#)) == .forbidden(.message("origin not allowed")))
        #expect(await failure(.json(404, #"{"detail": "show not found"}"#)) == .notFound(.message("show not found")))
        #expect(await failure(.json(409, #"{"detail": "trip_not_active"}"#)) == .conflict(.message("trip_not_active")))
        #expect(await failure(.json(409, #"{"detail": {"code": "stale", "message": "Reload."}}"#))
            == .conflict(.coded(code: "stale", message: "Reload.")))
        #expect(await failure(.json(500, "<html>oops</html>")) == .server(status: 500, detail: nil))
        #expect(await failure(.json(418, #"{"detail": "teapot"}"#)) == .http(status: 418, detail: .message("teapot")))
        #expect(await failure(Reply(status: 404)) == .notFound(nil))
    }

    private typealias Reply = StubServer.Reply

    @Test func unprocessableKeepsTheServersWordsAndNeverTheInput() async throws {
        let body = #"""
        {"detail": [{"type": "value_error", "loc": ["body", "device_id"], "msg": "device_id must be a version 4 UUID", "input": "hunter2"},
                    {"type": "missing", "loc": ["body", "items", 0], "msg": "Field required"}]}
        """#
        let error = await failure(.json(422, body))
        guard case .unprocessable(.validation(let issues)) = error else {
            Issue.record("expected a validation error, got \(String(describing: error))")
            return
        }
        #expect(issues.map(\.field) == ["device_id", "items.0"])
        #expect(issues.first?.message == "device_id must be a version 4 UUID")
        #expect(!String(describing: error).contains("hunter2"))
        #expect(await failure(.json(422, #"{"detail": {"email": "Not an address."}}"#)) == .unprocessable(.fields(["email": "Not an address."])))
    }

    @Test func rateLimitedCarriesRetryAfter() async {
        #expect(await failure(.json(429, #"{"detail": "too many login attempts"}"#, headers: ["Retry-After": "42"]))
            == .rateLimited(retryAfter: 42, detail: .message("too many login attempts")))
        #expect(await failure(.json(429, #"{"detail": "slow down"}"#)) == .rateLimited(retryAfter: nil, detail: .message("slow down")))
        #expect(await failure(.json(429, "{}", headers: ["Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"]))
            == .rateLimited(retryAfter: nil, detail: nil))
    }

    @Test func transportFailure() async {
        let server = StubServer { _, _ in throw URLError(.notConnectedToInternet) }
        let (api, credentials) = client(server)
        await #expect(throws: APIError.transport(.notConnectedToInternet)) {
            _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
        }
        #expect(await credentials.token == token)
    }

    @Test func decodingFailureNamesThePathOnly() async {
        let server = StubServer { _, _ in .json(#"{"ok": "SECRET-VALUE"}"#) }
        let (api, _) = client(server)
        do throws(APIError) {
            _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
            Issue.record("expected a decoding error")
        } catch {
            #expect(error == .decoding("ok"))
        }
    }

    @Test func emptyResponseIgnoresTheBody() async throws {
        let server = StubServer { _, _ in .noContent }
        let (api, _) = client(server)
        #expect(try await api.send(Endpoint<EmptyResponse>(.delete, "/api/x")) == EmptyResponse())
    }
}

@Suite("ServerAddress and JSON")
struct ServerAddressTests {
    @Test func originIsCanonical() throws {
        #expect(ServerAddress(string: "https://arc.atomworks.dev")?.origin == "https://arc.atomworks.dev")
        #expect(ServerAddress(string: "HTTPS://Arc.Atomworks.dev:443/")?.origin == "https://arc.atomworks.dev")
        #expect(ServerAddress(string: "http://localhost:8000")?.origin == "http://localhost:8000")
        #expect(ServerAddress(string: "http://localhost:80")?.origin == "http://localhost")
        #expect(ServerAddress(string: "http://[::1]:8000")?.origin == "http://[::1]:8000")
        #expect(ServerAddress(string: "http://[::1]:8000")?.host == "::1")
        let withPath = try #require(ServerAddress(string: "https://example.org/arc/"))
        #expect(withPath.origin == "https://example.org")
        #expect(withPath.baseURL.absoluteString == "https://example.org/arc")
    }

    @Test func refusesWhatIsNotAServer() {
        #expect(ServerAddress(string: "ftp://example.org") == nil)
        #expect(ServerAddress(string: "/api") == nil)
        #expect(ServerAddress(string: "https://user:pw@example.org") == nil)
        #expect(ServerAddress(string: "https://example.org?x=1") == nil)
    }

    @Test func datesTheServerWrites() throws {
        for text in ["2026-12-26T10:00:00Z", "2026-12-26T10:00:00.123456Z", "2026-12-26T10:00:00+00:00", "2026-12-26T12:00:00.5+02:00"] {
            let date = try #require(ArcJSON.parseDate(text), "\(text)")
            #expect(abs(date.timeIntervalSince1970 - 1_798_279_200) < 1, "\(text)")
        }
        #expect(ArcJSON.parseDate("yesterday") == nil)
    }

    @Test func tokenIsRedacted() {
        let secret = "tok-SECRET-1234567890"
        let token = BearerToken(secret)
        #expect(token.secret == secret)
        #expect(!String(describing: token).contains(secret))
        #expect(!String(reflecting: token).contains(secret))
        #expect(!"\(token)".contains(secret))
        var dumped = ""
        dump(token, to: &dumped)
        #expect(!dumped.contains(secret))
        var dumpedArray = ""
        dump([token], to: &dumpedArray)
        #expect(!dumpedArray.contains(secret))
    }
}

@Suite("APIClient redirects")
struct APIClientRedirectTests {
    /// Every request the session sent, on the Arc server and on `elsewhere`.
    private func redirected(_ status: Int, crossHost: Bool) async throws -> (APIError?, StubServer, StubServer, FakeCredentials) {
        let elsewhere = StubServer { _, _ in .json(401, #"{"detail": "not authenticated"}"#) }
        let server = StubServer { request, _ in
            if request.url?.path() == "/api/next" { return .json(401, #"{"detail": "not authenticated"}"#) }
            let target = crossHost
                ? URL(string: "https://\(elsewhere.host)/steal")!
                : URL(string: "https://\(request.url!.host()!)/api/next")!
            return .redirect(status, to: target)
        }
        let credentials = FakeCredentials(token: token)
        // The production session configuration, routed to the stubs.
        let configuration = server.configuration()
        let api = APIClient(address: server.address, credentials: credentials, configuration: configuration)
        do throws(APIError) {
            _ = try await api.send(Endpoint<Echo>(.get, "/api/home"))
            return (nil, server, elsewhere, credentials)
        } catch {
            return (error, server, elsewhere, credentials)
        }
    }

    @Test(arguments: [(302, true), (307, false), (301, true), (308, false), (303, false)])
    func redirectsAreRefused(status: Int, crossHost: Bool) async throws {
        let (error, server, elsewhere, credentials) = try await redirected(status, crossHost: crossHost)
        #expect(error == .redirected(status: status))
        // The second request is never made, on either host.
        #expect(server.requests.count == 1)
        #expect(elsewhere.requests.isEmpty)
        // A redirect is not a sign-out.
        #expect(await credentials.rejections.isEmpty)
        #expect(await credentials.token == token)
    }

    @Test func theEventStreamRefusesRedirectsToo() async throws {
        let elsewhere = StubServer { _, _ in .json(401, "{}") }
        let server = StubServer { _, _ in .redirect(302, to: URL(string: "https://\(elsewhere.host)/events")!) }
        let credentials = FakeCredentials(token: token)
        let api = APIClient(address: server.address, credentials: credentials, configuration: server.configuration())
        await #expect(throws: APIError.redirected(status: 302)) {
            for try await _ in api.events() {}
        }
        #expect(server.requests.count == 1)
        #expect(elsewhere.requests.isEmpty)
        #expect(await credentials.token == token)
    }
}

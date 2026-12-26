import ArcAPI
import Foundation
import Synchronization

/// A fake Arc server for `URLProtocol`-level tests: requests to its unique
/// host are answered by `handler` and recorded with their bodies. Each test
/// makes its own, so Swift Testing's parallel tests never share one.
public final class StubServer: Sendable {
    public struct Reply: Sendable {
        public var status: Int
        public var headers: [String: String]
        public var body: Data
        /// When set, the protocol reports a redirect to this URL (the session
        /// delegate decides whether it is followed) instead of a final answer.
        public var redirect: URL?
        /// When set, after `body` this chunk is sent again every few
        /// milliseconds until the request is stopped (a stream that never
        /// ends; capped at 300 s so a failing test cannot spin forever; well past the
        /// 60 s hang bound tests wait with, so a broken reader times out).
        public var endless: Data?

        public init(status: Int = 200, headers: [String: String] = [:], body: Data = Data(), redirect: URL? = nil, endless: Data? = nil) {
            self.status = status
            self.headers = headers
            self.body = body
            self.redirect = redirect
            self.endless = endless
        }

        /// A 3xx pointing at `location`.
        public static func redirect(_ status: Int, to location: URL) -> Reply {
            Reply(status: status, headers: ["Location": location.absoluteString], redirect: location)
        }

        public static func json(_ status: Int = 200, _ text: String, headers: [String: String] = [:]) -> Reply {
            Reply(status: status, headers: headers.merging(["Content-Type": "application/json"]) { $1 }, body: Data(text.utf8))
        }

        public static func json(_ text: String, headers: [String: String] = [:]) -> Reply {
            json(200, text, headers: headers)
        }

        public static let noContent = Reply(status: 204)
    }

    /// What the server saw: the request as it reached the wire and its body.
    public struct Recorded: Sendable {
        public let request: URLRequest
        public let body: Data?

        public func header(_ name: String) -> String? { request.value(forHTTPHeaderField: name) }
    }

    public typealias Handler = @Sendable (URLRequest, Data?) throws -> Reply

    public let host: String
    public let scheme: String
    private let handler: Handler
    private let recorded = Mutex<[Recorded]>([])
    private let stopped = Mutex(0)

    /// - Parameter scheme: `https` unless a test needs plain http.
    public init(scheme: String = "https", host: String? = nil, handler: @escaping Handler) {
        self.scheme = scheme
        self.host = host ?? "t\(UUID().uuidString.prefix(8).lowercased()).arc.test"
        self.handler = handler
        StubURLProtocol.register(self)
    }

    public var address: ServerAddress { ServerAddress(string: "\(scheme)://\(host)")! }

    public var requests: [Recorded] { recorded.withLock { $0 } }

    /// How many of this server's requests the session has stopped
    /// (`URLProtocol.stopLoading`): finished, cancelled or redirected away.
    public var stops: Int { stopped.withLock { $0 } }

    func didStop() { stopped.withLock { $0 += 1 } }

    /// `APIClient.sessionConfiguration()` routed to the stub.
    public func configuration() -> URLSessionConfiguration {
        let configuration = APIClient.sessionConfiguration()
        configuration.protocolClasses = [StubURLProtocol.self]
        return configuration
    }

    func handle(_ request: URLRequest, body: Data?) throws -> Reply {
        recorded.withLock { $0.append(Recorded(request: request, body: body)) }
        return try handler(request, body)
    }
}

/// Routes each request to the `StubServer` registered for its host.
public final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    private static let servers = Mutex<[String: StubServer]>([:])

    static func register(_ server: StubServer) {
        servers.withLock { $0[server.host] = server }
    }

    override public class func canInit(with request: URLRequest) -> Bool { true }
    override public class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private let isStopped = Mutex(false)
    private let server = Mutex<StubServer?>(nil)

    override public func startLoading() {
        let host = request.url?.host() ?? ""
        guard let server = Self.servers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        self.server.withLock { $0 = server }
        // Answered off the loading thread, so a handler held at a `Gate`
        // does not stall the session's other requests.
        let request = request
        DispatchQueue.global().async { [self] in answer(request, from: server) }
    }

    private func answer(_ request: URLRequest, from server: StubServer) {
        do {
            let reply = try server.handle(request, body: Self.body(of: request))
            let response = HTTPURLResponse(
                url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
            if let location = reply.redirect {
                // What URLSession builds for a redirect: the same request,
                // headers included, at the new URL.
                var next = request
                next.url = location
                client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
                // Refused redirects end with the 3xx itself.
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocolDidFinishLoading(self)
                return
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if !reply.body.isEmpty { client?.urlProtocol(self, didLoad: reply.body) }
            if let chunk = reply.endless {
                sendForever(chunk)
                return
            }
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    private func sendForever(_ chunk: Data) {
        let deadline = Date().addingTimeInterval(300)
        Thread.detachNewThread { [self] in
            while !isStopped.withLock({ $0 }), Date() < deadline {
                client?.urlProtocol(self, didLoad: chunk)
                Thread.sleep(forTimeInterval: 0.002)
            }
            if !isStopped.withLock({ $0 }) { client?.urlProtocolDidFinishLoading(self) }
        }
    }

    override public func stopLoading() {
        isStopped.withLock { $0 = true }
        server.withLock { $0 }?.didStop()
    }

    /// URLSession hands a protocol the body as a stream, not `httpBody`.
    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

/// A `CredentialProvider` that records what the client tells it.
public actor FakeCredentials: CredentialProvider {
    public private(set) var token: BearerToken?
    public private(set) var rejections: [BearerToken] = []

    public init(token: BearerToken?) { self.token = token }

    public func bearerToken() -> BearerToken? { token }

    public func tokenRejected(_ token: BearerToken) {
        rejections.append(token)
        if self.token == token { self.token = nil }
    }
}

/// Holds a stub handler until the test lets it go, so a test can act while a
/// request is in flight. `pass()` runs on the stub's loading thread.
public final class Gate: Sendable {
    private let opened = DispatchSemaphore(value: 0)
    private let arrivals: AsyncStream<Void>
    private let arrival: AsyncStream<Void>.Continuation

    public init() {
        (arrivals, arrival) = AsyncStream.makeStream()
    }

    /// In a handler: announce the request and wait to be let go (at most 120 s, so
    /// a slow runner cannot release a held request before the test does).
    public func pass() {
        arrival.yield()
        _ = opened.wait(timeout: .now() + 120)
    }

    /// Waits until a request is held at the gate.
    public func arrived(within seconds: Double = 60) async throws {
        try await withTimeout(seconds) { [arrivals] in
            for await _ in arrivals { return }
        }
    }

    /// Lets one held request go.
    public func open() { opened.signal() }
}

public struct TimedOut: Error {}

/// Runs `body`, failing with `TimedOut` (and cancelling it) after `seconds`.
/// A hang guard, not a speed check: use 60, since a busy CI runner has taken
/// 16 s over work that takes 20 ms here (a 5 s bound failed there).
@discardableResult
public func withTimeout<T: Sendable>(_ seconds: Double, _ body: @escaping @Sendable () async throws -> T) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await body() }
        group.addTask {
            try await Task.sleep(for: .seconds(seconds))
            throw TimedOut()
        }
        defer { group.cancelAll() }
        return try await group.next()!
    }
}

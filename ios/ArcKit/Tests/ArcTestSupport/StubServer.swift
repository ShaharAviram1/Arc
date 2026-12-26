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

        public init(status: Int = 200, headers: [String: String] = [:], body: Data = Data()) {
            self.status = status
            self.headers = headers
            self.body = body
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

    /// - Parameter scheme: `https` unless a test needs plain http.
    public init(scheme: String = "https", host: String? = nil, handler: @escaping Handler) {
        self.scheme = scheme
        self.host = host ?? "t\(UUID().uuidString.prefix(8).lowercased()).arc.test"
        self.handler = handler
        StubURLProtocol.register(self)
    }

    public var address: ServerAddress { ServerAddress(string: "\(scheme)://\(host)")! }

    public var requests: [Recorded] { recorded.withLock { $0 } }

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

    override public func startLoading() {
        let host = request.url?.host() ?? ""
        guard let server = Self.servers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        do {
            let reply = try server.handle(request, body: Self.body(of: request))
            let response = HTTPURLResponse(
                url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if !reply.body.isEmpty { client?.urlProtocol(self, didLoad: reply.body) }
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override public func stopLoading() {}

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

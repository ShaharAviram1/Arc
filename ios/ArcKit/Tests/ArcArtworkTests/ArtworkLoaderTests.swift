import ArcAPI
import ArcTestSupport
import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import ArcArtwork

private let secret = "artwork-test-token"

/// A small PNG, made with ImageIO (no binary fixture in the repo).
private func png(width: Int = 40, height: Int = 20) -> Data {
    let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.setFillColor(CGColor(red: 0.2, green: 0.8, blue: 0.7, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, context.makeImage()!, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
}

private func imageReply() -> StubServer.Reply {
    StubServer.Reply(status: 200, headers: ["Content-Type": "image/png"], body: png())
}

/// The loader's own configuration, routed to the stub (and with no disk
/// cache, so each test sees its own requests).
private func configuration() -> URLSessionConfiguration {
    let configuration = ArtworkLoader.sessionConfiguration()
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.protocolClasses = [StubURLProtocol.self]
    return configuration
}

@Suite("ArtworkLoader")
struct ArtworkLoaderTests {
    @Test func sendsTheBearerOnlyToTheServersOwnOrigin() async throws {
        let arc = StubServer { _, _ in imageReply() }
        let cdn = StubServer { _, _ in imageReply() }
        let loader = ArtworkLoader(address: arc.address, credentials: FakeCredentials(token: BearerToken(secret)), configuration: configuration())

        let own = try await loader.artwork(for: "https://\(arc.host)/api/art/1.png", maxPixelSize: 400)
        _ = try await loader.artwork(for: "/api/art/2.png", maxPixelSize: 400)
        _ = try await loader.artwork(for: "https://\(cdn.host)/cover.png", maxPixelSize: 400)

        #expect(own.width == 40 && own.height == 20)
        #expect(own.aspect == 2)
        #expect(arc.requests.count == 2)
        for request in arc.requests {
            #expect(request.header("Authorization") == "Bearer \(secret)")
            #expect(request.request.httpMethod == "GET")
            #expect(request.header("Cookie") == nil)
        }
        #expect(arc.requests.last?.request.url?.path() == "/api/art/2.png")
        let external = try #require(cdn.requests.first)
        #expect(external.header("Authorization") == nil)
        #expect(external.header("Cookie") == nil)
    }

    @Test func dropsTheBearerWhenASameOriginRequestIsRedirectedElsewhere() async throws {
        let elsewhere = StubServer { _, _ in imageReply() }
        let arc = StubServer { _, _ in .redirect(302, to: URL(string: "https://\(elsewhere.host)/moved.png")!) }
        let loader = ArtworkLoader(address: arc.address, credentials: FakeCredentials(token: BearerToken(secret)), configuration: configuration())

        _ = try await loader.artwork(for: "https://\(arc.host)/api/art/3.png", maxPixelSize: 400)

        #expect(arc.requests.first?.header("Authorization") == "Bearer \(secret)")
        let moved = try #require(elsewhere.requests.first)
        #expect(moved.header("Authorization") == nil)
    }

    @Test func keepsDecodedPicturesInMemory() async throws {
        let cdn = StubServer { _, _ in imageReply() }
        let loader = ArtworkLoader(address: ServerAddress(string: "https://arc.example")!, credentials: nil, configuration: configuration(), memoryLimit: 2)
        let url = "https://\(cdn.host)/a.png"
        _ = try await loader.artwork(for: url, maxPixelSize: 400)
        _ = try await loader.artwork(for: url, maxPixelSize: 400)
        #expect(cdn.requests.count == 1)

        // Oldest out first once past the limit.
        _ = try await loader.artwork(for: "https://\(cdn.host)/b.png", maxPixelSize: 400)
        _ = try await loader.artwork(for: "https://\(cdn.host)/c.png", maxPixelSize: 400)
        #expect(loader.memoryCount == 2)
        _ = try await loader.artwork(for: url, maxPixelSize: 400)
        #expect(cdn.requests.count == 4)
    }

    @Test func downsamplesToTheSizeAskedFor() async throws {
        let cdn = StubServer { _, _ in imageReply() }
        let loader = ArtworkLoader(address: ServerAddress(string: "https://arc.example")!, credentials: nil, configuration: configuration())
        let small = try await loader.artwork(for: "https://\(cdn.host)/a.png", maxPixelSize: 10)
        #expect(max(small.width, small.height) == 10)
    }

    @Test func refusesWhatIsNotAPicture() async throws {
        let cdn = StubServer { request, _ in
            request.url?.path() == "/missing.png" ? .json(404, "{}") : .json("{}")
        }
        let loader = ArtworkLoader(address: ServerAddress(string: "https://arc.example")!, credentials: nil, configuration: configuration())

        var errors: [ArtworkError] = []
        for url in ["https://\(cdn.host)/missing.png", "https://\(cdn.host)/text.png", "ftp://\(cdn.host)/a.png", ""] {
            do {
                _ = try await loader.artwork(for: url, maxPixelSize: 100)
            } catch {
                errors.append((error as? ArtworkError) ?? .invalidURL)
            }
        }
        #expect(errors == [.http(404), .undecodable, .invalidURL, .invalidURL])
    }

    @Test func resolvesPathsUnderTheServerAndRefusesOtherSchemes() {
        let loader = ArtworkLoader(address: ServerAddress(string: "https://arc.example:8443")!, credentials: nil, configuration: configuration())
        #expect(loader.resolve("/api/art/1.jpg")?.absoluteString == "https://arc.example:8443/api/art/1.jpg")
        #expect(loader.resolve("//evil.example/a.jpg") == nil)
        #expect(loader.resolve("javascript:alert(1)") == nil)
        #expect(loader.isSameOrigin(URL(string: "https://ARC.example:8443/x")!))
        #expect(!loader.isSameOrigin(URL(string: "https://arc.example/x")!))
        #expect(!loader.isSameOrigin(URL(string: "http://arc.example:8443/x")!))
    }
}

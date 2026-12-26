#if DEBUG
import Testing
@testable import ArcShared

// The development sign-in may act only against a server on this machine,
// only when asked for, and only with both credentials in the environment.
@Suite("Dev sign-in gate")
struct DevSignInTests {
    static let environment = ["ARC_DEV_EMAIL": "dev@example.com", "ARC_DEV_PASSWORD": "not-a-secret"]
    static let arguments = ["Arc", "-arcDevSignIn"]

    @Test(arguments: [
        "http://localhost:8000", "http://localhost", "https://localhost:8443/",
        "http://127.0.0.1:8000", "http://[::1]:8000", "http://localhost:8000/api",
    ])
    func loopbackServersAreAllowed(baseURL: String) throws {
        let dev = try #require(DevSignIn(arguments: Self.arguments, environment: Self.environment, baseURL: baseURL))
        #expect(dev.email == "dev@example.com")
        #expect(dev.password == "not-a-secret")
        #expect(dev.openShowID == nil)
    }

    @Test(arguments: [
        "https://arc.atomworks.dev", "https://localhost.evil.com", "http://localhost.evil.com:8000",
        "evil.com/localhost", "https://evil.com/localhost", "http://192.168.1.20:8000", "http://10.0.0.5:8000",
        "http://localhost@evil.com", "http://user@localhost:8000", "ftp://localhost", "localhost:8000",
        "http://127.0.0.2:8000", "http://0.0.0.0:8000", "", "(not set)",
    ])
    func otherServersAreRefused(baseURL: String) {
        #expect(DevSignIn(arguments: Self.arguments, environment: Self.environment, baseURL: baseURL) == nil)
    }

    @Test func theArgumentIsRequired() {
        #expect(DevSignIn(arguments: ["Arc"], environment: Self.environment, baseURL: "http://localhost:8000") == nil)
        #expect(DevSignIn(
            arguments: ["Arc", "-arcDevOpenShow", "5"], environment: Self.environment, baseURL: "http://localhost:8000"
        ) == nil)
    }

    @Test func bothVariablesAreRequiredAndNonEmpty() {
        let base = "http://localhost:8000"
        let cases: [[String: String]] = [
            [:],
            ["ARC_DEV_EMAIL": "dev@example.com"],
            ["ARC_DEV_PASSWORD": "not-a-secret"],
            ["ARC_DEV_EMAIL": "", "ARC_DEV_PASSWORD": "not-a-secret"],
            ["ARC_DEV_EMAIL": "dev@example.com", "ARC_DEV_PASSWORD": ""],
        ]
        for environment in cases {
            #expect(DevSignIn(arguments: Self.arguments, environment: environment, baseURL: base) == nil)
        }
    }

    @Test func openShowNeedsAPositiveID() {
        func id(_ extra: [String]) -> Int? {
            DevSignIn(arguments: Self.arguments + extra, environment: Self.environment, baseURL: "http://localhost:8000")?
                .openShowID
        }
        #expect(id(["-arcDevOpenShow", "42"]) == 42)
        #expect(id(["-arcDevOpenShow", "0"]) == nil)
        #expect(id(["-arcDevOpenShow", "-3"]) == nil)
        #expect(id(["-arcDevOpenShow", "abc"]) == nil)
        #expect(id(["-arcDevOpenShow"]) == nil)
    }

    @Test func theDescriptionNeverCarriesTheCredentials() throws {
        let dev = try #require(DevSignIn(
            arguments: Self.arguments + ["-arcDevOpenShow", "7"], environment: Self.environment,
            baseURL: "http://localhost:8000"
        ))
        #expect(!dev.description.contains("dev@example.com"))
        #expect(!dev.description.contains("not-a-secret"))
        #expect(!String(describing: dev).contains("not-a-secret"))
    }
}
#endif

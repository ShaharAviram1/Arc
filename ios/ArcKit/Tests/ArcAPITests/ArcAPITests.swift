import Foundation
import Testing
@testable import ArcAPI

@Test func moduleLinks() {
    #expect(ArcAPI.name == "ArcAPI")
}

/// The generated types exist for the two filtered operations and decode the
/// server's JSON (snake_case keys, as FastAPI renders them).
@Test func decodesUserOutFromAuthMe() throws {
    let json = Data("""
    {"id": 7, "email": "a@example.com", "role": "admin", "timezone": "UTC",
     "created_at": "2026-12-26T10:00:00Z", "is_demo": false}
    """.utf8)
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let user = try decoder.decode(Components.Schemas.UserOut.self, from: json)
    #expect(user.id == 7)
    #expect(user.email == "a@example.com")
    #expect(user.role == .admin)

    // The operation's own output type refers to the same schema.
    let ok = Operations.me_api_auth_me_get.Output.Ok(body: .json(user))
    #expect(try ok.body.json.timezone == "UTC")
}

@Test func homeOperationTypeIsGenerated() {
    let _: Operations.home_api_home_get.Output.Ok.Body.Type =
        Operations.home_api_home_get.Output.Ok.Body.self
    let _: Components.Schemas.HomePage.Type = Components.Schemas.HomePage.self
}

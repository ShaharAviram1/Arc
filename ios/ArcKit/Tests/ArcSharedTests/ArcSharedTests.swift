import Testing
@testable import ArcShared

@Test func moduleLinks() {
    #expect(ArcShared.name == "ArcShared")
}

@Test func appGroupIdentifier() {
    #expect(AppGroup.identifier == "group.dev.atomworks.arc")
}

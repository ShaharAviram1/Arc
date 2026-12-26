// swift-tools-version: 6.2
//
// ArcKit: all of the iOS app's logic, as a local Swift package so it is unit
// tested without the app (Swift Testing, one test target per module).
//
// No third-party packages. The one exception (M23 decision 2/3) is Apple's
// swift-openapi-generator, used as a build plugin in types-only mode, and the
// swift-openapi-runtime its generated types import. Both are pinned exactly;
// Package.resolved is committed.

import PackageDescription

let package = Package(
    name: "ArcKit",
    platforms: [
        .iOS(.v26),
        // Lets `swift build` on the Mac type-check the package; the app only
        // ships on iOS.
        .macOS(.v26),
    ],
    products: [
        .library(
            name: "ArcKit",
            targets: ["ArcAPI", "ArcAuth", "ArcArtwork", "ArcHome", "ArcShow", "ArcPlayback", "ArcOffline", "ArcShared"]
        ),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-openapi-generator", exact: "1.14.4"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", exact: "1.13.4"),
    ],
    targets: [
        // Generated API types (from ios/openapi.json through the symlink in
        // Sources/ArcAPI) plus, later, the app's own networking layer.
        .target(
            name: "ArcAPI",
            dependencies: [
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            ],
            plugins: [
                .plugin(name: "OpenAPIGenerator", package: "swift-openapi-generator"),
            ]
        ),
        .target(name: "ArcAuth", dependencies: ["ArcAPI"]),
        // Artwork: its own disk-cached URLSession, separate from the API's.
        .target(name: "ArcArtwork", dependencies: ["ArcAPI"]),
        // Home (M23 T5b): the page's model and the rules ported from the web.
        .target(
            name: "ArcHome",
            dependencies: [
                "ArcAPI", "ArcShared",
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            ]
        ),
        // Show (M23 T5c): the show page's model, its list writes, and the
        // rules ported from the web Show page. Reuses ArcHome's API aliases.
        .target(
            name: "ArcShow",
            dependencies: ["ArcAPI", "ArcHome", "ArcShared"]
        ),
        // Player (M23 T6a): the player's model, its progress reporting and
        // demand, the rules ported from the web player, and the AVPlayer
        // engine behind a protocol so the model is tested with a fake.
        .target(name: "ArcPlayback", dependencies: ["ArcAPI", "ArcAuth"]),
        .target(name: "ArcOffline"),
        .target(name: "ArcShared"),

        // Test helpers shared by the test targets (a stub URLProtocol); not
        // part of the ArcKit product.
        .target(name: "ArcTestSupport", dependencies: ["ArcAPI"], path: "Tests/ArcTestSupport"),

        .testTarget(name: "ArcAPITests", dependencies: ["ArcAPI", "ArcTestSupport"]),
        .testTarget(name: "ArcAuthTests", dependencies: ["ArcAuth", "ArcAPI", "ArcTestSupport"]),
        .testTarget(name: "ArcArtworkTests", dependencies: ["ArcArtwork", "ArcAPI", "ArcTestSupport"]),
        .testTarget(
            name: "ArcHomeTests",
            dependencies: ["ArcHome", "ArcAPI", "ArcAuth", "ArcShared", "ArcTestSupport"]
        ),
        .testTarget(
            name: "ArcShowTests",
            dependencies: ["ArcShow", "ArcHome", "ArcAPI", "ArcAuth", "ArcShared", "ArcTestSupport"]
        ),
        .testTarget(
            name: "ArcPlaybackTests",
            dependencies: ["ArcPlayback", "ArcAPI", "ArcAuth", "ArcTestSupport"]
        ),
        .testTarget(name: "ArcOfflineTests", dependencies: ["ArcOffline"]),
        .testTarget(name: "ArcSharedTests", dependencies: ["ArcShared"]),
    ],
    swiftLanguageModes: [.v6]
)

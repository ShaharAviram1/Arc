/// A little time to finish work after the app leaves the screen (FR-N3
/// items 3 and 6): the last progress report goes out as the app is
/// suspended, so the player asks for the time before it flushes and gives it
/// back once the report chain has drained. The app supplies
/// `UIApplication.beginBackgroundTask` (`AppBackgroundTime`); tests record
/// the calls; the default asks for nothing.
@MainActor
public protocol BackgroundTime {
    /// Asks for time; nil when none was given.
    func begin(name: String) -> BackgroundTimeToken?
    /// Gives the time back. Ending a token twice, or after its expiry, does
    /// nothing.
    func end(_ token: BackgroundTimeToken)
}

/// One grant of background time.
public struct BackgroundTimeToken: Hashable, Sendable {
    public let raw: Int

    public init(_ raw: Int) { self.raw = raw }
}

/// Asks for nothing.
public struct NoBackgroundTime: BackgroundTime {
    public init() {}
    public func begin(name: String) -> BackgroundTimeToken? { nil }
    public func end(_ token: BackgroundTimeToken) {}
}

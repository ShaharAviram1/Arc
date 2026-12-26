import os

/// ArcKit's loggers. Anything that could identify a user or a session is
/// interpolated with `privacy: .private`; a token is never logged at all.
enum Log {
    static let api = Logger(subsystem: "dev.atomworks.arc", category: "api")
    static let events = Logger(subsystem: "dev.atomworks.arc", category: "events")
}

import Foundation
import ArcShared

/// Build-time configuration the app reads at run time.
enum AppConfig {
    /// The server this build talks to, read from Info.plist (`ArcBaseURL`,
    /// set from `ARC_BASE_URL` in Config/Base.xcconfig).
    static var baseURL: String {
        Bundle.main.object(forInfoDictionaryKey: "ArcBaseURL") as? String ?? "(not set)"
    }

    /// The App Group shared with the widget.
    static let appGroup = AppGroup.identifier
}

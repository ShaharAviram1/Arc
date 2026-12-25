import SwiftUI

/// Arc for iPad and iPhone (M23). For now a single "Hello" screen that proves
/// the build configuration reaches the app: the server address comes from
/// `ARC_BASE_URL` in Config/Base.xcconfig through the `ArcBaseURL` Info.plist
/// key.
@main
struct ArcApp: App {
    var body: some Scene {
        WindowGroup {
            HelloView(baseURL: AppConfig.baseURL)
        }
    }
}

struct HelloView: View {
    let baseURL: String

    var body: some View {
        VStack(spacing: 12) {
            Text("Arc")
                .font(.largeTitle.bold())
            Text("Hello")
                .font(.title2)
            Text(baseURL)
                .font(.body.monospaced())
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("baseURL")
        }
        .padding()
    }
}

#Preview {
    HelloView(baseURL: "https://arc.atomworks.dev")
}

import ArcAPI
import ArcAuth
import SwiftUI

/// Arc for iPad and iPhone (M23). The app target is a thin layer of views
/// over ArcKit; `AppEnvironment` builds the objects once.
@main
struct ArcApp: App {
    @State private var environment = AppEnvironment()

    var body: some Scene {
        WindowGroup {
            Group {
                switch environment.setup {
                case .ready(let session, let address, let services):
                    RootView(session: session, address: address, services: services)
                case .misconfigured(let value):
                    MisconfiguredView(value: value)
                }
            }
            .preferredColorScheme(.dark)
            .tint(ArcColor.accent)
        }
    }
}

/// Switches on the session: a quiet launch screen, Sign in, or the shell.
struct RootView: View {
    let session: Session
    let address: ServerAddress
    let services: AppServices
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            ArcColor.ground.ignoresSafeArea()
            switch session.state {
            case .launching:
                ProgressView()
                    .controlSize(.large)
                    .accessibilityLabel("Opening Arc")
            case .signedOut(let notice):
                SignInView(session: session, address: address, notice: notice)
                    .transition(.opacity)
            case .signedIn(let account):
                ShellView(session: session, account: account, address: address, services: services)
                    .environment(\.artwork, services.artwork)
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: session.state)
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await session.refreshProfile() }
            }
        }
    }
}

/// Shown only if the build's server address is unusable: a build mistake,
/// not something the user can fix.
struct MisconfiguredView: View {
    let value: String

    var body: some View {
        ZStack {
            ArcColor.ground.ignoresSafeArea()
            EmptyStateView(
                systemImage: "exclamationmark.triangle",
                title: "This build has no server",
                message: "Its server address (\(value)) is not usable. A corrected build is needed."
            )
        }
    }
}

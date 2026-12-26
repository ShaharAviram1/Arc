import ArcShared
import SwiftUI

extension EnvironmentValues {
    /// The signed-in services, for destinations that build their own model
    /// (set by the shell).
    @Entry var services: AppServices?
    /// The signed-in account's id (set by the shell): keys what this device
    /// remembers per account, such as the CC choice.
    @Entry var accountID: Int?
}

/// The one place an `AppRoute` becomes a screen. Every tab's navigation stack
/// uses it (`.appRoutes()`), so the task that builds the Player (T6a)
/// replaces only the view named here.
struct RouteDestination: View {
    let route: AppRoute
    @Environment(\.services) private var services

    var body: some View {
        switch route {
        case .show(let animeID, let title):
            if let services {
                ShowView(model: services.makeShowModel(animeID: animeID, title: title))
            } else {
                PlaceholderScreen(
                    title: title ?? "Show", systemImage: "rectangle.stack", heading: title ?? "Show",
                    message: "Sign in to see this show.", detail: "Show \(animeID)"
                )
            }
        case .player(let episodeID, let title, let number, let opened):
            PlayerScreen(episodeID: episodeID, title: title, number: number, opened: opened)
        }
    }
}

extension View {
    /// Pushes `AppRoute` values onto the enclosing navigation stack.
    func appRoutes() -> some View {
        navigationDestination(for: AppRoute.self) { RouteDestination(route: $0) }
    }
}

/// What a placeholder destination says until its task builds it.
struct PlaceholderScreen: View {
    let title: String
    let systemImage: String
    let heading: String
    let message: String
    let detail: String

    var body: some View {
        ScrollView {
            VStack(spacing: ArcSpacing.s) {
                EmptyStateView(systemImage: systemImage, title: heading, message: message)
                Text(detail)
                    .font(ArcFont.ui(.footnote).monospaced())
                    .foregroundStyle(ArcColor.muted)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, ArcSpacing.xxl)
        }
        .background(ArcColor.ground.ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

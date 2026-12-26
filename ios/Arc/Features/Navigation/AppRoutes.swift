import ArcShared
import SwiftUI

/// The one place an `AppRoute` becomes a screen. Every tab's navigation stack
/// uses it (`.appRoutes()`), so the tasks that build Show (T5c) and the
/// Player (T6a) replace only the views named here.
struct RouteDestination: View {
    let route: AppRoute

    var body: some View {
        switch route {
        case .show(let animeID, let title):
            ShowPlaceholderView(animeID: animeID, title: title)
        case .player(let episodeID, let title, let number):
            PlayerPlaceholderView(episodeID: episodeID, title: title, number: number)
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

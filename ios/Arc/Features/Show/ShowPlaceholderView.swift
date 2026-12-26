import SwiftUI

/// PLACEHOLDER until T5c builds the Show page (`AppRoute.show`). It shows
/// which show was opened and loads nothing.
struct ShowPlaceholderView: View {
    let animeID: Int
    let title: String?

    var body: some View {
        PlaceholderScreen(
            title: title ?? "Show",
            systemImage: "rectangle.stack",
            heading: title ?? "Show",
            message: "The show's page comes here: its episodes with their state, your list status, Play and Download.",
            detail: "Show \(animeID)"
        )
    }
}

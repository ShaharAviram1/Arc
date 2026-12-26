import SwiftUI

/// PLACEHOLDER until T6a builds the player (`AppRoute.player`). It shows
/// which episode was opened, loads nothing and asks for nothing: in the real
/// player, an episode the server does not hold is fetched only when Play is
/// pressed there (spec FR-A14, FR-N3).
struct PlayerPlaceholderView: View {
    let episodeID: Int
    let title: String?
    let number: Int?

    private var heading: String {
        switch (title, number) {
        case let (title?, number?): "\(title), episode \(number)"
        case let (title?, nil): title
        case let (nil, number?): "Episode \(number)"
        case (nil, nil): "Player"
        }
    }

    var body: some View {
        PlaceholderScreen(
            title: number.map { "Episode \($0)" } ?? "Player",
            systemImage: "play.rectangle",
            heading: heading,
            message: "The player comes here. An episode Arc does not hold yet is fetched only when you press Play in it.",
            detail: "Episode \(episodeID)"
        )
    }
}

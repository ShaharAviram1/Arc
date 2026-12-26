import ArcArtwork
import SwiftUI

extension EnvironmentValues {
    /// Where artwork views get their pictures (`ArtworkLoader` in the app).
    @Entry var artwork: any ArtworkSource = NoArtwork()
}

/// Draws nothing: every view shows its placeholder. The environment's default,
/// and what the DEBUG screenshot launch uses so no picture is fetched.
struct NoArtwork: ArtworkSource {
    func artwork(for url: String, maxPixelSize: Int) async throws -> Artwork {
        throw ArtworkError.invalidURL
    }
}

#if DEBUG
/// The screenshot launch's artwork: placeholders only, never the network.
typealias PlaceholderArtwork = NoArtwork
#endif

/// A picture from `url`, filling the space it is given (cropped, never
/// stretched), over a placeholder coloured from `seed` while it loads, when it
/// fails, or when there is no picture at all. The download is cancelled when
/// the view goes away.
struct ArtworkImage: View {
    let url: String?
    /// Names the placeholder's colours (the show's title), so one show keeps
    /// one colour across the app.
    var seed: String
    var maxPixelSize = 800

    @Environment(\.artwork) private var source
    @State private var loaded: (url: String, art: Artwork)?

    var body: some View {
        ArtPlaceholder(seed: seed)
            .overlay {
                if let loaded, loaded.url == url {
                    Image(decorative: loaded.art.image, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .transition(.opacity)
                }
            }
            .clipped()
            .task(id: url) {
                guard let url, loaded?.url != url else { return }
                guard let art = try? await source.artwork(for: url, maxPixelSize: maxPixelSize) else { return }
                withAnimation(.easeOut(duration: 0.2)) { loaded = (url, art) }
            }
            .accessibilityHidden(true)
    }
}

/// The placeholder art: a quiet two-stop gradient in the M22 ground's
/// family, picked from `seed` so it is stable from launch to launch.
struct ArtPlaceholder: View {
    let seed: String

    private static let palettes: [(Color, Color)] = [
        (Color(hex: 0x0F4A47), Color(hex: 0x0C2A2B)),
        (Color(hex: 0x1D3B5C), Color(hex: 0x111C2B)),
        (Color(hex: 0x3B2A55), Color(hex: 0x1A1426)),
        (Color(hex: 0x4A3A1C), Color(hex: 0x231B0F)),
        (Color(hex: 0x173F2A), Color(hex: 0x0E2117)),
        (Color(hex: 0x4A1F2C), Color(hex: 0x221016)),
    ]

    /// FNV-1a over the UTF-8 bytes: Swift's `hashValue` changes per launch.
    static func index(_ seed: String) -> Int {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in seed.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x100_0000_01b3
        }
        return Int(hash % UInt64(palettes.count))
    }

    var body: some View {
        let (top, bottom) = Self.palettes[Self.index(seed)]
        LinearGradient(colors: [top, bottom], startPoint: .topTrailing, endPoint: .bottomLeading)
            .overlay {
                Image(systemName: "sparkles")
                    .font(.system(size: 22, weight: .light))
                    .foregroundStyle(Color.white.opacity(0.10))
            }
    }
}

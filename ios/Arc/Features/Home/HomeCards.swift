import ArcHome
import ArcShared
import SwiftUI

// Home's rails and cards (the web's Rail, LandscapeCard, PosterCard and
// client/src/pages/home/EpisodeCards.tsx). Each card is one navigation link
// with one spoken name; the art and the bar are decoration.

/// A chip in Home's tones (the web's `Chip`).
struct HomeChip: View {
    let chip: Chip

    init(_ chip: Chip) { self.chip = chip }

    var body: some View {
        ArcChip(text: chip.text, tint: Self.tint(chip.tone))
    }

    static func tint(_ tone: ChipTone) -> Color? {
        switch tone {
        case .ready: ArcColor.ok
        case .onDevice, .accent, .demand: ArcColor.accent
        case .arriving, .airing, .amber, .rewatch: ArcColor.amber
        case .neutral, .soon, .watched, .dark: nil
        }
    }
}

/// A small glass pill that is a button or link (the web's `chip` button).
struct ChipButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ArcFont.ui(.subheadline, weight: .semibold))
            .foregroundStyle(ArcColor.text)
            .padding(.horizontal, ArcSpacing.m)
            .frame(minHeight: ArcMetrics.minTouch)
            .background(Capsule().fill(configuration.isPressed ? Color.white.opacity(0.13) : ArcColor.glassRaised))
            .overlay(Capsule().strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline))
            .contentShape(Capsule())
    }
}

/// A section heading: the display face, an optional lede and action.
struct SectionHeader<Action: View>: View {
    let title: String
    var lede: String?
    @ViewBuilder var action: () -> Action

    var body: some View {
        HStack(alignment: .bottom, spacing: ArcSpacing.m) {
            VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
                Text(title)
                    .font(ArcFont.display(.title2))
                    .foregroundStyle(ArcColor.text)
                    .accessibilityAddTraits(.isHeader)
                if let lede {
                    Text(lede)
                        .font(ArcFont.ui(.subheadline))
                        .foregroundStyle(ArcColor.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
            action()
        }
    }
}

/// A titled row of cards that scrolls sideways.
struct Rail<Content: View, Action: View>: View {
    let title: String
    var lede: String?
    let gutter: CGFloat
    @ViewBuilder var content: () -> Content
    @ViewBuilder var action: () -> Action

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            SectionHeader(title: title, lede: lede, action: action)
                .padding(.horizontal, gutter)
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: ArcSpacing.m) {
                    content()
                }
                .padding(.horizontal, gutter)
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
        }
    }
}

extension Rail where Action == EmptyView {
    init(title: String, lede: String? = nil, gutter: CGFloat, @ViewBuilder content: @escaping () -> Content) {
        self.init(title: title, lede: lede, gutter: gutter, content: content, action: { EmptyView() })
    }
}

/// A thin progress bar; nil draws an indeterminate shimmer.
struct ProgressStrip: View {
    let value: Double?
    var tint: Color = ArcColor.text
    var height: CGFloat = 4
    @State private var phase = false

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.16))
                if let value {
                    Capsule().fill(tint).frame(width: geometry.size.width * min(max(value, 0), 1))
                } else {
                    Capsule()
                        .fill(LinearGradient(colors: [tint.opacity(0), tint.opacity(0.7), tint.opacity(0)], startPoint: .leading, endPoint: .trailing))
                        .frame(width: geometry.size.width * 0.35)
                        .offset(x: phase ? geometry.size.width * 0.65 : 0)
                        .animation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true), value: phase)
                        .onAppear { phase = true }
                }
            }
        }
        .frame(height: height)
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }
}

/// The art a Continue card fills its 16:9 frame with.
struct EpisodeCardArt: View {
    let item: EpisodeItem

    var body: some View {
        switch ArtRules.episodeCardArt(item) {
        case .picture(let url):
            ArtworkImage(url: url, seed: item.anime.title.preferred)
        case .poster(let poster):
            PosterOnGround(poster: poster, seed: item.anime.title.preferred)
        }
    }
}

/// A poster framed on its own coloured ground (the web's poster wash, without
/// the blur): what a wide frame shows when the show has no wide art.
struct PosterOnGround: View {
    let poster: String?
    let seed: String
    var posterHeight: CGFloat = 0.78

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                ArtPlaceholder(seed: seed)
                    .overlay(ArcColor.ground.opacity(0.35))
                ArtworkImage(url: poster, seed: seed, maxPixelSize: 600)
                    .frame(width: geometry.size.height * posterHeight * 2 / 3, height: geometry.size.height * posterHeight)
                    .clipShape(RoundedRectangle(cornerRadius: ArcRadius.thumb))
                    .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
        }
        .accessibilityHidden(true)
    }
}

/// Continue watching: the 16:9 art with the progress flush under it, then the
/// title and one line. Opens the player.
struct ContinueCard: View {
    let item: EpisodeItem
    let isWide: Bool

    private var width: CGFloat { isWide ? 316 : 260 }

    var body: some View {
        NavigationLink(value: item.player.route(.playPress)) {
            VStack(alignment: .leading, spacing: 0) {
                ZStack(alignment: .bottom) {
                    EpisodeCardArt(item: item)
                        .frame(width: width, height: width * 9 / 16)
                    if let fraction = EpisodeRules.fractionWatched(item) {
                        ProgressStrip(value: fraction, height: 3)
                    }
                }
                .overlay(alignment: .center) {
                    Image(systemName: "play.fill")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(ArcColor.text)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(.black.opacity(0.45)))
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
                    Text(item.anime.title.preferred)
                        .font(ArcFont.ui(.headline))
                        .foregroundStyle(ArcColor.text)
                        .lineLimit(1)
                    HStack(spacing: ArcSpacing.xs) {
                        if item.inRewatch { HomeChip(Chip(.rewatch, "Rewatch")) }
                        Text(EpisodeRules.tileLine(item))
                            .font(ArcFont.ui(.subheadline))
                            .foregroundStyle(ArcColor.muted)
                            .lineLimit(2)
                    }
                }
                .padding(ArcSpacing.s)
                .frame(width: width, alignment: .leading)
            }
            .background(ArcColor.surface)
            .clipShape(RoundedRectangle(cornerRadius: ArcRadius.tile))
            .overlay(RoundedRectangle(cornerRadius: ArcRadius.tile).strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline))
            .contentShape(RoundedRectangle(cornerRadius: ArcRadius.tile))
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(HomeSpeech.card(item))
        .accessibilityAddTraits(.isButton)
    }
}

/// Ready to watch: the show's 2:3 poster with a badge at its top left, the
/// title and the episode under it. Opens the player.
struct ReadyCard: View {
    let item: EpisodeItem
    let fresh: Bool
    let isWide: Bool

    var body: some View {
        NavigationLink(value: item.player.route(.playPress)) {
            PosterTile(
                anime: item.anime,
                badge: HeroRules.readyBadge(item, fresh: fresh),
                sub: EpisodeRules.tileLine(item),
                width: isWide ? 168 : 136
            )
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(HomeSpeech.card(item, badge: HeroRules.readyBadge(item, fresh: fresh)))
        .accessibilityAddTraits(.isButton)
    }
}

/// A show's poster card (Catch up, Picked for you). Opens the show page.
struct PosterCard: View {
    let anime: AnimeSummary
    let sub: String
    let isWide: Bool

    var body: some View {
        NavigationLink(value: AppRoute.show(animeID: anime.id, title: anime.title.preferred)) {
            PosterTile(anime: anime, badge: nil, sub: sub, width: isWide ? 168 : 136)
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([anime.title.preferred, sub].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
    }
}

/// The poster, a badge, the title and one line.
struct PosterTile: View {
    let anime: AnimeSummary
    let badge: Chip?
    let sub: String
    let width: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            ArtworkImage(url: ArtRules.keyVisual(anime), seed: anime.title.preferred, maxPixelSize: 500)
                .frame(width: width, height: width * 3 / 2)
                .clipShape(RoundedRectangle(cornerRadius: ArcRadius.art))
                .overlay(RoundedRectangle(cornerRadius: ArcRadius.art).strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline))
                .overlay(alignment: .topLeading) {
                    if let badge {
                        Text(badge.text)
                            .font(ArcFont.ui(.caption, weight: .bold))
                            .foregroundStyle(badge.tone == .dark ? ArcColor.text : ArcColor.onAccent)
                            .padding(.horizontal, ArcSpacing.xs)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(badgeFill(badge.tone)))
                            .padding(ArcSpacing.xs)
                    }
                }
            Text(anime.title.preferred)
                .font(ArcFont.ui(.subheadline, weight: .semibold))
                .foregroundStyle(ArcColor.text)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            if !sub.isEmpty {
                Text(sub)
                    .font(ArcFont.ui(.footnote))
                    .foregroundStyle(ArcColor.muted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
        }
        .frame(width: width, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func badgeFill(_ tone: ChipTone) -> Color {
        switch tone {
        case .accent: ArcColor.accent
        case .amber: ArcColor.amber
        default: ArcColor.ground.opacity(0.78)
        }
    }
}

/// A slight dim on press, for links drawn as cards.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.8 : 1)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// What VoiceOver says for Home's cards and rows.
enum HomeSpeech {
    /// "Resume Frieren, episode 5, 11 min left, ready" (Continue) or
    /// "Play The Apothecary Diaries, episode 14, new, ready" (Ready).
    static func card(_ item: EpisodeItem, badge: Chip? = nil) -> String {
        var parts = ["\(item.position != nil ? "Resume" : "Play") \(item.anime.title.preferred)"]
        parts.append("episode \(item.episode.number)")
        if let left = EpisodeRules.minutesLeft(item) {
            parts.append("\(left) min left")
        } else if item.position != nil {
            parts.append("in progress")
        }
        if let badge, badge.tone == .accent { parts.append("new") }
        if item.inRewatch { parts.append("rewatch") }
        parts.append(HeroRules.stateChip(item, arriving: false).text.lowercased())
        return parts.joined(separator: ", ")
    }
}

import ArcShow
import ArcShared
import SwiftUI

/// The show's header (the web's `Hero`): the wide art (or the poster washed)
/// behind a dark gradient, the crisp poster beside the title, the facts as
/// chips and lines, then Play, the list status and the score, the notes
/// that explain them, and last the synopsis, folded to four lines.
struct ShowHeaderView: View {
    let sections: ShowSections
    let model: ShowModel
    let isWide: Bool

    private var posterWidth: CGFloat { isWide ? 200 : 112 }

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            if isWide {
                HStack(alignment: .top, spacing: ArcSpacing.xl) {
                    poster
                    facts
                }
            } else {
                HStack(alignment: .bottom, spacing: ArcSpacing.m) {
                    poster
                    titleBlock
                }
                details
            }
        }
        .padding(isWide ? ArcSpacing.xl : ArcSpacing.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background { HeaderBackdrop(sections: sections) }
        .clipShape(RoundedRectangle(cornerRadius: ArcRadius.hero))
        .overlay(
            RoundedRectangle(cornerRadius: ArcRadius.hero)
                .strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline)
        )
    }

    private var poster: some View {
        ArtworkImage(url: sections.poster, seed: sections.title, maxPixelSize: 600)
            .frame(width: posterWidth, height: posterWidth * 3 / 2)
            .clipShape(RoundedRectangle(cornerRadius: ArcRadius.art))
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            titleBlock
            details
        }
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            if !sections.eyebrow.isEmpty {
                Text(sections.eyebrow.uppercased())
                    .font(ArcFont.ui(.caption, weight: .semibold))
                    .tracking(1.4)
                    .foregroundStyle(ArcColor.accent)
            }
            Text(sections.title)
                .font(ArcFont.display(isWide ? .largeTitle : .title))
                .foregroundStyle(ArcColor.text)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if !sections.altTitles.isEmpty {
                Text(sections.altTitles)
                    .font(ArcFont.ui(.callout))
                    .foregroundStyle(ArcColor.soft)
                    .lineLimit(isWide ? nil : SynopsisFold.altTitleLines)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var chips: [ShowChip] {
        (sections.rewatchBadge.map { [ShowChip(.rewatch, $0)] } ?? [])
            + sections.genres.map { ShowChip(.soon, $0) }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.s) {
            if !chips.isEmpty {
                WrappingStack(spacing: ArcSpacing.xs) {
                    ForEach(chips, id: \.self) { ShowChipView(chip: $0) }
                }
            }
            if !sections.meta.isEmpty {
                Text(sections.meta)
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.soft)
            }

            // Play, the list controls and their notes come before the
            // synopsis on every width: a real synopsis runs 15+ lines on an
            // iPhone and would push them below the fold.
            actions
                .padding(.top, ArcSpacing.xxs)

            notes

            if let synopsis = sections.synopsis {
                SynopsisView(text: synopsis)
                    .padding(.top, ArcSpacing.xxs)
            }
        }
    }

    private var actions: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            WrappingStack(spacing: ArcSpacing.s) {
                HeaderPlayButton(play: sections.play, model: model)
                ListStatusPill(sections: sections, model: model)
                if sections.list.showsScore {
                    ScorePill(sections: sections, model: model)
                }
            }
            if let refusal = sections.playRefusal {
                RefusalNote(refusal: refusal)
            }
            if let error = sections.list.error {
                Text(error)
                    .font(ArcFont.ui(.footnote))
                    .foregroundStyle(ArcColor.error)
                    .accessibilityAddTraits(.isStaticText)
                    .accessibilityLabel("Error: \(error)")
            }
        }
    }

    @ViewBuilder
    private var notes: some View {
        let lines: [(String, Color)] = [
            sections.rewatchNote.map { ($0, ArcColor.muted) },
            sections.dormantNote.map { ($0, ArcColor.soft) },
            sections.waitingNote.map { ($0, ArcColor.soft) },
            sections.fallbackNotice.map { ($0, ArcColor.muted) },
            sections.nextAiring.map { ($0, ArcColor.muted) },
        ].compactMap { $0 }
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            ForEach(lines, id: \.0) { line in
                Text(line.0)
                    .font(ArcFont.ui(.footnote))
                    .foregroundStyle(line.1)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if sections.watchedLine != nil || sections.malSync != nil {
                WrappingStack(spacing: ArcSpacing.m) {
                    if let watched = sections.watchedLine {
                        Text(watched).foregroundStyle(ArcColor.muted)
                    }
                    if let sync = sections.malSync {
                        MalSyncText(sync: sync)
                    }
                }
                .font(ArcFont.ui(.footnote))
            }
            if !sections.links.isEmpty {
                HStack(spacing: ArcSpacing.m) {
                    ForEach(sections.links, id: \.label) { link in
                        Link(link.label, destination: link.url)
                            .font(ArcFont.ui(.footnote, weight: .medium))
                            .foregroundStyle(ArcColor.soft)
                            .frame(minHeight: ArcMetrics.minTouch)
                            .accessibilityHint("Opens \(link.label) in Safari")
                    }
                }
            }
        }
    }
}

/// The synopsis, clamped to `SynopsisFold.collapsedLines` with More / Less
/// when the clamp hides something. Open or closed lasts for this visit to the
/// page; the text is never shortened, only clamped.
private struct SynopsisView: View {
    let text: String

    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    @State private var clampedHeight: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var needsToggle: Bool {
        SynopsisFold.needsToggle(fullHeight: fullHeight, clampedHeight: clampedHeight)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            styled
                .lineLimit(expanded ? nil : SynopsisFold.collapsedLines)
                .fixedSize(horizontal: false, vertical: true)
                .background(alignment: .topLeading) { measures }
            if needsToggle || expanded {
                Button {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.25)) { expanded.toggle() }
                } label: {
                    Text(SynopsisFold.toggleTitle(expanded: expanded))
                        .font(ArcFont.ui(.callout, weight: .semibold))
                        .foregroundStyle(ArcColor.text)
                        .frame(minHeight: ArcMetrics.minTouch, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(SynopsisFold.toggleAccessibilityLabel(expanded: expanded))
            }
        }
        .frame(maxWidth: 640, alignment: .leading)
        #if DEBUG
        .onAppear {
            // Screenshot launches can open the synopsis (with -arcPreviewSignedIn).
            if ProcessInfo.processInfo.arguments.contains("-arcPreviewSynopsisOpen") { expanded = true }
        }
        #endif
    }

    private var styled: some View {
        Text(text)
            .font(ArcFont.ui(.callout))
            .foregroundStyle(ArcColor.soft)
            .lineSpacing(3)
    }

    /// The text's full and clamped heights at this width, measured out of
    /// sight: whether the clamp hides anything depends on the width and the
    /// reader's text size.
    private var measures: some View {
        ZStack(alignment: .topLeading) {
            styled
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { fullHeight = $0 }
            styled
                .lineLimit(SynopsisFold.collapsedLines)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { clampedHeight = $0 }
        }
        .hidden()
        .accessibilityHidden(true)
    }
}

/// The header's backdrop: TMDB's wide art, or the poster blurred into a
/// wash, under the gradient that keeps the words readable.
private struct HeaderBackdrop: View {
    let sections: ShowSections

    var body: some View {
        ZStack {
            Color(hex: 0x0C2A2B)
            if let backdrop = sections.backdrop {
                ArtworkImage(url: backdrop, seed: sections.title, maxPixelSize: 1600)
            } else {
                ArtworkImage(url: sections.poster, seed: sections.title, maxPixelSize: 400)
                    .scaleEffect(1.25)
                    .blur(radius: 40)
                    .opacity(0.5)
            }
            LinearGradient(
                colors: [ArcColor.ground.opacity(0.92), ArcColor.ground.opacity(0.7), ArcColor.ground.opacity(0.35)],
                startPoint: .leading, endPoint: .trailing
            )
            LinearGradient(colors: [.clear, ArcColor.ground], startPoint: .center, endPoint: .bottom)
        }
        .accessibilityHidden(true)
    }
}

/// The teal Play (`HeroPlay`), or "Nothing ready yet" disabled.
private struct HeaderPlayButton: View {
    let play: PlayOffer?
    let model: ShowModel

    var body: some View {
        if let play {
            Group {
                if play.blocked {
                    Button { _ = model.pressHeroPlay() } label: { label(play) }
                } else {
                    NavigationLink(value: play.player.route(.playPress)) { label(play) }
                }
            }
            .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
            .accessibilityHint(play.needsFetching ? ShowEpisodeRules.playOnDemandHint : "")
        } else {
            Button("Nothing ready yet") {}
                .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
                .disabled(true)
        }
    }

    private func label(_ play: PlayOffer) -> some View {
        Label(play.label, systemImage: "play.fill")
    }
}

/// "MAL: synced", "MAL: pending", or the failure with a way to the sync log
/// (a web page, opened in Safari).
private struct MalSyncText: View {
    let sync: MalSyncLine
    @Environment(\.services) private var services

    var body: some View {
        switch sync {
        case .failed(let text):
            HStack(spacing: ArcSpacing.xs) {
                Text(text).foregroundStyle(ArcColor.error)
                if let address = services?.address {
                    Link("Sync log", destination: address.baseURL.appending(path: "mal"))
                        .foregroundStyle(ArcColor.text)
                        .underline()
                        .accessibilityHint("Opens the website in Safari")
                }
            }
        default:
            Text(sync.text).foregroundStyle(ArcColor.soft)
        }
    }
}

/// The server's refusal, said in place of opening the player, with the open
/// demands to go and finish when it is the cap.
struct RefusalNote: View {
    let refusal: Refusal

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            Text(refusal.message)
                .foregroundStyle(ArcColor.error)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(refusal.openDemands, id: \.episode_id) { open in
                NavigationLink(value: AppRoute.player(episodeID: open.episode_id, title: open.title, number: open.number, opened: .link)) {
                    Text("\(open.title) · Episode \(open.number)")
                        .underline()
                        .foregroundStyle(ArcColor.text)
                        .frame(minHeight: ArcMetrics.minTouch, alignment: .leading)
                }
            }
        }
        .font(ArcFont.ui(.footnote))
    }
}

/// A chip in the show page's tones (the web's `Chip`): the words always say
/// the state; the tint only repeats it.
struct ShowChipView: View {
    let chip: ShowChip

    var body: some View {
        ArcChip(text: chip.text, tint: Self.tint(chip.tone))
    }

    static func tint(_ tone: ShowTone) -> Color? {
        switch tone {
        case .ready, .demand: ArcColor.accent
        case .arriving, .airing, .rewatch: ArcColor.amber
        case .failed: ArcColor.error
        case .watched, .soon: nil
        }
    }
}

/// Lays its children out left to right, wrapping onto new lines.
struct WrappingStack: Layout {
    var spacing: CGFloat = ArcSpacing.xs

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let width = rows.map(\.width).max() ?? 0
        let height = rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width.map { min($0, width) } ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(
                    at: CGPoint(x: x, y: y + (row.height - size.height) / 2),
                    proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height)
                )
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = []
        var current = Row()
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil))
            let needed = current.indices.isEmpty ? size.width : current.width + spacing + size.width
            if needed > width, !current.indices.isEmpty {
                rows.append(current)
                current = Row()
            }
            current.width = current.indices.isEmpty ? min(size.width, width) : current.width + spacing + size.width
            current.height = max(current.height, size.height)
            current.indices.append(index)
        }
        if !current.indices.isEmpty { rows.append(current) }
        return rows
    }
}

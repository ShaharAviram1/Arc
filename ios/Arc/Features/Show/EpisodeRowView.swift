import ArcHome
import ArcShow
import ArcShared
import SwiftUI

/// One episode (the web's `EpisodeRow`): the number, the picture with its
/// progress line, the title and sub-line, the state chip, and the row's
/// actions — Play (the teal one on the episode the header offers) and the
/// Download placeholder. On an iPhone the actions take a line of their own.
///
/// Play pushes the player's route and sends nothing; a not-ready episode is
/// fetched only when Play is pressed in the player (FR-A14, FR-N3). When the
/// page already knows the server would refuse that fetch, Play says why on
/// the row instead (`refused`).
struct EpisodeRowView: View {
    let row: EpisodeRow
    let isWide: Bool
    /// A Play the server would refuse: records the refusal (no request).
    let refused: () -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    private var artWidth: CGFloat { isWide ? 128 : 88 }

    var body: some View {
        Group {
            if isWide && !typeSize.isAccessibilitySize {
                HStack(alignment: .center, spacing: ArcSpacing.m) {
                    leading
                    actions
                }
            } else {
                VStack(alignment: .trailing, spacing: ArcSpacing.xs) {
                    leading
                    actions
                }
            }
        }
        .padding(.horizontal, isWide ? ArcSpacing.l : ArcSpacing.s + 2)
        .padding(.vertical, ArcSpacing.s)
        .frame(minHeight: 76)
    }

    private var leading: some View {
        HStack(alignment: .top, spacing: ArcSpacing.s) {
            Text(row.numberText)
                .font(ArcFont.display(.headline).monospacedDigit())
                .foregroundStyle(row.aired ? ArcColor.text : ArcColor.muted)
                .frame(minWidth: 26, alignment: .leading)
                .accessibilityHidden(true)
            art
            info
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var art: some View {
        ZStack(alignment: .bottom) {
            switch row.art {
            case .picture(let url):
                ArtworkImage(url: url, seed: row.title, maxPixelSize: 400)
            case .poster(let poster):
                PosterOnGround(poster: poster, seed: row.title, posterHeight: 0.86)
            }
            if let percent = row.state.percent {
                ProgressStrip(value: Double(percent) / 100, tint: ArcColor.amber, height: 3)
            } else if row.watched {
                // Seen: the line is full. The words say it elsewhere.
                Rectangle().fill(ArcColor.accent).frame(height: 3)
            }
        }
        .frame(width: artWidth, height: artWidth * 9 / 16)
        .clipShape(RoundedRectangle(cornerRadius: ArcRadius.still))
        .accessibilityHidden(true)
    }

    private var info: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            Text(row.title)
                .font(ArcFont.ui(.headline))
                .foregroundStyle(row.aired ? ArcColor.text : ArcColor.soft)
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
            Group {
                if row.estimated {
                    Text("\(row.meta) \(Text("est.").italic())")
                } else {
                    Text(row.meta)
                }
            }
            .font(ArcFont.ui(.footnote))
            .foregroundStyle(ArcColor.muted)
            .fixedSize(horizontal: false, vertical: true)

            WrappingStack(spacing: ArcSpacing.xxs + 2) {
                ShowChipView(chip: ShowChip(row.state.tone, row.state.label))
                if let demand = row.demand {
                    ShowChipView(chip: demand)
                }
            }
            .padding(.top, ArcSpacing.xxs)

            if let problem = row.problem {
                Text(problem.reason)
                    .font(ArcFont.ui(.caption))
                    .foregroundStyle(ArcColor.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let refusal = row.refusal {
                RefusalNote(refusal: refusal)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(spokenInfo)
    }

    /// "4. The title, Sat, 24 Oct 2026 · 24 min · 1080p, Ready to play,
    /// watched": the row's words in one reading.
    private var spokenInfo: String {
        var parts = [row.spokenTitle, row.meta]
        if row.estimated { parts.append("estimated") }
        parts.append(row.state.label)
        if let demand = row.demand { parts.append(demand.text) }
        if let problem = row.problem { parts.append("\(problem.label): \(problem.reason)") }
        if row.watched { parts.append("watched") }
        if let refusal = row.refusal { parts.append(refusal.message) }
        return parts.joined(separator: ", ")
    }

    private var actions: some View {
        HStack(spacing: ArcSpacing.xs) {
            if let action = row.action, let player = row.player {
                RowPlayButton(row: row, action: action, player: player, refused: refused)
            }
            if row.aired {
                DownloadPlaceholder(number: row.number)
            }
        }
    }
}

/// The row's Play: teal on the episode the header offers, glass elsewhere.
private struct RowPlayButton: View {
    let row: EpisodeRow
    let action: RowAction
    let player: PlayerTarget
    let refused: () -> Void

    private var name: String {
        action == .play ? "Play episode \(row.number)" : "Fetch and play episode \(row.number)"
    }

    var body: some View {
        Group {
            if row.blocked {
                Button(action: refused) { label }
            } else {
                NavigationLink(value: player.route(.playPress)) { label }
            }
        }
        .modifier(PlayStyle(primary: row.primary))
        .accessibilityLabel(name)
        .accessibilityHint(action == .fetchAndPlay ? ShowEpisodeRules.playOnDemandHint : "")
    }

    private var label: some View {
        Label("Play", systemImage: "play.fill")
    }
}

private struct PlayStyle: ViewModifier {
    let primary: Bool

    func body(content: Content) -> some View {
        if primary {
            content.buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
        } else {
            content.buttonStyle(ChipButtonStyle())
        }
    }
}

/// Download, not built yet: visible, disabled, and saying when it comes. It
/// has no action, so it can send nothing (keep offline arrives with the
/// downloads task).
struct DownloadPlaceholder: View {
    let number: Int

    static let hint = "Downloads arrive in a later build."

    var body: some View {
        Button {} label: {
            Image(systemName: "arrow.down.circle")
                .font(.system(.body, weight: .semibold))
                .frame(minWidth: ArcMetrics.minTouch, minHeight: ArcMetrics.minTouch)
        }
        .buttonStyle(ChipButtonStyle())
        .disabled(true)
        .opacity(0.45)
        .accessibilityLabel("Download episode \(number)")
        .accessibilityHint(Self.hint)
    }
}

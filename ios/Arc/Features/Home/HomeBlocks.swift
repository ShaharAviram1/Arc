import ArcAPI
import ArcHome
import ArcShared
import SwiftUI

// Home's larger blocks: the next-episode hero (the web's NextHero.tsx), the
// season hero, Airing this week beside Arriving now (ArrivingPanel.tsx), and
// the failure banner. None of them writes: every tap is an `AppRoute`, a tab
// switch, or a Safari link to a web-only page (FR-N2).

/// The next episode, large, with up to three more in a strip under it.
struct NextHero: View {
    let items: [EpisodeItem]
    /// Episode keys with a copy on its way (for the state chip).
    let arriving: Set<String>
    let isWide: Bool

    @State private var selected = 0

    private var item: EpisodeItem { items[min(selected, items.count - 1)] }
    private var height: CGFloat { isWide ? 520 : 460 }

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            ZStack(alignment: .bottomLeading) {
                heroArt
                    .frame(maxWidth: .infinity)
                    .frame(height: height)
                LinearGradient(
                    colors: [ArcColor.ground.opacity(0), ArcColor.ground.opacity(0.55), ArcColor.ground.opacity(0.95)],
                    startPoint: .top, endPoint: .bottom
                )
                details.padding(isWide ? ArcSpacing.xl : ArcSpacing.l)
            }
            .clipShape(RoundedRectangle(cornerRadius: ArcRadius.hero))
            .overlay(RoundedRectangle(cornerRadius: ArcRadius.hero).strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline))

            if items.count > 1 { strip }
        }
    }

    @ViewBuilder private var heroArt: some View {
        switch ArtRules.heroPicture(item) {
        case .picture(let url): ArtworkImage(url: url, seed: item.anime.title.preferred, maxPixelSize: 1600)
        case .poster(let poster): PosterOnGround(poster: poster, seed: item.anime.title.preferred, posterHeight: 0.6)
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.s) {
            Text(HeroRules.kicker(item).uppercased())
                .font(ArcFont.ui(.caption, weight: .bold))
                .tracking(1.2)
                .foregroundStyle(ArcColor.accentBright)
            Text(item.anime.title.preferred)
                .font(ArcFont.display(isWide ? .largeTitle : .title))
                .foregroundStyle(ArcColor.text)
                .lineLimit(3)
                .accessibilityAddTraits(.isHeader)
            HStack(spacing: ArcSpacing.xs) {
                Text(episodeLine)
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.soft)
                    .lineLimit(2)
            }
            FlowChips(chips: chips)
            if let fraction = EpisodeRules.fractionWatched(item) {
                ProgressStrip(value: fraction, tint: ArcColor.accent)
                    .frame(maxWidth: 320)
            }
            // Side by side while they fit; stacked at large text sizes.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: ArcSpacing.s) { playButton; showButton }
                VStack(alignment: .leading, spacing: ArcSpacing.s) { playButton; showButton }
            }
            .padding(.top, ArcSpacing.xxs)
        }
        .frame(maxWidth: 620, alignment: .leading)
    }

    private var playButton: some View {
        NavigationLink(value: item.player.route(.playPress)) {
            Label(HeroRules.playLabel(item), systemImage: "play.fill")
                .fixedSize()
        }
        .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
        .accessibilityLabel(HomeSpeech.card(item))
        .accessibilityHint(EpisodeRules.needsDemand(item) ? "Opens the player and asks Arc to fetch the episode." : "Opens the player")
    }

    private var showButton: some View {
        NavigationLink(value: item.showRoute) {
            Label("Show", systemImage: "info.circle")
                .fixedSize()
        }
        .buttonStyle(ArcSecondaryButtonStyle(fullWidth: false))
        .accessibilityLabel("\(item.anime.title.preferred), show page")
    }

    private var episodeLine: String {
        var parts = ["Episode \(item.episode.number)"]
        if let title = item.episode.title, !title.isEmpty { parts[0] += " · \(title)" }
        if let left = EpisodeRules.minutesLeft(item) {
            parts.append("\(left) min left")
        } else if let length = EpisodeRules.lengthText(item) {
            parts.append(length)
        }
        return parts.joined(separator: " · ")
    }

    private var chips: [Chip] {
        var chips = [HeroRules.stateChip(item, arriving: arriving.contains(EpisodeRules.episodeKey(item.anime.id, item.episode.number)))]
        if item.inRewatch { chips.append(Chip(.rewatch, "Rewatch")) }
        if let score = HeroRules.scoreText(item.anime) { chips.append(Chip(.neutral, "★ \(score)")) }
        return chips
    }

    /// The other candidates: tapping one shows it in the hero (no request).
    private var strip: some View {
        ScrollView(.horizontal) {
            HStack(spacing: ArcSpacing.s) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, candidate in
                    Button { withAnimation(.easeOut(duration: 0.2)) { selected = index } } label: {
                        HStack(spacing: ArcSpacing.s) {
                            ArtworkImage(url: ArtRules.thumbArt(candidate), seed: candidate.anime.title.preferred, maxPixelSize: 300)
                                .frame(width: 72, height: 44)
                                .clipShape(RoundedRectangle(cornerRadius: ArcRadius.thumb))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(candidate.anime.title.preferred)
                                    .font(ArcFont.ui(.subheadline, weight: .semibold))
                                    .foregroundStyle(ArcColor.text)
                                    .lineLimit(1)
                                Text("Episode \(candidate.episode.number)")
                                    .font(ArcFont.ui(.footnote))
                                    .foregroundStyle(ArcColor.muted)
                            }
                            .frame(maxWidth: 180, alignment: .leading)
                        }
                        .padding(ArcSpacing.xs)
                        .frame(minHeight: ArcMetrics.minTouch)
                        .background(RoundedRectangle(cornerRadius: ArcRadius.row).fill(index == selected ? ArcColor.raised : ArcColor.surface))
                        .overlay(RoundedRectangle(cornerRadius: ArcRadius.row).strokeBorder(index == selected ? ArcColor.accent.opacity(0.7) : ArcColor.hairline, lineWidth: index == selected ? 1 : ArcMetrics.hairline))
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel("\(candidate.anime.title.preferred), episode \(candidate.episode.number)")
                    .accessibilityAddTraits(index == selected ? .isSelected : [])
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }
}

/// Chips that wrap onto a second line when they do not fit.
struct FlowChips: View {
    let chips: [Chip]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: ArcSpacing.xs) { ForEach(chips, id: \.self) { HomeChip($0) } }
            VStack(alignment: .leading, spacing: ArcSpacing.xs) { ForEach(chips, id: \.self) { HomeChip($0) } }
        }
    }
}

/// Nothing to watch: the season's recommendations as the hero, one at a time.
/// The web's hero also offers "Add to list"; Home here never changes a list,
/// so the card opens the show page instead.
struct SeasonHero: View {
    let shows: [AnimeSummary]
    let isWide: Bool
    @State private var selected = 0

    private var show: AnimeSummary { shows[min(selected, shows.count - 1)] }

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            NavigationLink(value: AppRoute.show(animeID: show.id, title: show.title.preferred)) {
                ZStack(alignment: .bottomLeading) {
                    Group {
                        switch ArtRules.seasonPicture(show) {
                        case .picture(let url): ArtworkImage(url: url, seed: show.title.preferred, maxPixelSize: 1600)
                        case .poster(let poster): PosterOnGround(poster: poster, seed: show.title.preferred, posterHeight: 0.6)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: isWide ? 460 : 400)
                    LinearGradient(colors: [ArcColor.ground.opacity(0), ArcColor.ground.opacity(0.95)], startPoint: .center, endPoint: .bottom)
                    VStack(alignment: .leading, spacing: ArcSpacing.s) {
                        Text("NEW THIS SEASON")
                            .font(ArcFont.ui(.caption, weight: .bold))
                            .tracking(1.2)
                            .foregroundStyle(ArcColor.accentBright)
                        Text(show.title.preferred)
                            .font(ArcFont.display(isWide ? .largeTitle : .title))
                            .foregroundStyle(ArcColor.text)
                            .multilineTextAlignment(.leading)
                            .lineLimit(3)
                        Text(SeasonPicks.recommendationMeta(show))
                            .font(ArcFont.ui(.subheadline))
                            .foregroundStyle(ArcColor.soft)
                    }
                    .padding(isWide ? ArcSpacing.xl : ArcSpacing.l)
                }
                .clipShape(RoundedRectangle(cornerRadius: ArcRadius.hero))
                .overlay(RoundedRectangle(cornerRadius: ArcRadius.hero).strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline))
            }
            .buttonStyle(PressStyle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("New this season: \(show.title.preferred), \(SeasonPicks.recommendationMeta(show))")
            .accessibilityAddTraits(.isButton)

            if shows.count > 1 {
                HStack(spacing: ArcSpacing.xxs) {
                    ForEach(shows.indices, id: \.self) { index in
                        Button { withAnimation { selected = index } } label: {
                            Capsule()
                                .fill(index == selected ? ArcColor.accent : ArcColor.hairlineStrong)
                                .frame(width: index == selected ? 22 : 8, height: 8)
                                .frame(width: 30, height: ArcMetrics.minTouch)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(shows[index].title.preferred)
                        .accessibilityAddTraits(index == selected ? .isSelected : [])
                    }
                }
                .frame(maxWidth: .infinity)
            }
        }
    }
}

/// Airing this week beside Arriving now (side by side when wide).
struct WeekBlock: View {
    let sections: HomeSections
    let isWide: Bool
    let fullSchedule: () -> Void

    var body: some View {
        let layout = isWide ? AnyLayout(HStackLayout(alignment: .top, spacing: ArcSpacing.xl)) : AnyLayout(VStackLayout(alignment: .leading, spacing: ArcSpacing.xxl))
        layout {
            if !sections.week.isEmpty { airing.frame(maxWidth: .infinity, alignment: .topLeading) }
            if !sections.arriving.isEmpty { arrivingPanel.frame(maxWidth: .infinity, alignment: .topLeading) }
        }
    }

    private var airing: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            SectionHeader(title: "Airing this week") {
                Button("Full schedule", action: fullSchedule).buttonStyle(ChipButtonStyle())
            }
            VStack(spacing: 0) {
                ForEach(Array(sections.week.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { Divider().overlay(ArcColor.hairline) }
                    AiringRow(row: row, chip: AiringRules.chip(row, sections.holdings))
                }
            }
            .arcCard()
        }
    }

    private var arrivingPanel: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            SectionHeader(title: "Arriving now", lede: sections.arrivingCounts.isEmpty ? nil : sections.arrivingCounts.joined(separator: " · ")) { EmptyView() }
            VStack(spacing: 0) {
                ForEach(Array(sections.arriving.enumerated()), id: \.element.episode.id) { index, entry in
                    if index > 0 { Divider().overlay(ArcColor.hairline) }
                    ArrivingRow(entry: entry)
                }
            }
            .arcCard()
        }
    }
}

/// One broadcast this week: day, show, episode, and what Arc has of it.
struct AiringRow: View {
    let row: Appointment
    let chip: Chip?

    var body: some View {
        NavigationLink(value: AppRoute.show(animeID: row.anime.id, title: row.anime.title.preferred)) {
            HStack(spacing: ArcSpacing.s) {
                ArtworkImage(url: ArtRules.keyVisual(row.anime), seed: row.anime.title.preferred, maxPixelSize: 200)
                    .frame(width: 36, height: 54)
                    .clipShape(RoundedRectangle(cornerRadius: ArcRadius.thumb))
                VStack(alignment: .leading, spacing: 2) {
                    Text(AiringRules.dayText(row).uppercased())
                        .font(ArcFont.ui(.caption2, weight: .bold))
                        .tracking(0.8)
                        .foregroundStyle(row.tonight ? ArcColor.amber : ArcColor.muted)
                    Text(row.anime.title.preferred)
                        .font(ArcFont.ui(.subheadline, weight: .semibold))
                        .foregroundStyle(ArcColor.text)
                        .lineLimit(1)
                    Text(AiringRules.episodeText(row))
                        .font(ArcFont.ui(.footnote))
                        .foregroundStyle(ArcColor.muted)
                }
                Spacer(minLength: ArcSpacing.xs)
                if let chip { HomeChip(chip) }
            }
            .padding(.horizontal, ArcSpacing.m)
            .padding(.vertical, ArcSpacing.s)
            .frame(minHeight: ArcMetrics.minTouch)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([AiringRules.dayText(row), row.anime.title.preferred, AiringRules.episodeText(row), chip?.text].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
    }
}

/// One episode on its way, with its phase in words and a bar.
struct ArrivingRow: View {
    let entry: ArrivingEntry

    var body: some View {
        NavigationLink(value: AppRoute.show(animeID: entry.anime.id, title: entry.anime.title.preferred)) {
            VStack(alignment: .leading, spacing: ArcSpacing.xs) {
                HStack(alignment: .firstTextBaseline, spacing: ArcSpacing.s) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.anime.title.preferred)
                            .font(ArcFont.ui(.subheadline, weight: .semibold))
                            .foregroundStyle(ArcColor.text)
                            .lineLimit(1)
                        Text(episodeText)
                            .font(ArcFont.ui(.footnote))
                            .foregroundStyle(ArcColor.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: ArcSpacing.xs)
                    Text(ArrivingRules.note(entry))
                        .font(ArcFont.ui(.footnote, weight: .medium).monospacedDigit())
                        .foregroundStyle(ArcColor.soft)
                }
                if ArrivingRules.showsBar(entry) {
                    ProgressStrip(value: ArrivingRules.barValue(entry), tint: ArcColor.accent)
                }
                let chips = ArrivingRules.chips(entry)
                if !chips.isEmpty {
                    HStack(spacing: ArcSpacing.xs) { ForEach(chips, id: \.self) { HomeChip($0) } }
                }
            }
            .padding(.horizontal, ArcSpacing.m)
            .padding(.vertical, ArcSpacing.s)
            .frame(minHeight: ArcMetrics.minTouch)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([entry.anime.title.preferred, episodeText, ArrivingRules.note(entry)] + ArrivingRules.chips(entry).map(\.text)).joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
    }

    private var episodeText: String {
        if let title = entry.episode.title, !title.isEmpty { return "Episode \(entry.episode.number) · \(title)" }
        return "Episode \(entry.episode.number)"
    }
}

/// What stopped on the viewer's shows: three rows, then a fold. Dismissing a
/// row is remembered on this device only; nothing is sent.
struct FailureBanner: View {
    let failures: [FailureEntry]
    let folded: Int
    let address: ServerAddress
    let dismiss: (String) -> Void
    let expand: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.s) {
            Label(FailureRules.regionTitle, systemImage: "exclamationmark.triangle.fill")
                .font(ArcFont.ui(.headline))
                .foregroundStyle(ArcColor.amber)
                .accessibilityAddTraits(.isHeader)
            ForEach(failures, id: \.key) { failure in
                row(failure)
            }
            if folded > 0 {
                Button("Show \(folded) more", action: expand)
                    .buttonStyle(ChipButtonStyle())
            }
        }
        .padding(ArcSpacing.m)
        .background(RoundedRectangle(cornerRadius: ArcRadius.card).fill(ArcColor.amberWash))
        .overlay(RoundedRectangle(cornerRadius: ArcRadius.card).strokeBorder(ArcColor.amber.opacity(0.35), lineWidth: ArcMetrics.hairline))
    }

    private func row(_ failure: FailureEntry) -> some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            HStack(alignment: .top, spacing: ArcSpacing.s) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(FailureRules.label(failure))
                        .font(ArcFont.ui(.subheadline, weight: .semibold))
                        .foregroundStyle(ArcColor.text)
                    Text(FailureRules.subject(failure))
                        .font(ArcFont.ui(.footnote))
                        .foregroundStyle(ArcColor.soft)
                    if !failure.reason.isEmpty {
                        Text(failure.reason)
                            .font(ArcFont.ui(.footnote))
                            .foregroundStyle(ArcColor.muted)
                            .lineLimit(3)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                Button { dismiss(failure.key) } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(ArcColor.soft)
                        .frame(width: ArcMetrics.minTouch, height: ArcMetrics.minTouch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(FailureRules.dismissName(failure))
            }
            switch FailureRules.link(failure) {
            case .show(let route):
                NavigationLink(FailureRules.linkText(failure), value: route)
                    .buttonStyle(ChipButtonStyle())
                    .accessibilityLabel("\(FailureRules.linkText(failure)): \(failure.anime.title.preferred)")
            case .web(let path):
                // The sync log is a web page (FR-N2): Safari.
                Link(destination: address.baseURL.appending(path: String(path.drop { $0 == "/" }))) {
                    Label(FailureRules.linkText(failure), systemImage: "safari")
                }
                .buttonStyle(ChipButtonStyle())
                .accessibilityHint("Opens the website in Safari")
            }
        }
        .padding(.vertical, ArcSpacing.xxs)
    }
}

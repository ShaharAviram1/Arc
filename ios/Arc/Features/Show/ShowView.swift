import ArcAPI
import ArcShow
import ArcShared
import SwiftUI

/// The show page (spec FR-N2; the web's client/src/pages/Show.tsx): the
/// header with the show's facts, Play, the list status and score, then every
/// episode with the state Arc has it in.
///
/// The only writes are the list status and score, and only from a pick in
/// their menus (`ShowModel.pickStatus` / `pickScore`). Play pushes the
/// player's route and sends nothing; Download is a placeholder until the
/// downloads task.
struct ShowView: View {
    @State private var model: ShowModel

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var hasLoaded = false

    init(model: ShowModel) {
        _model = State(initialValue: model)
    }

    private var isWide: Bool { sizeClass == .regular }
    private var gutter: CGFloat { isWide ? ArcSpacing.xl : ArcSpacing.m }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                content
                    .frame(maxWidth: 1240)
                    .frame(maxWidth: .infinity)
                    .padding(.bottom, ArcSpacing.xxl)
            }
            #if DEBUG
            .onChange(of: model.sections != nil) {
                // Screenshot launches can open further down the page.
                if let anchor = PreviewLaunch.showAnchor {
                    Task { proxy.scrollTo(anchor, anchor: .top) }
                }
            }
            #endif
        }
        .background(ArcColor.ground.ignoresSafeArea())
        .scrollContentBackground(.hidden)
        .refreshable { await model.refresh() }
        .navigationTitle(model.sections?.title ?? model.routeTitle ?? "Show")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            guard !hasLoaded else { return }
            hasLoaded = true
            await model.refresh()
        }
        .task(id: model.isEpisodeMoving) { await model.poll() }
        .onChange(of: scenePhase) { old, new in
            if new == .active, old != .active, hasLoaded {
                Task { await model.refresh() }
            }
        }
        #if DEBUG
        .onChange(of: model.sections != nil) {
            // Screenshot launches can open a list menu.
            switch PreviewLaunch.showMenu {
            case "status": model.open(.status)
            case "score": model.open(.score)
            default: break
            }
        }
        #endif
    }

    @ViewBuilder
    private var content: some View {
        if let sections = model.sections {
            page(sections)
        } else {
            switch model.state {
            case .notFound:
                EmptyStateView(
                    systemImage: "questionmark.square.dashed",
                    title: "Show not found",
                    message: "Arc has no anime with that id."
                )
                .frame(maxWidth: .infinity)
                .padding(.top, ArcSpacing.xxl)
            case .failed(let message):
                ErrorBanner(message: message) { Task { await model.refresh() } }
                    .padding(.horizontal, gutter)
                    .padding(.top, ArcSpacing.m)
            case .loading, .loaded:
                ShowSkeleton(isWide: isWide)
                    .padding(.horizontal, gutter)
                    .padding(.top, ArcSpacing.m)
            }
        }
    }

    private func page(_ sections: ShowSections) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if case .failed(let message) = model.state {
                // The last good page stays; this says it may be out of date.
                ErrorBanner(message: message) { Task { await model.refresh() } }
                    .padding(.horizontal, gutter)
                    .padding(.bottom, ArcSpacing.m)
            }

            ShowHeaderView(sections: sections, model: model, isWide: isWide)
                .padding(.horizontal, gutter)

            EpisodeList(sections: sections, model: model, isWide: isWide)
                .padding(.horizontal, gutter)
                .padding(.top, ArcSpacing.xxl)
                .id("episodes")
        }
    }
}

/// The episodes, as rows on one card, under their heading.
private struct EpisodeList: View {
    let sections: ShowSections
    let model: ShowModel
    let isWide: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            SectionHeader(title: "Episodes", lede: DownloadPlaceholder.hint) { EmptyView() }
            if sections.episodes.isEmpty {
                EmptyStateView(
                    systemImage: "rectangle.stack",
                    title: "No episodes yet",
                    message: "No episodes known yet. Arc fills them in as the catalogue answers."
                )
                .frame(maxWidth: .infinity)
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(sections.episodes) { row in
                        EpisodeRowView(row: row, isWide: isWide) {
                            _ = model.pressPlay(episodeID: row.id)
                        }
                        if row.id != sections.episodes.last?.id {
                            Rectangle()
                                .fill(ArcColor.hairline)
                                .frame(height: ArcMetrics.hairline)
                                .accessibilityHidden(true)
                        }
                    }
                }
                .background(RoundedRectangle(cornerRadius: ArcRadius.card).fill(ArcColor.surface))
                .overlay(
                    RoundedRectangle(cornerRadius: ArcRadius.card)
                        .strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline)
                )
            }
        }
    }
}

/// The page's shape while the show is on its way.
private struct ShowSkeleton: View {
    let isWide: Bool
    @State private var dim = false

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xl) {
            RoundedRectangle(cornerRadius: ArcRadius.hero).frame(height: isWide ? 420 : 360)
            ForEach(0..<5, id: \.self) { _ in
                RoundedRectangle(cornerRadius: ArcRadius.row).frame(height: 76)
            }
        }
        .foregroundStyle(ArcColor.surface)
        .opacity(dim ? 0.55 : 1)
        .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: dim)
        .onAppear { dim = true }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading")
    }
}

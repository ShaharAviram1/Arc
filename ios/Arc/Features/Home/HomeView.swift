import ArcAPI
import ArcHome
import ArcShared
import SwiftUI

/// Home (spec FR-W1, FR-N2; the web's client/src/pages/Home.tsx): the
/// viewer's failures, the next episode (or the season's recommendations when
/// there is nothing to watch), then Continue watching, Ready to watch,
/// Airing this week beside Arriving now, Catch up and Picked for you — each
/// block hidden when empty — and the API's line at the foot.
///
/// Nothing here writes: a tap pushes an `AppRoute`, switches tab, or opens a
/// web-only page in Safari (spec FR-N2).
struct HomeView: View {
    let model: HomeModel
    let address: ServerAddress
    /// Switches the shell to another tab ("Full schedule", "Browse").
    let selectTab: (AppTab) -> Void

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass

    init(model: HomeModel, address: ServerAddress, selectTab: @escaping (AppTab) -> Void) {
        self.model = model
        self.address = address
        self.selectTab = selectTab
    }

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
                if let anchor = PreviewLaunch.homeAnchor {
                    Task { proxy.scrollTo(anchor, anchor: .top) }
                }
            }
            #endif
        }
        .background(ArcColor.ground.ignoresSafeArea())
        .scrollContentBackground(.hidden)
        .refreshable { await model.refresh() }
        .navigationTitle("Home")
        .navigationBarTitleDisplayMode(hasHero ? .inline : .large)
        // The model, owned by the shell, loads once however often this view
        // is created again (the iPad's adaptable sidebar re-creates it).
        .task { await model.loadIfNeeded() }
        // Live while the app is in front; the stream closes when it leaves.
        .task(id: scenePhase == .active) {
            guard scenePhase == .active else { return }
            await model.live()
        }
        .task(id: model.isArrivalMoving) { await model.poll() }
        // The model decides whether becoming active is worth a reload: not
        // the first activation after launch (the iPad's scene becomes active
        // only after the first load has gone out), yes after a real trip to
        // the background.
        .onChange(of: scenePhase, initial: true) { old, new in
            let from = Self.activity(old), to = Self.activity(new)
            Task { await model.activityChanged(from: from, to: to) }
        }
    }

    private static func activity(_ phase: ScenePhase) -> HomeModel.Activity {
        switch phase {
        case .active: .active
        case .background: .background
        default: .inactive
        }
    }

    private var hasHero: Bool {
        guard let sections = model.sections else { return true }
        if case .none = sections.hero { return false }
        return true
    }

    private var isWide: Bool { sizeClass == .regular }
    private var gutter: CGFloat { isWide ? ArcSpacing.xl : ArcSpacing.m }

    @ViewBuilder
    private var content: some View {
        if let sections = model.sections {
            page(sections)
        } else if case .failed(let message) = model.state {
            VStack(alignment: .leading, spacing: ArcSpacing.l) {
                ErrorBanner(message: message) { Task { await model.refresh() } }
                HomeFooter(health: model.sections?.health ?? footerHealth, tmdb: false)
            }
            .padding(.horizontal, gutter)
            .padding(.top, ArcSpacing.m)
        } else {
            HomeSkeleton(isWide: isWide)
                .padding(.horizontal, gutter)
        }
    }

    /// The footer before any page has arrived.
    private var footerHealth: HomeSections.HealthLine {
        if let health = model.health { return .ok(status: health.status, detail: "\(health.version) · \(health.env)") }
        return model.healthFailed ? .unreachable : .checking
    }

    private func page(_ sections: HomeSections) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if case .failed(let message) = model.state {
                // The last good page stays; this says it may be out of date.
                ErrorBanner(message: message) { Task { await model.refreshHome() } }
                    .padding(.horizontal, gutter)
                    .padding(.bottom, ArcSpacing.m)
            }

            if !sections.failures.isEmpty {
                FailureBanner(
                    failures: sections.failures,
                    folded: sections.foldedFailures,
                    address: address,
                    dismiss: { model.dismissFailure($0) },
                    expand: { model.expandFailures() }
                )
                .padding(.horizontal, gutter)
                .padding(.bottom, ArcSpacing.l)
            }

            switch sections.hero {
            case .next(let items):
                NextHero(items: items, arriving: sections.holdings.arriving, isWide: isWide)
                    .padding(.horizontal, gutter)
            case .season(let shows):
                SeasonHero(shows: shows, isWide: isWide)
                    .padding(.horizontal, gutter)
            case .none:
                EmptyView()
            }

            if sections.isEmpty {
                EmptyStateView(
                    systemImage: "sparkles.tv",
                    title: "Nothing here yet",
                    message: "Add a show from Browse, or connect MyAnimeList on the website and Arc will import your list. Then this page fills up with what you are watching."
                ) {
                    Button("Browse the catalogue") { selectTab(.search) }
                        .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
                }
                .frame(maxWidth: .infinity)
                .padding(.top, ArcSpacing.l)
            }

            blocks(sections)
                .padding(.top, hasHero ? ArcSpacing.xxl : ArcSpacing.s)

            HomeFooter(health: sections.health, tmdb: sections.tmdbAttribution)
                .padding(.horizontal, gutter)
                .padding(.top, ArcSpacing.xxl + ArcSpacing.l)
        }
    }

    private func blocks(_ sections: HomeSections) -> some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxl + ArcSpacing.xs) {
            if !sections.continueWatching.isEmpty {
                Rail(title: "Continue watching", gutter: gutter) {
                    ForEach(sections.continueWatching) { item in
                        ContinueCard(item: item, isWide: isWide)
                    }
                }
                .id("continue")
            }

            if !sections.readyToWatch.isEmpty {
                Rail(title: "Ready to watch", gutter: gutter) {
                    ForEach(sections.readyToWatch) { item in
                        ReadyCard(item: item, fresh: sections.fresh.contains(item.episode.id), isWide: isWide)
                    }
                }
            }

            if !sections.week.isEmpty || !sections.arriving.isEmpty {
                WeekBlock(sections: sections, isWide: isWide, fullSchedule: { selectTab(.schedule) })
                    .padding(.horizontal, gutter)
                    .id("week")
            }

            if !sections.behind.isEmpty {
                Rail(title: "Catch up", lede: "Falling behind is normal. Arc keeps them ready.", gutter: gutter) {
                    ForEach(sections.behind, id: \.anime.id) { item in
                        PosterCard(anime: item.anime, sub: SeasonPicks.behindMeta(item), isWide: isWide)
                    }
                }
            }

            if !sections.picks.isEmpty {
                Rail(
                    title: "Picked for you",
                    lede: SeasonPicks.picksLede(fromSeason: sections.picksFromSeason),
                    gutter: gutter
                ) {
                    ForEach(sections.picks, id: \.id) { anime in
                        PosterCard(anime: anime, sub: SeasonPicks.pickMeta(anime), isWide: isWide)
                    }
                } action: {
                    // The Recommendations page stays on the web (FR-N2).
                    Link(destination: address.baseURL.appending(path: "recs")) {
                        Label("Recommendations", systemImage: "safari")
                    }
                    .buttonStyle(ChipButtonStyle())
                    .accessibilityHint("Opens the website in Safari")
                }
                .id("picks")
            }
        }
    }
}

/// The page's shape while `/api/home` is on its way.
private struct HomeSkeleton: View {
    let isWide: Bool
    @State private var dim = false

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxl) {
            RoundedRectangle(cornerRadius: ArcRadius.hero).frame(height: isWide ? 520 : 440)
            ForEach(0..<2, id: \.self) { _ in
                VStack(alignment: .leading, spacing: ArcSpacing.m) {
                    RoundedRectangle(cornerRadius: ArcRadius.thumb).frame(width: 180, height: 22)
                    HStack(spacing: ArcSpacing.s) {
                        ForEach(0..<4, id: \.self) { _ in
                            RoundedRectangle(cornerRadius: ArcRadius.tile).frame(width: isWide ? 320 : 260, height: isWide ? 180 : 146)
                        }
                    }
                }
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

/// The API's own state and TMDB's attribution: quiet, and last.
struct HomeFooter: View {
    let health: HomeSections.HealthLine
    let tmdb: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            switch health {
            case .checking:
                Text("API: checking…").foregroundStyle(ArcColor.soft)
            case .unreachable:
                Text("API: unreachable").foregroundStyle(ArcColor.error)
            case .ok(let status, let detail):
                Text("\(Text("API: \(status)").foregroundStyle(ArcColor.ok))  \(detail)")
                    .foregroundStyle(ArcColor.soft)
            }
            if tmdb {
                Text(HomeSections.tmdbAttributionText).foregroundStyle(ArcColor.soft)
            }
        }
        .font(ArcFont.ui(.footnote))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

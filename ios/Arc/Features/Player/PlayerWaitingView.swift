import ArcPlayback
import SwiftUI

/// Play on demand, waiting (FR-A14, FR-N3 item 5; the web's `PendingView`):
/// the show and episode, where the episode stands, and — for an episode
/// nobody of the viewer's has asked for yet — the explicit **Fetch it**
/// button. That button is the only control on this screen that sends a
/// request other than a read (a player opened by a Play press has already
/// asked, once, on opening, and offers no button then); the model polls
/// `/play` (reads) while the episode is on its way and becomes the player
/// when it streams.
struct PlayerWaitingView: View {
    let model: PlayerModel
    let waiting: WaitingView
    let close: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: ArcSpacing.s) {
                if let capped = waiting.capped {
                    VStack(spacing: ArcSpacing.xxs) {
                        Text(capped.message)
                        if waiting.status.hasPrefix("Downloading") {
                            Text(PendingRules.stillOnItsWay)
                        }
                    }
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.soft)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, ArcSpacing.l)
                    .accessibilityElement(children: .combine)
                }
                Text(waiting.showTitle)
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.soft)
                Text(waiting.episodeLabel)
                    .font(ArcFont.display(.title))
                    .foregroundStyle(ArcColor.text)
                HStack(spacing: ArcSpacing.s) {
                    if waiting.spinning {
                        ProgressView().tint(ArcColor.text)
                    }
                    Text(waiting.status)
                        .font(ArcFont.ui(.body))
                        .foregroundStyle(ArcColor.text)
                }
                .padding(.top, ArcSpacing.s)
                .accessibilityElement(children: .combine)
                if let seeders = waiting.seeders {
                    Text(seeders)
                        .font(ArcFont.ui(.footnote))
                        .foregroundStyle(ArcColor.soft)
                }
                if let note = waiting.note {
                    Text(note)
                        .font(ArcFont.ui(.subheadline))
                        .foregroundStyle(ArcColor.soft)
                        .multilineTextAlignment(.center)
                        .padding(.top, ArcSpacing.xs)
                }
                if waiting.offersFetch || waiting.isFetching {
                    Button {
                        Task { await model.pressFetch() }
                    } label: {
                        Label(PendingRules.fetchButton, systemImage: "arrow.down.circle")
                    }
                    .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
                    .disabled(!waiting.offersFetch)
                    .padding(.top, ArcSpacing.l)
                    .accessibilityHint(PendingRules.fetchHint)
                    .accessibilityIdentifier("player-fetch")
                }
                if let error = waiting.fetchError {
                    Text(error)
                        .font(ArcFont.ui(.footnote))
                        .foregroundStyle(ArcColor.error)
                }
                Button("Back to the show", action: close)
                    .buttonStyle(.arcSecondary)
                    .padding(.top, ArcSpacing.s)
            }
            .frame(maxWidth: 520)
            .padding(ArcSpacing.l)
            .frame(maxWidth: .infinity, minHeight: 0)
            .padding(.top, ArcSpacing.xxl * 2)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// A sentence in place of the player: not ready, refused, offline only, or
/// a failure (with Retry, which only reads).
struct PlayerMessageView: View {
    let title: String
    let message: String
    let retry: (() -> Void)?
    let close: () -> Void

    var body: some View {
        VStack(spacing: ArcSpacing.s) {
            Text(title)
                .font(ArcFont.display(.title2))
                .foregroundStyle(ArcColor.text)
                .multilineTextAlignment(.center)
            Text(message)
                .font(ArcFont.ui(.body))
                .foregroundStyle(ArcColor.soft)
                .multilineTextAlignment(.center)
            HStack(spacing: ArcSpacing.s) {
                if let retry {
                    Button("Try again", action: retry)
                        .buttonStyle(.arcSecondary)
                }
                Button("Back", action: close)
                    .buttonStyle(.arcSecondary)
            }
            .padding(.top, ArcSpacing.m)
        }
        .frame(maxWidth: 520)
        .padding(ArcSpacing.l)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

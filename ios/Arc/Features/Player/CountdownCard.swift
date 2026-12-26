import ArcPlayback
import SwiftUI

/// What happens next, with the episode nearly over (FR-S5 items 2 and 3;
/// the web's `EndOverlay`): a glass card above the bottom block, on the
/// right on an iPad, across the bottom on a phone. It comes up with 1:30
/// left and again when the media ends; the picture keeps playing under it.
///
/// - **Next episode** for a ready next episode, or one the server can fetch
///   (that opens the player, whose waiting view has the Fetch button); **Next
///   season** for the sequel's first episode where nothing has to be touched
///   first. Every one opens the next player as a link (`playNext`): the card
///   never demands.
/// - **Keep watching** puts the card (and any countdown) away for the rest
///   of this playback; **Back to the show** closes the player.
/// - Once the media has ended and the next episode is **ready**, the card
///   reads "Next in 10 s" with a ring and opens it at zero. Not at a season's
///   end, not after a rewatch pass's last episode, never to an episode that
///   would have to be fetched: the countdown is not a press (FR-N3 item 4).
struct CountdownCard: View {
    let card: EndCard
    let playNext: () -> Void
    let keepWatching: () -> Void
    let close: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            if let left = card.secondsLeft {
                CountdownRing(left: left, total: EndCardRule.countdownSeconds)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(card.eyebrow.uppercased())
                    .font(.system(size: 12, weight: .semibold))
                    .tracking(1.2)
                    .foregroundStyle(ArcColor.muted)
                Text(card.heading)
                    .font(ArcFont.display(.headline))
                    .foregroundStyle(ArcColor.text)
                    .fixedSize(horizontal: false, vertical: true)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { actions }
                    VStack(alignment: .leading, spacing: 8) { actions }
                }
                .padding(.top, 12)
            }
            Spacer(minLength: 0)
        }
        .padding(16)
        .background(RoundedRectangle(cornerRadius: ArcRadius.tile).fill(Color(hex: 0x111916, opacity: 0.78)))
        .background(RoundedRectangle(cornerRadius: ArcRadius.tile).fill(.ultraThinMaterial))
        .overlay(RoundedRectangle(cornerRadius: ArcRadius.tile).strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline))
        .shadow(color: .black.opacity(0.45), radius: 20, y: 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(EndCardRule.groupLabel)
    }

    @ViewBuilder private var actions: some View {
        if let primary = card.primary {
            Button(primary.label, action: playNext)
                .buttonStyle(ArcPrimaryButtonStyle(fullWidth: false))
                .accessibilityIdentifier("player-next")
        }
        Button(EndCardRule.keepWatching, action: keepWatching)
            .font(ArcFont.ui(.subheadline, weight: .semibold))
            .foregroundStyle(ArcColor.text)
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .background(Capsule().fill(ArcColor.glassRaised))
            .accessibilityIdentifier("player-keep-watching")
        Button(EndCardRule.backToShow, action: close)
            .font(ArcFont.ui(.subheadline, weight: .semibold))
            .foregroundStyle(ArcColor.soft)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
    }
}

/// The countdown ring (the web's `CountdownRing`): a circle emptying over
/// the countdown, the seconds inside. Under Reduce Motion it steps with the
/// seconds instead of sweeping.
private struct CountdownRing: View {
    let left: Int
    let total: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Circle().stroke(Color.white.opacity(0.16), lineWidth: 3)
            Circle()
                .trim(from: 0, to: CGFloat(left) / CGFloat(max(total, 1)))
                .stroke(ArcColor.accent, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(reduceMotion ? nil : .linear(duration: 1), value: left)
            Text("\(left)")
                .font(.system(size: 13, weight: .semibold).monospacedDigit())
                .foregroundStyle(ArcColor.text)
        }
        .frame(width: 40, height: 40)
        .accessibilityHidden(true)
    }
}

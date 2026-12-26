import ArcPlayback
import SwiftUI

/// The speed pill and its menu (M22; the web's client/src/player/SpeedMenu.tsx):
/// the rate on the pill; pressing it opens a small opaque panel of the rates
/// (`SpeedRule.rates`) above it, the chosen one ticked. Choosing closes it;
/// so does a tap anywhere on the picture. While it is open the chrome stays
/// (`ChromeRule.held`). The rate is for this playback on this device only:
/// nothing is stored or sent, as on the web.
struct SpeedButton: View {
    let model: PlayerModel
    @Binding var open: Bool
    let poke: () -> Void
    let padding: CGFloat

    var body: some View {
        Button {
            poke()
            open.toggle()
        } label: {
            Text(SpeedRule.label(model.rate))
                .monospacedDigit()
                .padding(.horizontal, padding)
                .glassPill()
        }
        .accessibilityLabel("Speed \(SpeedRule.label(model.rate))")
        .accessibilityHint("Playback speed")
        .accessibilityIdentifier("player-speed")
        .overlay(alignment: .bottomTrailing) {
            if open {
                SpeedMenu(rate: model.rate) { rate in
                    poke()
                    model.setRate(rate)
                    open = false
                }
                .fixedSize()
                // Opens upwards, 8 pt above the 44 pt pill.
                .offset(y: -(44 + 8))
                .transition(.opacity)
            }
        }
    }
}

/// The panel of rates.
private struct SpeedMenu: View {
    let rate: Double
    let choose: (Double) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(SpeedRule.rates, id: \.self) { value in
                Button {
                    choose(value)
                } label: {
                    HStack {
                        Text(SpeedRule.menuLabel(value))
                            .monospacedDigit()
                        Spacer(minLength: 16)
                        if value == rate {
                            Image(systemName: "checkmark")
                                .accessibilityHidden(true)
                        }
                    }
                    .font(.system(size: 14, weight: value == rate ? .semibold : .regular))
                    .foregroundStyle(value == rate ? ArcColor.accent : ArcColor.text)
                    .padding(.horizontal, 12)
                    .frame(width: 144, alignment: .leading)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .accessibilityAddTraits(value == rate ? .isSelected : [])
            }
        }
        .padding(6)
        .background(RoundedRectangle(cornerRadius: ArcRadius.card).fill(ArcColor.surface))
        .overlay(RoundedRectangle(cornerRadius: ArcRadius.card).strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline))
        .shadow(color: .black.opacity(0.5), radius: 16, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Playback speed")
    }
}

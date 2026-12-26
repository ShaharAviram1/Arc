import SwiftUI

/// The teal pill: one per screen, the thing the screen is for (the web's
/// `primary` button). Full width when `fullWidth`; at least 44 pt tall and
/// grows with Dynamic Type.
struct ArcPrimaryButtonStyle: ButtonStyle {
    var fullWidth = true
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ArcFont.ui(.headline))
            .foregroundStyle(ArcColor.onAccent)
            .padding(.horizontal, ArcSpacing.l)
            .padding(.vertical, ArcSpacing.s)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: ArcMetrics.minTouch)
            .background(Capsule().fill(ArcColor.accent))
            .opacity(isEnabled ? (configuration.isPressed ? 0.82 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Capsule())
    }
}

/// The glass pill: secondary actions (the web's `secondary`).
struct ArcSecondaryButtonStyle: ButtonStyle {
    var fullWidth = false
    var role: ButtonRole?
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ArcFont.ui(.headline))
            .foregroundStyle(role == .destructive ? ArcColor.error : ArcColor.text)
            .padding(.horizontal, ArcSpacing.l)
            .padding(.vertical, ArcSpacing.s)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: ArcMetrics.minTouch)
            .background(
                Capsule()
                    .fill(configuration.isPressed ? Color.white.opacity(0.13) : ArcColor.glassRaised)
            )
            .overlay(Capsule().strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline))
            .opacity(isEnabled ? 1 : 0.45)
            .contentShape(Capsule())
    }
}

extension ButtonStyle where Self == ArcPrimaryButtonStyle {
    static var arcPrimary: ArcPrimaryButtonStyle { ArcPrimaryButtonStyle() }
}

extension ButtonStyle where Self == ArcSecondaryButtonStyle {
    static var arcSecondary: ArcSecondaryButtonStyle { ArcSecondaryButtonStyle() }
}

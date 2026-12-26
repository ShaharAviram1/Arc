import SwiftUI

/// A text field's chrome (the web's `inputClass`): the raised surface, a
/// hairline that turns teal while focused and red-tinted while invalid, at
/// least 44 pt tall. A modifier rather than a `TextFieldStyle`, whose only
/// hook is underscored API.
struct ArcFieldChrome: ViewModifier {
    var isFocused = false
    var isInvalid = false

    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .font(ArcFont.ui(.body))
            .foregroundStyle(ArcColor.text)
            .tint(ArcColor.accent)
            .padding(.horizontal, ArcSpacing.s + 2)
            .padding(.vertical, ArcSpacing.xs + 2)
            .frame(minHeight: ArcMetrics.minTouch)
            .background(RoundedRectangle(cornerRadius: ArcRadius.nav).fill(ArcColor.raised))
            .overlay(
                RoundedRectangle(cornerRadius: ArcRadius.nav)
                    .strokeBorder(borderColor, lineWidth: isFocused ? 1.5 : ArcMetrics.hairline)
            )
    }

    private var borderColor: Color {
        if isInvalid { return ArcColor.error.opacity(0.7) }
        return isFocused ? ArcColor.accent : ArcColor.hairlineStrong
    }
}

extension View {
    func arcField(isFocused: Bool = false, isInvalid: Bool = false) -> some View {
        modifier(ArcFieldChrome(isFocused: isFocused, isInvalid: isInvalid))
    }
}

/// A label above a field (the web's `Field`); the label is also the field's
/// accessibility label.
struct ArcLabeledField<Field: View>: View {
    let label: String
    @ViewBuilder let field: () -> Field

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            Text(label)
                .font(ArcFont.ui(.subheadline, weight: .medium))
                .foregroundStyle(ArcColor.soft)
                .accessibilityHidden(true)
            field()
                .accessibilityLabel(label)
        }
    }
}

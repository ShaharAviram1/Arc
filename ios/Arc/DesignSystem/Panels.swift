import SwiftUI

/// "That failed" (the web's `ErrorState`): a calm panel, the error hue kept to
/// a dot and a tinted edge, the sentence in body type, and an optional way out.
struct ErrorBanner: View {
    let message: String
    var retryTitle = "Try again"
    var onRetry: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.s) {
            HStack(alignment: .firstTextBaseline, spacing: ArcSpacing.s) {
                Circle()
                    .fill(ArcColor.error)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(message)
                    .font(ArcFont.ui(.callout))
                    .foregroundStyle(ArcColor.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let onRetry {
                Button(retryTitle, action: onRetry)
                    .buttonStyle(.arcSecondary)
                    .padding(.leading, ArcSpacing.l)
            }
        }
        .padding(ArcSpacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: ArcRadius.row).fill(ArcColor.surface))
        .overlay(
            RoundedRectangle(cornerRadius: ArcRadius.row)
                .strokeBorder(ArcColor.error.opacity(0.28), lineWidth: ArcMetrics.hairline)
        )
        .accessibilityElement(children: .combine)
    }
}

/// A neutral one-line note (an amber or teal dot instead of the error one).
struct NoticeBanner: View {
    let message: String
    var tint: Color = ArcColor.amber

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: ArcSpacing.s) {
            Circle().fill(tint).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(message)
                .font(ArcFont.ui(.callout))
                .foregroundStyle(ArcColor.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(ArcSpacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: ArcRadius.row).fill(ArcColor.surface))
        .overlay(
            RoundedRectangle(cornerRadius: ArcRadius.row)
                .strokeBorder(tint.opacity(0.28), lineWidth: ArcMetrics.hairline)
        )
        .accessibilityElement(children: .combine)
    }
}

/// An empty page or section: a symbol, a title and one line (the web's
/// `EmptyState`).
struct EmptyStateView<Action: View>: View {
    let systemImage: String
    let title: String
    let message: String
    @ViewBuilder var action: () -> Action

    var body: some View {
        VStack(spacing: ArcSpacing.s) {
            Image(systemName: systemImage)
                .font(.system(.largeTitle))
                .foregroundStyle(ArcColor.accent)
                .padding(.bottom, ArcSpacing.xs)
                .accessibilityHidden(true)
            Text(title)
                .font(ArcFont.display(.title3))
                .foregroundStyle(ArcColor.text)
                .multilineTextAlignment(.center)
            Text(message)
                .font(ArcFont.ui(.body))
                .foregroundStyle(ArcColor.muted)
                .multilineTextAlignment(.center)
            action()
                .padding(.top, ArcSpacing.xs)
        }
        .frame(maxWidth: ArcMetrics.formWidth)
        .padding(ArcSpacing.xl)
        .accessibilityElement(children: .contain)
    }
}

extension EmptyStateView where Action == EmptyView {
    init(systemImage: String, title: String, message: String) {
        self.init(systemImage: systemImage, title: title, message: message) { EmptyView() }
    }
}

/// The surface every panel wears: the web's card (surface, hairline, 16 pt).
struct ArcCard: ViewModifier {
    var radius: CGFloat = ArcRadius.card
    var padding: CGFloat = ArcSpacing.m

    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(RoundedRectangle(cornerRadius: radius).fill(ArcColor.surface))
            .overlay(
                RoundedRectangle(cornerRadius: radius)
                    .strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline)
            )
    }
}

extension View {
    func arcCard(radius: CGFloat = ArcRadius.card, padding: CGFloat = ArcSpacing.m) -> some View {
        modifier(ArcCard(radius: radius, padding: padding))
    }
}

/// A small status pill (the web's `Chip`): glass by default, or tinted.
struct ArcChip: View {
    let text: String
    var systemImage: String?
    var tint: Color?

    var body: some View {
        HStack(spacing: ArcSpacing.xxs) {
            if let systemImage {
                Image(systemName: systemImage).accessibilityHidden(true)
            }
            Text(text)
        }
        .font(ArcFont.ui(.caption, weight: .semibold))
        .foregroundStyle(tint ?? ArcColor.soft)
        .padding(.horizontal, ArcSpacing.s)
        .padding(.vertical, ArcSpacing.xxs + 1)
        .background(Capsule().fill(tint.map { $0.opacity(0.16) } ?? ArcColor.glassRaised))
        .overlay(Capsule().strokeBorder(ArcColor.hairline, lineWidth: ArcMetrics.hairline))
        .accessibilityElement(children: .combine)
    }
}

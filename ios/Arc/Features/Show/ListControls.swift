import ArcShow
import SwiftUI

// The list status and score controls (the web's ListStatusControl and
// ScoreControl): glass pills that open their choices. **Opening a menu
// sends nothing**; only tapping a choice calls `pickStatus` / `pickScore`,
// which sends one request for a changed value and none for the value
// already set (MAL non-negotiable). Both are disabled while a pick is in
// flight.

/// "Watching ⌄" → Not on list, Watching, Plan to watch, On hold, Dropped,
/// Completed.
struct ListStatusPill: View {
    let sections: ShowSections
    let model: ShowModel

    private var current: String {
        sections.list.status.map(ListRules.label) ?? ListRules.offList
    }

    var body: some View {
        MenuPill(
            title: current,
            accessibilityName: "List status",
            isOpen: Binding(
                get: { model.openMenu == .status },
                set: { $0 ? model.open(.status) : model.closeMenu() }
            ),
            isBusy: sections.list.isWriting
        ) {
            ChoiceList(
                title: "List status",
                choices: [ListChoice(label: ListRules.offList, value: nil)]
                    + ListRules.statuses.map { ListChoice(label: ListRules.label($0), value: $0) },
                selected: sections.list.status
            ) { choice in
                Task { await model.pickStatus(choice) }
            }
        }
    }
}

/// "Rated 8 ⌄" → Not rated, Rated 10 … Rated 1. Offered once the show is on
/// the list.
struct ScorePill: View {
    let sections: ShowSections
    let model: ShowModel

    var body: some View {
        MenuPill(
            title: ListRules.scoreLabel(sections.list.score),
            accessibilityName: "Score",
            isOpen: Binding(
                get: { model.openMenu == .score },
                set: { $0 ? model.open(.score) : model.closeMenu() }
            ),
            isBusy: sections.list.isWriting
        ) {
            ChoiceList(
                title: "Score",
                choices: [ListChoice(label: ListRules.scoreLabel(nil), value: nil)]
                    + ListRules.scores.map { ListChoice(label: ListRules.scoreLabel($0), value: $0) },
                selected: sections.list.score
            ) { choice in
                Task { await model.pickScore(choice) }
            }
        }
    }
}

/// A glass pill with a chevron that opens a popover of choices (a popover on
/// the iPhone too, anchored to the pill).
private struct MenuPill<Choices: View>: View {
    let title: String
    let accessibilityName: String
    @Binding var isOpen: Bool
    let isBusy: Bool
    @ViewBuilder let choices: () -> Choices

    var body: some View {
        Button {
            isOpen = true
        } label: {
            HStack(spacing: ArcSpacing.xs) {
                Text(title)
                if isBusy {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "chevron.down")
                        .font(.system(.footnote, weight: .semibold))
                        .foregroundStyle(ArcColor.soft)
                        .accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(.arcSecondary)
        .disabled(isBusy)
        .accessibilityLabel(accessibilityName)
        .accessibilityValue(isBusy ? "\(title), saving" : title)
        .accessibilityHint("Shows the choices")
        .popover(isPresented: $isOpen, arrowEdge: .bottom) {
            choices()
                .presentationCompactAdaptation(.popover)
        }
    }
}

struct ListChoice<Value: Hashable>: Hashable {
    let label: String
    let value: Value?
}

/// The choices, the current one ticked. A tap on a choice is the pick.
private struct ChoiceList<Value: Hashable>: View {
    let title: String
    let choices: [ListChoice<Value>]
    let selected: Value?
    let pick: (Value?) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(ArcFont.ui(.footnote, weight: .semibold))
                    .foregroundStyle(ArcColor.muted)
                    .padding(.horizontal, ArcSpacing.m)
                    .padding(.vertical, ArcSpacing.xs)
                    .accessibilityAddTraits(.isHeader)
                ForEach(choices, id: \.self) { choice in
                    let isSelected = choice.value == selected
                    Button {
                        pick(choice.value)
                    } label: {
                        HStack(spacing: ArcSpacing.s) {
                            Image(systemName: "checkmark")
                                .font(.system(.body, weight: .semibold))
                                .foregroundStyle(ArcColor.accent)
                                .opacity(isSelected ? 1 : 0)
                                .accessibilityHidden(true)
                            Text(choice.label)
                                .font(ArcFont.ui(.body))
                                .foregroundStyle(ArcColor.text)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, ArcSpacing.m)
                        .frame(minHeight: ArcMetrics.minTouch)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.vertical, ArcSpacing.xs)
        }
        .frame(minWidth: 220, idealWidth: 240, maxHeight: 520)
        .fixedSize(horizontal: true, vertical: false)
        .background(ArcColor.raised)
    }
}

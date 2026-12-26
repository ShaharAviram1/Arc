import ArcPlayback
import SwiftUI

/// Arc draws the text subtitles itself, above its own controls (spec FR-S11
/// item 1, FR-N3 item 1; the web's client/src/player/SubtitleOverlay.tsx).
/// AVPlayer renders none (`AVPlayerEngine`'s legible output suppresses it);
/// the model hands over the cues showing now, and this lays them out with
/// `CueLayout`: a sign placed at the top stays at the top, the bottom lines
/// rest near the bottom and are lifted above the control bar while it shows,
/// with a short slide (a jump under Reduce Motion), and cues on screen
/// together stack without overlapping. No cue is drawn under a control in
/// `obstacles` (the end card, the centre transport while the chrome shows):
/// `CueLayout.frames` moves the stack beside or above it.
///
/// The look is the web's (FR-S10): white, medium weight, on a 60 % black box
/// with a soft shadow, sized to the screen (`CueLayout.fontSize`). **Dynamic
/// Type is not applied to cues**, as the web applies no browser text size to
/// them: they are sized to the picture, and a larger setting would push long
/// lines over it. The viewer's iOS caption style does not apply either (the
/// cost FR-S11 accepts).
///
/// Hidden from VoiceOver: AVPlayer's own subtitles never reached it, and a
/// voice reading every line over the episode's audio would be worse.
struct SubtitleOverlay: View {
    let cues: [SubtitleCue]
    let container: CueLayout.Container
    /// What the lowest line must clear (`CueLayout.reservedBottom`).
    let reservedBottom: Double
    /// Controls drawn over the picture, in the player's coordinates.
    let obstacles: [CGRect]

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let (top, bottom) = CueLayout.split(cues)
        let font = CueLayout.fontSize(container)
        CueStackLayout(container: container, reservedBottom: reservedBottom, obstacles: obstacles) {
            ForEach(Array(top.enumerated()), id: \.offset) { _, cue in
                CueView(cue: cue, fontSize: font).layoutValue(key: CueIsTop.self, value: true)
            }
            ForEach(Array(bottom.enumerated()), id: \.offset) { _, cue in
                CueView(cue: cue, fontSize: font).layoutValue(key: CueIsTop.self, value: false)
            }
        }
        .frame(width: container.width, height: container.height)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: reservedBottom)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: obstacles)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct CueIsTop: LayoutValueKey {
    static let defaultValue = false
}

/// Places each cue where `CueLayout.frames` says: centred in its column,
/// at most the column's width (the web's 5 % side margins, or the safe
/// area), measured again in a narrower column beside a control.
private struct CueStackLayout: Layout {
    let container: CueLayout.Container
    let reservedBottom: Double
    let obstacles: [CGRect]

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: container.width, height: container.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let frames = CueLayout.frames(
            tops: subviews.map { $0[CueIsTop.self] },
            measure: { index, width in
                Double(subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil)).height)
            },
            in: container, reservedBottom: reservedBottom, obstacles: obstacles)
        for (subview, frame) in zip(subviews, frames) {
            subview.place(
                at: CGPoint(x: bounds.minX + frame.midX, y: bounds.minY + frame.minY), anchor: .top,
                proposal: ProposedViewSize(width: frame.width, height: nil))
        }
    }
}

/// One cue: its runs, italic, bold and underline kept, the rest plain text.
private struct CueView: View {
    let cue: SubtitleCue
    let fontSize: Double

    var body: some View {
        Text(attributed)
            .font(.system(size: fontSize, weight: .medium))
            .foregroundStyle(.white)
            .multilineTextAlignment(.center)
            .lineSpacing(fontSize * 0.12)
            .shadow(color: .black.opacity(0.6), radius: 1, x: 0, y: 1)
            .padding(.horizontal, fontSize * 0.35)
            .padding(.vertical, fontSize * 0.05)
            .background(RoundedRectangle(cornerRadius: fontSize * 0.2).fill(Color.black.opacity(0.6)))
            .fixedSize(horizontal: false, vertical: true)
    }

    private var attributed: AttributedString {
        var out = AttributedString()
        for run in cue.runs {
            var part = AttributedString(run.text)
            var intent: InlinePresentationIntent = []
            if run.italic { intent.insert(.emphasized) }
            if run.bold { intent.insert(.stronglyEmphasized) }
            if !intent.isEmpty { part.inlinePresentationIntent = intent }
            if run.underline { part.underlineStyle = .single }
            out += part
        }
        return out
    }
}

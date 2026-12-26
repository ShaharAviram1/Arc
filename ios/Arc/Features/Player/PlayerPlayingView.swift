import AVFoundation
import ArcPlayback
import SwiftUI

/// The picture and a TEMPORARY transport (T6a, so the core can be used):
/// close, the title, play/pause, back and forward 10 s (the web's round skip
/// buttons), a scrubber with the two clocks, and the mark-watched toggle.
/// T6b replaces this chrome with the designed controls and draws the
/// subtitles above them; until then AVPlayer draws the default text track.
///
/// None of these controls writes anything except the watched toggle, an
/// explicit press: playing, pausing and seeking are reported by the model's
/// `ProgressReporter`.
struct PlayerPlayingView: View {
    let model: PlayerModel
    let player: AVPlayer
    let close: () -> Void

    @State private var chromeShown = true
    @State private var scrubbing = false
    @State private var scrubValue: Double = 0

    private var total: Double { max(model.duration.isFinite ? model.duration : 0, 0) }

    var body: some View {
        ZStack {
            PlayerSurface(player: player)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { chromeShown.toggle() }
                .accessibilityLabel("\(model.title ?? "Episode") — \(model.episodeLabel ?? "")")

            VStack(spacing: ArcSpacing.xs) {
                notices
                Spacer(minLength: 0)
            }
            .padding(.top, chromeShown ? 76 : ArcSpacing.m)
            .padding(.horizontal, ArcSpacing.m)
            .allowsHitTesting(true)

            if chromeShown {
                chrome
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: chromeShown)
    }

    // MARK: Notices

    @ViewBuilder private var notices: some View {
        if let resumedAt = model.resumedAt {
            notice(ResumeRule.label(resumedAt), dismiss: model.dismissResume)
        }
        if let receipt = model.receipt {
            notice(receipt, dismiss: model.dismissReceipt)
        }
        if let line = model.liveLine {
            notice(line, dismiss: nil)
        }
        if let few = model.fewSeedersNote {
            notice(few, dismiss: model.dismissFewSeeders)
        }
        if let warning = model.progressWarning {
            notice(warning, dismiss: model.dismissProgressWarning)
        }
    }

    private func notice(_ text: String, dismiss: (() -> Void)?) -> some View {
        HStack(spacing: ArcSpacing.s) {
            Text(text)
                .font(ArcFont.ui(.subheadline))
                .foregroundStyle(ArcColor.text)
            if let dismiss {
                Button("Dismiss", action: dismiss)
                    .font(ArcFont.ui(.subheadline, weight: .semibold))
                    .foregroundStyle(ArcColor.accentBright)
            }
        }
        .padding(.horizontal, ArcSpacing.m)
        .padding(.vertical, ArcSpacing.xs)
        .background(Capsule().fill(Color.black.opacity(0.6)))
        .accessibilityElement(children: .combine)
    }

    // MARK: Chrome

    private var chrome: some View {
        VStack(spacing: 0) {
            HStack(spacing: ArcSpacing.s) {
                PlayerCloseButton(action: close)
                VStack(alignment: .leading, spacing: 0) {
                    Text(model.title ?? "")
                        .font(ArcFont.ui(.headline))
                        .foregroundStyle(ArcColor.text)
                    Text(model.episodeLabel ?? "")
                        .font(ArcFont.ui(.subheadline))
                        .foregroundStyle(ArcColor.soft)
                }
                .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(ArcSpacing.m)
            .background(LinearGradient(colors: [.black.opacity(0.6), .clear], startPoint: .top, endPoint: .bottom))

            Spacer(minLength: 0)

            HStack(spacing: ArcSpacing.xl) {
                roundButton("gobackward.10", label: "Back 10 seconds") { model.skip(by: -10) }
                roundButton(model.isPlaying ? "pause.fill" : "play.fill", label: model.isPlaying ? "Pause" : "Play", size: 30) {
                    model.togglePlay()
                }
                roundButton("goforward.10", label: "Forward 10 seconds") { model.skip(by: 10) }
            }

            Spacer(minLength: 0)

            VStack(spacing: ArcSpacing.xs) {
                Slider(value: scrubBinding, in: 0...max(total, 1)) { editing in
                    if editing {
                        scrubValue = model.position
                    } else {
                        model.seek(to: scrubValue)
                    }
                    scrubbing = editing
                }
                .tint(ArcColor.accent)
                .accessibilityLabel("Position")
                .accessibilityValue("\(ClockText.format(shownPosition)) of \(ClockText.format(total))")
                HStack {
                    Text(ClockText.format(shownPosition))
                    Spacer()
                    watchedToggle
                    Spacer()
                    Text(ClockText.format(total))
                }
                .font(ArcFont.ui(.footnote).monospacedDigit())
                .foregroundStyle(ArcColor.soft)
                if let error = model.watchedError {
                    Text(error)
                        .font(ArcFont.ui(.footnote))
                        .foregroundStyle(ArcColor.error)
                }
            }
            .padding(ArcSpacing.m)
            .background(LinearGradient(colors: [.clear, .black.opacity(0.6)], startPoint: .top, endPoint: .bottom))
        }
    }

    private var shownPosition: Double { scrubbing ? scrubValue : model.position }

    private var scrubBinding: Binding<Double> {
        Binding(get: { shownPosition }, set: { scrubValue = $0 })
    }

    @ViewBuilder private var watchedToggle: some View {
        if model.watchedByList {
            Label(PlayerModel.watchedLabel, systemImage: "checkmark.circle.fill")
                .help(PlayerModel.watchedByProgressHint)
                .accessibilityHint(PlayerModel.watchedByProgressHint)
        } else {
            Button {
                Task { await model.toggleWatched() }
            } label: {
                Label(model.watchedButtonLabel, systemImage: model.watched ? "xmark.circle" : "checkmark.circle")
            }
            .disabled(model.watchedPending)
            .foregroundStyle(ArcColor.text)
            .accessibilityIdentifier("player-watched")
        }
    }

    private func roundButton(_ symbol: String, label: String, size: CGFloat = 22, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(ArcColor.text)
                .frame(width: 64, height: 64)
                .background(Circle().fill(Color.black.opacity(0.45)))
                .contentShape(Circle())
        }
        .accessibilityLabel(label)
    }
}

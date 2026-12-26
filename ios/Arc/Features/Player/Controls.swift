import ArcPlayback
import SwiftUI

/// The player's chrome (M23 T6b; the web player's M22 controls,
/// client/src/pages/Player.tsx): glass over the picture, no panel behind it.
///
/// - The **top bar**: close, the show and the episode.
/// - The **centre transport**: back 10 s, play/pause, forward 10 s, where
///   `TransportLayout` puts it (centred on the picture, clear of the
///   burned-in subtitle band and the cue stacks' reserved bands, shrunk to
///   no less than 44 pt where the room is short) — never over a subtitle;
///   hidden while the end card shows.
/// - The **bottom block**: the scrubber (played, buffered, and for a stream
///   still downloading the reachable front as its limit) between elapsed and
///   remaining time; then Skip 1:25 and the watched toggle on the left, CC
///   and the speed on the right.
///
/// The bottom block is the "bar" the subtitles, the burned-in picture's fit
/// and the end card all keep clear of: its top edge is measured
/// (`barTop`) and stays measurable while hidden, since the chrome fades and
/// slides rather than leaving the layout.
///
/// **Writes.** One control here sends a write: the watched toggle, an
/// explicit press (`toggleWatched`). Play, pause, the skips and the scrubber
/// move the playhead; the reporter reports where it settles. CC and the speed
/// are local to this device.
struct PlayerControls: View {
    let model: PlayerModel
    let shown: Bool
    @Binding var scrubbing: Bool
    @Binding var scrubValue: Double
    @Binding var speedMenuOpen: Bool
    /// The safe area around the full-screen player.
    let insets: EdgeInsets
    /// The player's width: words appear beside glyphs as the web's do.
    let width: CGFloat
    /// Something the viewer did: the hide timer starts over.
    let poke: () -> Void
    let close: () -> Void
    /// The bottom block's top edge, in the player's coordinate space.
    let barTop: (CGFloat) -> Void
    /// The top bar's bottom edge, in the player's coordinate space.
    let topBarBottom: (CGFloat) -> Void
    /// The close button's frame, in the player's coordinate space: a sign
    /// at the top steps aside from it.
    let closeFrame: (CGRect) -> Void
    /// Where the centre transport goes and how big its buttons are.
    let transportFrame: TransportLayout.Frame
    /// The transport shows (`ChromeRule.transportShown`: not under the end
    /// card, whose own actions replace it).
    let transportShown: Bool

    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var regular: Bool { Self.regular(sizeClass, width: width) }

    /// The iPad's sizes (and a large phone's held sideways).
    static func regular(_ sizeClass: UserInterfaceSizeClass?, width: CGFloat) -> Bool {
        sizeClass == .regular && width >= 768
    }
    private var edge: CGFloat { regular ? 28 : 16 }
    private var slide: CGFloat { reduceMotion ? 0 : 8 }

    var body: some View {
        ZStack {
            washes
                .opacity(shown ? 1 : 0)
            topBar
                .padding(.top, edge + insets.top)
                .padding(.leading, max(edge, insets.leading))
                .padding(.trailing, max(edge, insets.trailing))
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .opacity(shown ? 1 : 0)
                .offset(y: shown ? 0 : -slide)
            transport
                .position(x: transportFrame.rect.midX, y: transportFrame.rect.midY)
                .opacity(transportShown ? 1 : 0)
                .allowsHitTesting(transportShown)
                .accessibilityHidden(!transportShown)
            bottomBlock
                .padding(.bottom, edge + insets.bottom)
                .padding(.leading, max(edge, insets.leading))
                .padding(.trailing, max(edge, insets.trailing))
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                .opacity(shown ? 1 : 0)
                .offset(y: shown ? 0 : slide)
        }
        .allowsHitTesting(shown)
        .accessibilityHidden(!shown)
    }

    // MARK: Washes

    /// The gradients that make the glass readable; light at the bottom,
    /// where burned-in subtitles sit.
    private var washes: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.black.opacity(0.72), .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: 170 + insets.top)
            Spacer(minLength: 0)
            LinearGradient(
                stops: [.init(color: .clear, location: 0), .init(color: .black.opacity(0.3), location: 0.5),
                        .init(color: .black.opacity(0.7), location: 1)],
                startPoint: .top, endPoint: .bottom)
                .frame(height: 200 + insets.bottom)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    // MARK: Top bar

    private var topBar: some View {
        HStack(spacing: regular ? 16 : 12) {
            Button {
                close()
            } label: {
                Image(systemName: "chevron.backward")
                    .font(.system(size: 18, weight: .semibold))
                    .frame(width: regular ? 48 : 44, height: regular ? 48 : 44)
                    .glassCircle()
                    .contentShape(Circle())
            }
            .onGeometryChange(for: CGRect.self) { proxy in
                proxy.frame(in: .named(PlayerSpace.name))
            } action: { frame in
                closeFrame(frame)
            }
            .accessibilityLabel("Close player")
            .accessibilityIdentifier("player-close")
            VStack(alignment: .leading, spacing: 2) {
                Text(model.title ?? "")
                    .font(.system(size: regular ? 20 : 16, weight: .semibold))
                    .foregroundStyle(ArcColor.text)
                Text(episodeLine)
                    .font(.system(size: regular ? 14 : 13))
                    .foregroundStyle(ArcColor.soft)
            }
            .lineLimit(1)
            .shadow(color: .black.opacity(0.5), radius: 3, y: 1)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
        }
        .foregroundStyle(ArcColor.text)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.frame(in: .named(PlayerSpace.name)).maxY
        } action: { bottom in
            topBarBottom(bottom)
        }
    }

    private var episodeLine: String {
        let label = model.episodeLabel ?? ""
        guard let title = model.info?.episode.title, !title.isEmpty else { return label }
        return "\(label) · \(title)"
    }

    // MARK: Centre transport

    private var transport: some View {
        let metrics = transportFrame.metrics
        return HStack(spacing: metrics.spacing) {
            roundButton("gobackward.10", label: "Back 10 seconds") { model.skip(by: -SkipRule.stepSeconds) }
            Button {
                poke()
                model.togglePlay()
            } label: {
                Image(systemName: model.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: metrics.play * 0.39, weight: .bold))
                    .foregroundStyle(ArcColor.onAccent)
                    .frame(width: metrics.play, height: metrics.play)
                    .background(Circle().fill(ArcColor.accent))
                    .shadow(color: ArcColor.accent.opacity(0.45), radius: 18)
                    .contentShape(Circle())
            }
            .accessibilityLabel(model.isPlaying ? "Pause" : "Play")
            .accessibilityIdentifier("player-play")
            roundButton("goforward.10", label: "Forward 10 seconds") { model.skip(by: SkipRule.stepSeconds) }
        }
        .fixedSize()
    }

    private func roundButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button {
            poke()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: transportFrame.metrics.round * 0.4, weight: .semibold))
                .foregroundStyle(ArcColor.text)
                .frame(width: transportFrame.metrics.round, height: transportFrame.metrics.round)
                .glassCircle()
                .contentShape(Circle())
        }
        .accessibilityLabel(label)
    }

    // MARK: Bottom block

    private var bottomBlock: some View {
        VStack(spacing: regular ? 14 : 12) {
            HStack(spacing: regular ? 14 : 12) {
                Text(ClockText.format(shownPosition))
                    .frame(width: 52, alignment: .leading)
                    .foregroundStyle(ArcColor.text)
                    .accessibilityHidden(true)
                Scrubber(
                    model: model, scrubbing: $scrubbing, value: $scrubValue, poke: poke)
                Text("-" + ClockText.format(max(0, total - shownPosition)))
                    .frame(width: 60, alignment: .trailing)
                    .foregroundStyle(ArcColor.soft)
                    .accessibilityHidden(true)
            }
            .font(.system(size: regular ? 14 : 13, weight: .medium).monospacedDigit())
            .shadow(color: .black.opacity(0.6), radius: 2, y: 1)

            HStack(spacing: regular ? 10 : 8) {
                if model.skipAheadOffered {
                    Button {
                        poke()
                        model.skipAhead()
                    } label: {
                        Text(SkipRule.label)
                            .padding(.horizontal, regular ? 18 : 14)
                            .glassPill()
                    }
                    .accessibilityHint(SkipRule.hint)
                    .accessibilityIdentifier("player-skip")
                }
                watchedToggle
                Spacer(minLength: 0)
                if model.hasTextTrack {
                    ccButton
                }
                SpeedButton(model: model, open: $speedMenuOpen, poke: poke, padding: regular ? 18 : 14)
            }
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ArcColor.text)
            if let error = model.watchedError {
                Text(error)
                    .font(ArcFont.ui(.footnote))
                    .foregroundStyle(ArcColor.error)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.frame(in: .named(PlayerSpace.name)).minY
        } action: { top in
            barTop(top)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Player controls")
    }

    private var total: Double { model.duration.isFinite ? max(model.duration, 0) : 0 }
    private var shownPosition: Double { scrubbing ? scrubValue : model.position }

    /// Words from a phone held sideways up, a disc below (the web's `sm`).
    private var watchedWords: Bool { width >= 640 }

    @ViewBuilder private var watchedToggle: some View {
        if model.watchedByList {
            Label(PlayerModel.watchedLabel, systemImage: "checkmark.circle.fill")
                .labelStyle(PillLabelStyle(words: watchedWords))
                .padding(.horizontal, watchedWords ? 18 : 0)
                .frame(minWidth: 44)
                .glassPill()
                .accessibilityLabel(PlayerModel.watchedLabel)
                .accessibilityHint(PlayerModel.watchedByProgressHint)
        } else {
            Button {
                Task { await model.toggleWatched() }
            } label: {
                Label(model.watchedButtonLabel, systemImage: model.watched ? "xmark.circle" : "checkmark.circle")
                    .labelStyle(PillLabelStyle(words: watchedWords))
                    .padding(.horizontal, watchedWords ? 18 : 0)
                    .frame(minWidth: 44)
                    .glassPill()
            }
            .disabled(model.watchedPending)
            .accessibilityLabel(model.watchedButtonLabel)
            .accessibilityIdentifier("player-watched")
        }
    }

    /// CC (FR-S10): only for a stream with a text track. It turns Arc's
    /// overlay and the track together, and the choice is remembered.
    private var ccButton: some View {
        let on = model.subtitlesOn
        let name = model.subtitlesLanguage.flatMap { Locale.current.localizedString(forLanguageCode: $0) }
        return Button {
            poke()
            model.setSubtitles(!on)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: on ? "captions.bubble.fill" : "captions.bubble")
                if regular, let name { Text(name) }
            }
            .padding(.horizontal, regular ? 18 : 0)
            .frame(minWidth: 44)
            .glassPill()
        }
        .accessibilityLabel("Subtitles")
        .accessibilityValue(on ? "On" : "Off")
        .accessibilityHint(name.map { on ? "Turns the \($0) subtitles off" : "Turns the \($0) subtitles on" } ?? "")
        .accessibilityIdentifier("player-cc")
    }
}

/// The player's coordinate space, where the bar's top is measured.
enum PlayerSpace {
    static let name = "arc.player"
}

/// The scrubber: a 6 pt track with the live front (amber), what is
/// buffered and what is played, and an 18 pt knob, in a 44 pt hit area.
/// Dragging shows the position under the finger and seeks once, where it
/// is let go (one settled seek, one report).
private struct Scrubber: View {
    let model: PlayerModel
    @Binding var scrubbing: Bool
    @Binding var value: Double
    let poke: () -> Void

    private var total: Double { model.duration.isFinite ? max(model.duration, 0) : 0 }
    private var shown: Double { scrubbing ? value : model.position }

    private func fraction(_ seconds: Double) -> CGFloat {
        guard total > 0 else { return 0 }
        return CGFloat(min(max(seconds / total, 0), 1))
    }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.22)).frame(height: 6)
                if let front = model.playableFront {
                    Capsule().fill(ArcColor.amber.opacity(0.45)).frame(width: width * fraction(front), height: 6)
                }
                Capsule().fill(Color.white.opacity(0.3)).frame(width: width * fraction(model.bufferedTo), height: 6)
                Capsule().fill(ArcColor.accent).frame(width: width * fraction(shown), height: 6)
                Circle()
                    .fill(Color(hex: 0xF2FFFD))
                    .frame(width: 18, height: 18)
                    .shadow(color: .black.opacity(0.6), radius: 4, y: 2)
                    .offset(x: width * fraction(shown) - 9)
            }
            .frame(height: 44)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { drag in
                        poke()
                        scrubbing = true
                        value = Double(min(max(drag.location.x / max(width, 1), 0), 1)) * total
                    }
                    .onEnded { _ in
                        model.seek(to: value)
                        scrubbing = false
                        poke()
                    }
            )
        }
        .frame(height: 44)
        .accessibilityElement()
        .accessibilityLabel("Seek")
        .accessibilityValue("\(ClockText.format(shown)) of \(ClockText.format(total))")
        .accessibilityAdjustableAction { direction in
            poke()
            switch direction {
            case .increment: model.skip(by: SkipRule.stepSeconds)
            case .decrement: model.skip(by: -SkipRule.stepSeconds)
            @unknown default: break
            }
        }
    }
}

/// A pill's label: the glyph alone on a phone held upright, words beside it
/// from wider.
private struct PillLabelStyle: LabelStyle {
    let words: Bool

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            configuration.icon
            if words { configuration.title }
        }
    }
}

extension View {
    /// The web's glass (white at 12 % over a blur), as a 44 pt pill.
    func glassPill() -> some View {
        frame(minHeight: 44)
            .background(Capsule().fill(Color.white.opacity(0.12)))
            .background(Capsule().fill(.ultraThinMaterial))
            .contentShape(Capsule())
    }

    /// The same glass, round.
    func glassCircle() -> some View {
        background(Circle().fill(Color.white.opacity(0.12)))
            .background(Circle().fill(.ultraThinMaterial))
    }
}

import AVFoundation
import ArcPlayback
import SwiftUI

/// A playing episode (spec FR-N3, FR-S11; M23 T6b): the picture, Arc's own
/// subtitles, the chrome, the notices and the end card, layered so that
/// **no subtitle is ever behind the control bar** while it shows:
///
/// - text cues are drawn by `SubtitleOverlay` above the picture and the
///   chrome, their
///   bottom stack lifted over the bar's measured top while the chrome shows;
/// - a burned-in picture is fitted into the area above the bar
///   (`PictureFit`) while the chrome shows, and returns to full size when it
///   hides — an animated change, a jump under Reduce Motion;
/// - the centre transport is placed by `TransportLayout`: on the picture,
///   clear of a burned-in picture's subtitle band (its bottom 22 %) and of
///   the cue stacks' reserved bands;
/// - the cue stacks keep out of the end card, the transport and the close
///   button (`CueLayout.frames`): the bottom stack goes beside or above
///   them, a sign stays at the top and steps aside;
/// - the end card is placed by `EndCardLayout` (one row in the top-trailing
///   area on a short screen; otherwise two rows above the bar, or at the
///   top where that would cover a burned-in line), and while it shows the
///   centre transport is hidden (`ChromeRule.transportShown`).
///
/// **The chrome** (the web's rules, `ChromeRule`): a tap on the picture
/// shows or hides it; it hides itself 1.5 s after the last thing the viewer
/// did, playing or paused alike (a pause brings it back, owner 2026-09-12),
/// unless a scrub, the end card, the progress warning, the speed menu or
/// VoiceOver holds it.
///
/// None of this writes anything; see `PlayerControls` for the one control
/// that does.
struct PlayerPlayingView: View {
    let model: PlayerModel
    /// The picture's player; nil in the DEBUG screenshot launch.
    let player: AVPlayer?
    let close: () -> Void

    @State private var chromeShown = true
    @State private var scrubbing = false
    @State private var scrubValue: Double = 0
    @State private var speedMenuOpen = false
    /// The bar's top edge in the player's space (0 until measured).
    @State private var barTop: CGFloat = 0
    /// The top bar's bottom edge in the player's space (0 until measured).
    @State private var topBarBottom: CGFloat = 0
    /// The close button's frame in the player's space (empty until measured).
    @State private var closeFrame: CGRect = .zero
    /// Bumped by everything the viewer does: the hide timer starts over.
    @State private var activity = 0
    @State private var frozen = false

    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var sizeClass

    init(model: PlayerModel, player: AVPlayer?, close: @escaping () -> Void) {
        self.model = model
        self.player = player
        self.close = close
        #if DEBUG
        if let variant = PreviewLaunch.playerVariant {
            _chromeShown = State(initialValue: !variant.chromeHidden)
            _speedMenuOpen = State(initialValue: variant.speedMenuOpen)
            _frozen = State(initialValue: true)
        }
        // A dev launch (`-arcDevAutoplaySeconds`) keeps the chrome up, so a
        // screenshot without a tap shows the picture fitted above the bar.
        if DevLaunch.autoplaySeconds != nil { _frozen = State(initialValue: true) }
        #endif
    }

    private var held: Bool {
        ChromeRule.held(
            scrubbing: scrubbing, endCard: model.endCardShown, progressWarning: model.progressWarning != nil,
            menuOpen: speedMenuOpen, voiceOver: voiceOver)
    }

    private var motion: Animation? { reduceMotion ? nil : .easeOut(duration: 0.2) }

    var body: some View {
        GeometryReader { proxy in
            let insets = proxy.safeAreaInsets
            let full = CGSize(
                width: proxy.size.width + insets.leading + insets.trailing,
                height: proxy.size.height + insets.top + insets.bottom)
            let clearance = barTop > 0 ? Double(full.height - barTop) : 0
            let reserved = CueLayout.reservedBottom(chromeShown: chromeShown, barClearance: clearance)
            let container = CueLayout.Container(
                width: full.width, height: full.height, safeTop: insets.top, safeBottom: insets.bottom,
                safeLeading: insets.leading, safeTrailing: insets.trailing)
            let fit = model.burnedIn
                ? PictureFit.fitAbove(
                    width: Double(full.width), height: Double(full.height), videoAspect: pictureAspect,
                    reservedBottom: reserved)
                : .identity
            let regular = PlayerControls.regular(sizeClass, width: full.width)
            let topBar = topBarBottom > 0
                ? Double(topBarBottom) : Double(insets.top) + (regular ? 28 + 48 : 16 + 44)
            let pictureRect = TransportLayout.pictureRect(
                width: Double(full.width), height: Double(full.height), videoAspect: pictureAspect, fit: fit)
            let cardPlacement = EndCardLayout.place(
                container: container, topBarBottom: topBar, barTop: Double(barTop), regular: regular,
                picture: pictureRect, burnedIn: model.burnedIn)
            let cardObstacles = model.endCard != nil ? [cardPlacement.rect] : []
            let transportShown = ChromeRule.transportShown(chromeShown: chromeShown, endCard: model.endCard != nil)
            let transportFrame = TransportLayout.place(TransportLayout.scene(
                container: container, topBarBottom: topBar,
                barTop: Double(barTop), regular: regular, picture: pictureRect,
                burnedIn: model.burnedIn, drawsCues: model.drawsCues, reservedBottom: reserved,
                obstacles: cardObstacles))
            ZStack {
                picture(full: full, fit: fit)
                    .contentShape(Rectangle())
                    .onTapGesture { tapPicture() }

                notices
                    .padding(.top, model.endCard != nil && cardPlacement.atTop
                        ? cardPlacement.rect.maxY + 8 : insets.top + (chromeShown ? 76 : 16))
                    .padding(.horizontal, max(16, insets.leading))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)

                PlayerControls(
                    model: model, shown: chromeShown, scrubbing: $scrubbing, scrubValue: $scrubValue,
                    speedMenuOpen: $speedMenuOpen, insets: insets, width: full.width,
                    poke: poke, close: close, barTop: { barTop = $0 }, topBarBottom: { topBarBottom = $0 },
                    closeFrame: { closeFrame = $0 }, transportFrame: transportFrame,
                    transportShown: transportShown)

                // Above the controls (they take no touches), and laid out
                // clear of the transport and the end card, so no line is
                // under either.
                if model.drawsCues {
                    SubtitleOverlay(
                        cues: model.cues, container: container, reservedBottom: reserved,
                        obstacles: cardObstacles
                            + (transportShown ? [transportFrame.rect] : [])
                            + (chromeShown ? [closeFrame].filter { !$0.isEmpty } : []))
                }

                if let card = model.endCard {
                    endCard(card, placement: cardPlacement)
                }
            }
            .frame(width: full.width, height: full.height)
            .coordinateSpace(.named(PlayerSpace.name))
            .animation(motion, value: chromeShown)
            .animation(motion, value: model.endCardShown)
            .animation(motion, value: speedMenuOpen)
            .ignoresSafeArea()
        }
        .task(id: HideKey(shown: chromeShown, held: held, playing: model.isPlaying, activity: activity)) {
            await hideLater()
        }
        .onChange(of: model.isPlaying) { was, now in
            // A pause is a sign of a person: the chrome comes back (and the
            // timer takes it away again if nothing else happens).
            if was, !now { chromeShown = true }
        }
    }

    // MARK: The picture

    @ViewBuilder
    private func picture(full: CGSize, fit: PictureFit) -> some View {
        Group {
            if let player {
                PlayerSurface(player: player)
            } else {
                #if DEBUG
                PreviewPicture(burnedIn: model.burnedIn)
                #else
                Color.black
                #endif
            }
        }
        .frame(width: full.width, height: full.height)
        .scaleEffect(fit.scale)
        .offset(y: fit.translateY)
        .animation(motion, value: fit)
        .background(Color.black)
        .accessibilityElement()
        .accessibilityLabel("\(model.title ?? "Episode"), \(model.episodeLabel ?? "")")
        .accessibilityHint(chromeShown ? "Hides the controls" : "Shows the controls")
        .accessibilityAddTraits(.isButton)
    }

    /// The picture's aspect, or 16:9 until the engine says.
    private var pictureAspect: Double {
        model.videoAspect.isFinite && model.videoAspect > 0 ? model.videoAspect : 16.0 / 9.0
    }

    // MARK: The end card

    private func endCard(_ card: EndCard, placement: EndCardLayout.Placement) -> some View {
        CountdownCard(
            card: card, style: placement.style, playNext: model.playNext, keepWatching: model.keepWatching,
            close: close)
            .frame(width: placement.rect.width, height: placement.rect.height)
            .position(x: placement.rect.midX, y: placement.rect.midY)
            .transition(.opacity)
    }

    // MARK: Notices

    @ViewBuilder private var notices: some View {
        VStack(spacing: ArcSpacing.xs) {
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
    }

    private func notice(_ text: String, dismiss: (() -> Void)?) -> some View {
        HStack(spacing: ArcSpacing.s) {
            Text(text)
                .font(ArcFont.ui(.subheadline))
                .foregroundStyle(ArcColor.soft)
            if let dismiss {
                Button("Dismiss", action: dismiss)
                    .font(ArcFont.ui(.subheadline, weight: .semibold))
                    .foregroundStyle(ArcColor.accentBright)
                    .frame(minHeight: ArcMetrics.minTouch)
            }
        }
        .padding(.horizontal, ArcSpacing.m)
        .padding(.vertical, ArcSpacing.xxs)
        .background(Capsule().fill(Color(hex: 0x111916, opacity: 0.78)))
        .overlay(Capsule().strokeBorder(ArcColor.hairlineStrong, lineWidth: ArcMetrics.hairline))
        .accessibilityElement(children: .combine)
    }

    // MARK: The chrome's timer

    private struct HideKey: Hashable {
        let shown: Bool
        let held: Bool
        let playing: Bool
        let activity: Int
    }

    private func poke() {
        activity &+= 1
        if !chromeShown { chromeShown = true }
    }

    private func tapPicture() {
        if speedMenuOpen {
            speedMenuOpen = false
            poke()
            return
        }
        chromeShown.toggle()
        if chromeShown { activity &+= 1 }
    }

    /// 1.5 s after the last thing that happened, unless something holds it.
    private func hideLater() async {
        guard chromeShown, !held, !frozen else { return }
        try? await Task.sleep(for: .seconds(ChromeRule.hideDelay))
        guard !Task.isCancelled, !held else { return }
        chromeShown = false
    }
}

import ArcPlayback
import ArcShared
import SwiftUI

/// The player's screen (spec FR-N3; `AppRoute.player`): full screen and
/// black, in portrait and landscape, with the temporary transport controls
/// of T6a (T6b replaces them).
///
/// Every route that opens the player lands here, and the screen's only call
/// on appearing is `PlayerModel.open()`, which reads `/play`: an episode the
/// server lacks shows the waiting view, and only its Fetch button demands
/// (FR-A14). Leaving the app pauses (FR-N3 item 6); closing sends the last
/// unsaved position.
struct PlayerScreen: View {
    let episodeID: Int
    let title: String?
    let number: Int?

    @Environment(\.services) private var services
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var bundle: PlayerBundle?
    #if DEBUG
    @State private var devStopArmed = false
    #endif

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let bundle {
                PlayerContent(model: bundle.model, bundle: bundle, close: close)
            } else if services?.playerSource == nil {
                Text("The player needs a signed-in server.")
                    .font(ArcFont.ui(.callout))
                    .foregroundStyle(ArcColor.soft)
            } else {
                ProgressView().tint(ArcColor.text)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .navigationBarBackButtonHidden()
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .onAppear {
            guard bundle == nil, let made = services?.makePlayer(episodeID: episodeID, title: title, number: number)
            else { return }
            bundle = made
            // Reads `/play` once (`open` ignores a second call): never a demand.
            Task { await made.model.open() }
        }
        .onDisappear {
            bundle?.model.close()
        }
        .onChange(of: scenePhase) { old, new in
            guard let model = bundle?.model else { return }
            if new == .background {
                model.enterBackground()
            } else if new == .active, old == .background {
                Task { await model.enterForeground() }
            }
        }
        #if DEBUG
        .onChange(of: bundle?.model.isPlaying == true) { _, playing in
            armDevStop(playing: playing)
        }
        #endif
    }

    private func close() {
        bundle?.model.close()
        dismiss()
    }

    #if DEBUG
    /// `-arcDevAutoplaySeconds <n>` (dev-gated): closes the player n seconds
    /// after playback first starts, so a simulator look needs no tap.
    private func armDevStop(playing: Bool) {
        guard playing, !devStopArmed, let seconds = DevLaunch.autoplaySeconds else { return }
        devStopArmed = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            close()
        }
    }
    #endif
}

/// What the screen shows for each phase of the model.
private struct PlayerContent: View {
    let model: PlayerModel
    let bundle: PlayerBundle
    let close: () -> Void

    var body: some View {
        ZStack(alignment: .topLeading) {
            switch model.phase {
            case .loading:
                ProgressView().tint(ArcColor.text)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .playing:
                PlayerPlayingView(model: model, player: bundle.engine.player, close: close)
            case .waiting:
                if let waiting = model.waiting {
                    PlayerWaitingView(model: model, waiting: waiting, close: close)
                }
            case .refused(let notice):
                PlayerMessageView(
                    title: PendingRules.cannotFetchTitle, message: notice.message, retry: nil, close: close)
            case .notFound:
                PlayerMessageView(
                    title: PendingRules.notReadyTitle, message: PendingRules.notReadyBody,
                    retry: { Task { await model.retry() } }, close: close)
            case .offlineOnly:
                PlayerMessageView(
                    title: PendingRules.offlineOnlyTitle, message: PendingRules.offlineOnlyBody, retry: nil, close: close)
            case .failed(let message):
                PlayerMessageView(
                    title: PendingRules.loadFailedTitle, message: message,
                    retry: { Task { await model.retry() } }, close: close)
            case .closed:
                Color.black
            }
            if model.phase != .playing {
                PlayerCloseButton(action: close)
                    .padding(ArcSpacing.m)
            }
        }
    }
}

/// The round ✕ in the top corner.
struct PlayerCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(ArcColor.text)
                .frame(width: ArcMetrics.minTouch, height: ArcMetrics.minTouch)
                .background(Circle().fill(Color.black.opacity(0.45)))
                .contentShape(Circle())
        }
        .accessibilityLabel("Close player")
        .accessibilityIdentifier("player-close")
    }
}

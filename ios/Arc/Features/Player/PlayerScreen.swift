import ArcPlayback
import ArcShared
import SwiftUI
import UIKit
#if DEBUG
import os
#endif

/// The player's screen (spec FR-N3; `AppRoute.player`): full screen and
/// black, in portrait and landscape, with Arc's own chrome (T6b).
///
/// Every route that opens the player lands here, and the screen's only call
/// on appearing is `PlayerModel.open()`, which reads `/play`. An episode the
/// server lacks shows the waiting view; it is demanded once if the route was
/// a Play press (`opened: .playPress`), and otherwise only by the waiting
/// view's Fetch button (FR-A14, FR-N3 item 5). Leaving the app pauses
/// (FR-N3 item 6); closing sends the last unsaved position.
///
/// **Moving on.** When the player hands over a next episode (the countdown,
/// or the end card's button), the screen waits for the finished player's
/// last report to be answered, then builds the next player **as a link** —
/// never a Play press, so it can never demand (FR-N3 items 4 and 5) — in
/// place, with no push.
///
/// **Disappearing without a pop.** Anything that takes the screen away
/// while it stays on the navigation stack (on the iPad, a sidebar tab;
/// anything pushed over it) closes the player as leaving does — the last
/// position goes out, the stream is let go. Coming back rebuilds a fresh
/// player for the same episode, as a link: never a dead screen, and never a
/// second demand.
struct PlayerScreen: View {
    let episodeID: Int
    let title: String?
    let number: Int?
    let opened: AppRoute.PlayerOrigin

    @Environment(\.services) private var services
    @Environment(\.accountID) private var accountID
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
                    // A new player (the next episode, a rebuild) starts with
                    // fresh chrome.
                    .id(ObjectIdentifier(bundle.model))
            } else if services?.canPlay != true {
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
            #if DEBUG
            if PreviewLaunch.landscape,
               let scene = UIApplication.shared.connectedScenes.first(where: { $0 is UIWindowScene }) as? UIWindowScene {
                scene.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight))
            }
            #endif
            if let existing = bundle {
                // Back after a disappearance that closed it: a new player
                // for the same episode, as a link.
                guard existing.model.phase == .closed, existing.model.nextPlayer == nil else { return }
                rebuild(existing.model)
                return
            }
            guard let made = services?.makePlayer(
                episodeID: episodeID, title: title, number: number, opened: opened, userID: accountID)
            else { return }
            bundle = made
            // Reads `/play` once (`open` ignores a second call); only a Play
            // press's route may demand on its answer.
            Task { await made.model.open() }
        }
        .onDisappear {
            bundle?.model.close()
        }
        .onChange(of: bundle?.model.nextPlayer) { _, next in
            guard let next, let finished = bundle?.model else { return }
            moveOn(from: finished, to: next)
        }
        // The model decides what a change means (the return passes through
        // inactive, so it tracks the trip to the background itself).
        .onChange(of: scenePhase) { old, new in
            guard let model = bundle?.model else { return }
            let from = Self.activity(old), to = Self.activity(new)
            Task { await model.activityChanged(from: from, to: to) }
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

    /// The next episode, once the finished player's reports are answered:
    /// built as a link (`next.opened` is always `.link`), so it reads
    /// `/play` and never demands.
    private func moveOn(from finished: PlayerModel, to next: PlayerModel.NextPlayer) {
        Task { @MainActor in
            await finished.drained()
            guard bundle?.model === finished,
                  let made = services?.makePlayer(
                    episodeID: next.episodeID, title: next.title, number: next.number, opened: .link, userID: accountID)
            else { return }
            bundle = made
            await made.model.open()
        }
    }

    /// The same episode again after the screen came back, as a link.
    private func rebuild(_ closed: PlayerModel) {
        guard let made = services?.makePlayer(
            episodeID: closed.episodeID, title: closed.title, number: nil, opened: .link, userID: accountID)
        else { return }
        bundle = made
        Task { await made.model.open() }
    }

    private static func activity(_ phase: ScenePhase) -> PlayerModel.Activity {
        switch phase {
        case .active: .active
        case .background: .background
        default: .inactive
        }
    }

    #if DEBUG
    /// `-arcDevAutoplaySeconds <n>` (dev-gated): closes the player n seconds
    /// after playback first starts, so a simulator look needs no tap. Such a
    /// launch's players are read-only (`DevLaunch.playerIsReadOnly`), so the
    /// automatic close sends nothing.
    private func armDevStop(playing: Bool) {
        guard playing, !devStopArmed, let seconds = DevLaunch.autoplaySeconds else { return }
        devStopArmed = true
        if let model = bundle?.model {
            // The real look's evidence: where playback began, against the
            // server's resume position.
            Logger(subsystem: "dev.atomworks.arc", category: "player").notice(
                "dev launch: playback began at \(model.position, privacy: .public) s; opened at \(model.resumedAt ?? -1, privacy: .public) s; picture fitted above the bar: \(model.burnedIn, privacy: .public)")
        }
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
                PlayerPlayingView(model: model, player: bundle.player, close: close)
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

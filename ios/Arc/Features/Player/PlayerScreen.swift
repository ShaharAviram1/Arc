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
/// A thin view over `PlayerSession` (ArcPlayback), which decides when a
/// player is built, opened, hidden, shown, advanced and ended, and is
/// tested there. The view reports four things: appearing, disappearing,
/// the scene's activity, and its dismissals (the ✕, Back to the show, and
/// — through the session's teardown — a pop).
///
/// Players are built only through the session's factory below, and only
/// through `AppServices.makePlayer` (which, in a DEBUG dev launch, builds
/// read-only players): the route's own player with the route's origin
/// (only a Play press may demand, FR-N3 item 5), every other one — the
/// next episode — as a link, which reads `/play` and never demands.
///
/// **Disappearing without a pop** (an iPad sidebar tab, anything pushed
/// over it) hides the player: paused, the last position out, no countdown,
/// no polling; coming back shows it again. Both happen synchronously in the
/// session's call, so these handlers may land in any order. A next episode
/// tapped while the screen was away is built when it is back (an automatic
/// one never is), and nothing is ever built after the screen was dismissed.
struct PlayerScreen: View {
    let episodeID: Int
    let title: String?
    let number: Int?
    let opened: AppRoute.PlayerOrigin

    @Environment(\.services) private var services
    @Environment(\.accountID) private var accountID
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var session: PlayerSession<PlayerBundle>?
    #if DEBUG
    @State private var devStopArmed = false
    #endif

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let bundle = session?.current {
                PlayerContent(model: bundle.model, bundle: bundle, close: close)
                    // A new player (the next episode) starts with fresh chrome.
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
            if session == nil { session = makeSession() }
            session?.appear()
        }
        .onDisappear {
            session?.disappear()
        }
        .onChange(of: scenePhase) { old, new in
            session?.activityChanged(from: Self.activity(old), to: Self.activity(new))
        }
        #if DEBUG
        .onChange(of: session?.current?.model.isPlaying == true) { _, playing in
            armDevStop(playing: playing)
        }
        #endif
    }

    /// A dismissal: the session ends (the player closes, nothing is built
    /// again), then the screen goes.
    private func close() {
        session?.end()
        dismiss()
    }

    /// The session over this route, building through the app's services.
    private func makeSession() -> PlayerSession<PlayerBundle>? {
        guard let services, services.canPlay else { return nil }
        let episodeID = episodeID, title = title, number = number, opened = opened, accountID = accountID
        return PlayerSession(activity: Self.activity(scenePhase)) { build in
            switch build {
            case .route:
                services.makePlayer(episodeID: episodeID, title: title, number: number, opened: opened, userID: accountID)
            case .link(let id, let name, let n):
                services.makePlayer(episodeID: id, title: name, number: n, opened: .link, userID: accountID)
            }
        }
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
        if let model = session?.current?.model {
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

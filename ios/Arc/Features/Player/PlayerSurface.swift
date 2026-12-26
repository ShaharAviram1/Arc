import AVFoundation
import SwiftUI
import UIKit

/// The picture: an `AVPlayerLayer` showing `player`, aspect-fit on black
/// (architecture §3 "iOS client (M23)", Player: AVPlayer + AVPlayerLayer,
/// no `AVPlayerViewController`, whose controls would sit over the subtitles).
struct PlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> PlayerLayerView {
        let view = PlayerLayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        view.isAccessibilityElement = false
        return view
    }

    func updateUIView(_ view: PlayerLayerView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
    }

    static func dismantleUIView(_ view: PlayerLayerView, coordinator: ()) {
        view.playerLayer.player = nil
    }
}

/// A view whose backing layer is the `AVPlayerLayer`, so it resizes with the
/// view (rotation, split view) without layout code.
final class PlayerLayerView: UIView {
    override static var layerClass: AnyClass { AVPlayerLayer.self }

    var playerLayer: AVPlayerLayer {
        // The layer class above makes this cast always succeed.
        layer as! AVPlayerLayer
    }
}

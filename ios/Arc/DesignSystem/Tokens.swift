import SwiftUI

// Arc's M22 design tokens restated in Swift (client/src/index.css; architecture
// §3 "Client shell and design tokens (M22)"). Dark only, as the web is: the
// app sets `.preferredColorScheme(.dark)` at its root.

/// The palette. Names match the web's `--arc-*` tokens.
enum ArcColor {
    // Ground and surfaces
    static let ground = Color(hex: 0x0A0F0D)
    static let surface = Color(hex: 0x111916)
    static let raised = Color(hex: 0x17211D)
    /// A glass control (a secondary pill, a chip): white at 9 %.
    static let glassRaised = Color.white.opacity(0.09)

    // Hairlines
    static let hairline = Color.white.opacity(0.07)
    static let hairlineStrong = Color.white.opacity(0.12)

    // Text
    static let text = Color(hex: 0xE8EEEB)
    static let soft = Color(hex: 0xC9D3CE)
    static let muted = Color(hex: 0x9BA8A2)

    // The accent: primary actions, links, focus, progress.
    static let accent = Color(hex: 0x2FD6C3)
    static let accentBright = Color(hex: 0x7FEADD)
    static let onAccent = Color(hex: 0x06211E)
    static let deep = Color(hex: 0x0B6E6E)
    static let accentWash = Color(hex: 0x2FD6C3).opacity(0.16)

    // Amber: arriving, airing.
    static let amber = Color(hex: 0xF5C451)
    static let amberWash = Color(hex: 0xF5C451).opacity(0.16)

    // Status
    static let ok = Color(hex: 0x5FD39A)
    static let warn = Color(hex: 0xFFC65C)
    static let error = Color(hex: 0xFF8A80)
}

/// Corner radii; each names the thing it belongs to, as on the web.
enum ArcRadius {
    static let hero: CGFloat = 20
    static let tile: CGFloat = 18
    static let card: CGFloat = 16
    static let row: CGFloat = 14
    static let art: CGFloat = 12
    static let nav: CGFloat = 10
    static let still: CGFloat = 9
    static let thumb: CGFloat = 6
    /// The Sign in card (the web's auth card, 24 px).
    static let sheet: CGFloat = 24
}

/// Spacing steps (the web's Tailwind 4-pt scale, the steps Arc uses).
enum ArcSpacing {
    static let xxs: CGFloat = 4
    static let xs: CGFloat = 8
    static let s: CGFloat = 12
    static let m: CGFloat = 16
    static let l: CGFloat = 20
    static let xl: CGFloat = 28
    static let xxl: CGFloat = 40
}

/// The smallest touch target (Apple's 44 pt).
enum ArcMetrics {
    static let minTouch: CGFloat = 44
    /// Readable width for forms and sheets on a wide iPad.
    static let formWidth: CGFloat = 440
    /// A hairline, as on the web (0.5 px there; one pixel on any screen here).
    static let hairline: CGFloat = 0.5
}

/// Type. Text styles only, so Dynamic Type scales everything; headings use
/// the display treatment (the web's Sora: semibold, tighter tracking), body
/// text the interface treatment (the web's Inter). The webfonts are not
/// bundled yet, so both map onto the system face: swapping them in later
/// changes only this enum.
enum ArcFont {
    static func display(_ style: Font.TextStyle) -> Font {
        .system(style, design: .default, weight: .semibold)
    }

    static func ui(_ style: Font.TextStyle, weight: Font.Weight = .regular) -> Font {
        .system(style, design: .default, weight: weight)
    }
}

extension Color {
    /// A colour from `0xRRGGBB`, in sRGB.
    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}

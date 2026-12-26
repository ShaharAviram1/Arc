import CoreGraphics
import Foundation
import Testing
@testable import ArcPlayback

// No control over a subtitle (FR-S11, the owner's standing rule; M23 T6b
// layout fixes): the centre transport stays out of a burned-in picture's
// subtitle band and out of the cue stacks' reserved bands, and the cue
// stacks stay out of the bar and the end card. Each case below builds the
// player's geometry the way `PlayerPlayingView` and `PlayerControls` do.

/// A screen the player fills, with its safe areas, and whether the chrome
/// uses its regular (iPad / large-phone-landscape) sizes.
private struct Screen: CustomStringConvertible, Sendable {
    let name: String
    let width: Double
    let height: Double
    let safeTop: Double
    let safeBottom: Double
    let safeSide: Double
    let regular: Bool

    var description: String { name }

    var container: CueLayout.Container {
        CueLayout.Container(
            width: width, height: height, safeTop: safeTop, safeBottom: safeBottom,
            safeLeading: safeSide, safeTrailing: safeSide)
    }

    /// `PlayerControls`: the edge padding, the bottom block (scrubber row,
    /// spacing, pill row) and the top bar's button.
    var edge: Double { regular ? 28 : 16 }
    var barTop: Double { height - edge - safeBottom - (44 + (regular ? 14 : 12) + 44) }
    var topBarBottom: Double { safeTop + edge + (regular ? 48 : 44) }
    var metrics: TransportLayout.Metrics { regular ? .regular : .compact }
    var bar: CGRect { CGRect(x: 0, y: barTop, width: width, height: height - barTop) }
    /// The top bar's close button.
    var closeButton: CGRect {
        let side = regular ? 48.0 : 44.0
        return CGRect(x: max(edge, safeSide), y: safeTop + edge, width: side, height: side)
    }

    /// `PlayerPlayingView.endCard`, placed by `EndCardLayout` over the
    /// picture as drawn.
    func card(picture: CGRect, burnedIn: Bool) -> EndCardLayout.Placement {
        EndCardLayout.place(
            container: container, topBarBottom: topBarBottom, barTop: barTop, regular: regular,
            picture: picture, burnedIn: burnedIn)
    }
}

private let screens: [Screen] = [
    Screen(name: "iPhone landscape 874×402", width: 874, height: 402, safeTop: 0, safeBottom: 21, safeSide: 62, regular: false),
    Screen(name: "iPhone landscape 932×430", width: 932, height: 430, safeTop: 0, safeBottom: 21, safeSide: 62, regular: true),
    Screen(name: "iPhone portrait 402×874", width: 402, height: 874, safeTop: 62, safeBottom: 34, safeSide: 0, regular: false),
    Screen(name: "iPad portrait 834×1210", width: 834, height: 1210, safeTop: 24, safeBottom: 20, safeSide: 0, regular: true),
    Screen(name: "iPad landscape 1210×834", width: 1210, height: 834, safeTop: 24, safeBottom: 20, safeSide: 0, regular: true),
]

private let aspects: [Double] = [16.0 / 9.0, 4.0 / 3.0]

/// The cue sets the screenshots use: one line, two cues, one cue of two
/// lines, and a sign at the top with a line at the bottom.
private let cueSets: [[(top: Bool, text: String)]] = [
    [(false, "Wait — you can see them too?")],
    [(false, "— Are you two done arguing?"), (false, "— We haven't even started!")],
    [(false, "I said I'd come back for you,\nand I did.")],
    [(true, "KAME HOUSE — NO VISITORS"), (false, "Don't tell me this place is haunted too.")],
    [(true, "THE OCCULT RESEARCH CLUB — MEMBERS ONLY, THIS MEANS YOU"), (false, "Fine.")],
]

/// A cue's height at a width, as `CueView` draws it: the text wraps at
/// about half an em a character, each line 1.19 em tall with 0.12 em
/// between lines, inside 0.35 em side padding and 0.05 em top and bottom.
private func cueHeight(_ text: String, width: Double, font: Double) -> Double {
    let usable = max(width - 0.7 * font, font)
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { total, part in
        total + max(1, Int((Double(part.count) * 0.52 * font / usable).rounded(.up)))
    }
    let n = Double(lines)
    return n * 1.19 * font + (n - 1) * 0.12 * font + 0.1 * font
}

private func overlaps(_ a: CGRect, _ b: CGRect) -> Bool {
    a.minX < b.maxX - 1e-9 && b.minX < a.maxX - 1e-9 && a.minY < b.maxY - 1e-9 && b.minY < a.maxY - 1e-9
}

/// The player's geometry with the chrome showing, built as the view builds it.
private struct Built {
    let transport: TransportLayout.Frame
    let picture: CGRect
    let cueFrames: [CGRect]
    let card: CGRect
    let transportShown: Bool
    let style: EndCardLayout.Style
}

private func build(_ screen: Screen, aspect: Double, burnedIn: Bool, cues: [(top: Bool, text: String)], card: Bool) -> Built {
    let container = screen.container
    let reserved = CueLayout.reservedBottom(chromeShown: true, barClearance: screen.height - screen.barTop)
    let fit = burnedIn
        ? PictureFit.fitAbove(width: screen.width, height: screen.height, videoAspect: aspect, reservedBottom: reserved)
        : .identity
    let picture = TransportLayout.pictureRect(width: screen.width, height: screen.height, videoAspect: aspect, fit: fit)
    let placement = screen.card(picture: picture, burnedIn: burnedIn)
    let cardObstacles = card ? [placement.rect] : []
    let drawsCues = !burnedIn
    let scene = TransportLayout.Scene(
        container: container, topBarBottom: screen.topBarBottom, barTop: screen.barTop, metrics: screen.metrics,
        picture: picture, burnedIn: burnedIn,
        topCueBand: drawsCues ? CueLayout.topBand(in: container) : nil,
        bottomCueBand: drawsCues
            ? CueLayout.bottomBand(in: container, reservedBottom: reserved, obstacles: cardObstacles) : nil)
    let transport = TransportLayout.place(scene)
    let font = CueLayout.fontSize(container)
    let frames = CueLayout.frames(
        tops: cues.map(\.top), measure: { cueHeight(cues[$0].text, width: $1, font: font) },
        in: container, reservedBottom: reserved,
        obstacles: cardObstacles + (ChromeRule.transportShown(chromeShown: true, endCard: card) ? [transport.rect] : [])
            + [screen.closeButton])
    return Built(transport: transport, picture: picture, cueFrames: frames, card: placement.rect,
                 transportShown: ChromeRule.transportShown(chromeShown: true, endCard: card), style: placement.style)
}

@Suite("The chrome never covers a subtitle (FR-S11)")
struct ChromeLayoutTests {
    @Test(arguments: screens)
    fileprivate func theTransportStaysOutOfTheBurnedInBand(_ screen: Screen) {
        for aspect in aspects {
            let built = build(screen, aspect: aspect, burnedIn: true, cues: [], card: false)
            let band = TransportLayout.burnedBand(built.picture)
            let rect = built.transport.rect
            #expect(!overlaps(rect, band), "\(screen) aspect \(aspect): transport \(rect) over the band \(band)")
            #expect(rect.minY >= screen.topBarBottom, "\(screen): transport under the top bar")
            #expect(rect.maxY <= screen.barTop, "\(screen): transport over the bar")
            #expect(built.transport.metrics.play >= 44 && built.transport.metrics.round >= 44, "\(screen)")
        }
    }

    @Test(arguments: screens)
    fileprivate func theTransportAndTheCuesNeverMeet(_ screen: Screen) {
        for aspect in aspects {
            for cues in cueSets {
                let built = build(screen, aspect: aspect, burnedIn: false, cues: cues, card: false)
                let rect = built.transport.rect
                for frame in built.cueFrames {
                    #expect(!overlaps(rect, frame), "\(screen) \(cues.map(\.text)): transport \(rect) over a cue \(frame)")
                }
                // Lines in the reserved band (one or two at the bottom, one
                // sign) never move the transport: it clears the band itself.
                let container = screen.container
                let reserved = CueLayout.reservedBottom(chromeShown: true, barClearance: screen.height - screen.barTop)
                let band = CueLayout.bottomBand(in: container, reservedBottom: reserved, obstacles: [])
                #expect(rect.maxY <= band.minY, "\(screen): transport in the bottom cue band")
                #expect(rect.minY >= CueLayout.topBand(in: container).maxY, "\(screen): transport in the sign band")
                #expect(built.transport.metrics.play >= 44 && built.transport.metrics.round >= 44, "\(screen)")
            }
        }
    }

    @Test(arguments: screens)
    fileprivate func theCuesStayOutOfTheBarAndTheCardAndOnTheSafeScreen(_ screen: Screen) {
        let container = screen.container
        for card in [false, true] {
            for cues in cueSets {
                let built = build(screen, aspect: 16.0 / 9.0, burnedIn: false, cues: cues, card: card)
                for frame in built.cueFrames {
                    let label = "\(screen) card \(card) \(cues.map(\.text)): cue \(frame)"
                    #expect(!overlaps(frame, screen.bar), "\(label) over the bar")
                    if card { #expect(!overlaps(frame, built.card), "\(label) under the card \(built.card)") }
                    if built.transportShown {
                        #expect(!overlaps(frame, built.transport.rect), "\(label) over the transport")
                    }
                    #expect(!overlaps(frame, screen.closeButton), "\(label) under the close button")
                    #expect(frame.minX >= container.safeLeading - 1e-9, "\(label) left of the safe area")
                    #expect(frame.maxX <= container.width - container.safeTrailing + 1e-9, "\(label) right of the safe area")
                    #expect(frame.minY >= container.safeTop - 1e-9, "\(label) above the safe area")
                    #expect(frame.maxY <= container.height - container.safeBottom + 1e-9, "\(label) below the safe area")
                    #expect(frame.width > 0 && frame.height > 0, "\(label) empty")
                }
                // A sign stays at the top: its line never moves.
                if let index = cues.firstIndex(where: \.top) {
                    let y = CueLayout.restFraction * screen.height + screen.safeTop
                    #expect(abs(built.cueFrames[index].minY - y) < 1e-6, "\(screen): the sign moved")
                }
            }
        }
    }

    /// L1: the end card never covers a burned-in line, nor a cue, and
    /// stays between the top bar and the bar, inside the safe area.
    @Test(arguments: screens)
    fileprivate func theEndCardStaysOutOfTheBurnedInBand(_ screen: Screen) {
        for aspect in aspects {
            let built = build(screen, aspect: aspect, burnedIn: true, cues: [], card: true)
            let band = TransportLayout.burnedBand(built.picture)
            let card = built.card
            #expect(!overlaps(card, band), "\(screen) aspect \(aspect): card \(card) over the band \(band)")
            #expect(card.minY >= screen.topBarBottom - 1e-9, "\(screen): card under the top bar")
            #expect(card.maxY <= screen.barTop - 1e-9, "\(screen): card over the bar")
            #expect(card.minX >= screen.safeSide - 1e-9 && card.maxX <= screen.width - screen.safeSide + 1e-9, "\(screen)")
            #expect(!overlaps(card, screen.closeButton), "\(screen): card over the close button")
            #expect(!built.transportShown, "\(screen): the transport shows under the card")
            // Short screens get the one-row card: its 44 pt row inside 12 pt padding.
            #expect(built.style == (screen.height < EndCardLayout.shortHeight ? .row : .stacked), "\(screen)")
            #expect(card.height >= 44 + 24, "\(screen)")
        }
        // With text cues too: no cue under the card, the card off the band's
        // place in every aspect (checked above), the transport hidden.
        for cues in cueSets {
            let built = build(screen, aspect: 16.0 / 9.0, burnedIn: false, cues: cues, card: true)
            for frame in built.cueFrames {
                #expect(!overlaps(frame, built.card), "\(screen) \(cues.map(\.text)): cue \(frame) under the card \(built.card)")
            }
        }
    }

    @Test func theTransportHidesWhileTheEndCardShows() {
        #expect(ChromeRule.transportShown(chromeShown: true, endCard: false))
        #expect(!ChromeRule.transportShown(chromeShown: true, endCard: true))
        #expect(!ChromeRule.transportShown(chromeShown: false, endCard: false))
    }

    @Test func theBurnedInBandIsTheBottom22PercentOfThePicture() {
        let band = TransportLayout.burnedBand(CGRect(x: 10, y: 0, width: 300, height: 200))
        #expect(abs(band.minY - 156) < 1e-9)
        #expect(abs(band.height - 44) < 1e-9)
        #expect(band.minX == 10 && band.width == 300)
    }

    @Test func aTallPictureCentresTheTransportInThePictureAsBefore() {
        // iPad portrait, a 16:9 picture in the middle with no fit: the
        // transport is centred between the picture's top and its band (less
        // the gap it keeps).
        let screen = screens[3]
        let built = build(screen, aspect: 16.0 / 9.0, burnedIn: true, cues: [], card: false)
        let band = TransportLayout.burnedBand(built.picture)
        let room = (built.picture.minY, band.minY - TransportLayout.gap)
        #expect(abs(built.transport.rect.midY - (room.0 + room.1) / 2) < 1e-6)
        #expect(built.transport.metrics == .regular)
    }

    @Test func aScreenTooShortForTheFullTransportShrinksItButNotBelow44() {
        // An iPhone SE held sideways, with a burned-in picture.
        let screen = Screen(name: "iPhone SE landscape", width: 667, height: 375, safeTop: 0, safeBottom: 0, safeSide: 0, regular: false)
        let reserved = CueLayout.reservedBottom(chromeShown: true, barClearance: screen.height - screen.barTop)
        let fit = PictureFit.fitAbove(width: 667, height: 375, videoAspect: 16.0 / 9.0, reservedBottom: reserved)
        let picture = TransportLayout.pictureRect(width: 667, height: 375, videoAspect: 16.0 / 9.0, fit: fit)
        // A band reaching up nearly to the top bar leaves 50 pt.
        let squeezed = CGRect(x: 0, y: 0, width: 667, height: screen.topBarBottom + 2 * TransportLayout.gap + 50)
        let frame = TransportLayout.place(TransportLayout.Scene(
            container: screen.container, topBarBottom: screen.topBarBottom, barTop: screen.barTop,
            metrics: .compact, picture: picture, burnedIn: false, topCueBand: nil,
            bottomCueBand: CGRect(x: 0, y: squeezed.maxY, width: 667, height: 30)))
        #expect(frame.metrics.play == 50)
        #expect(frame.metrics.round == 50)
        #expect(frame.rect.height == 50)
        #expect(frame.rect.minY >= screen.topBarBottom + TransportLayout.gap - 1e-9)
        #expect(frame.rect.maxY <= squeezed.maxY - TransportLayout.gap + 1e-9)

        // No room even for 44: still 44, at the top of the room.
        let none = TransportLayout.place(TransportLayout.Scene(
            container: screen.container, topBarBottom: screen.topBarBottom, barTop: screen.barTop,
            metrics: .compact, picture: picture, burnedIn: false, topCueBand: nil,
            bottomCueBand: CGRect(x: 0, y: screen.topBarBottom + 20, width: 667, height: 30)))
        #expect(none.metrics.play == 44 && none.metrics.round == 44)
        #expect(abs(none.rect.minY - (screen.topBarBottom + TransportLayout.gap)) < 1e-9)
    }
}

@Suite("CueLayout around obstacles (FR-S11)")
struct CueObstacleTests {
    let phone = CueLayout.Container(width: 874, height: 402, safeTop: 0, safeBottom: 21, safeLeading: 62, safeTrailing: 62)
    let upright = CueLayout.Container(width: 402, height: 874, safeTop: 62, safeBottom: 34)

    @Test func theColumnStaysInsideTheSafeArea() {
        let (minX, maxX) = CueLayout.column(phone)
        #expect(minX == 62)
        #expect(maxX == 874 - 62)
        let pad = CueLayout.Container(width: 834, height: 1210)
        #expect(CueLayout.column(pad).minX == 0.05 * 834)
    }

    @Test func noObstacleIsTheOldPlacement() {
        let tops = [true, false, false]
        let heights = [24.0, 24, 24]
        let frames = CueLayout.frames(
            tops: tops, measure: { i, _ in heights[i] }, in: upright, reservedBottom: 160, obstacles: [])
        let ys = CueLayout.place(Array(zip(tops, heights)).map { (top: $0.0, height: $0.1) }, in: upright, reservedBottom: 160)
        #expect(frames.map { Double($0.minY) } == ys)
    }

    @Test func aFullWidthCardLiftsTheBottomStackAboveIt() {
        let card = CGRect(x: 12, y: 470, width: 378, height: 240)
        let frames = CueLayout.frames(
            tops: [false], measure: { _, _ in 24 }, in: upright, reservedBottom: 162, obstacles: [card])
        #expect(abs(frames[0].maxY - (470 - CueLayout.barGap)) < 1e-9)
        #expect(abs(frames[0].width - (CueLayout.column(upright).maxX - CueLayout.column(upright).minX)) < 1e-9, "\(frames[0])")
    }

    @Test func aCardReachingTheTopPutsTheBottomStackBesideIt() {
        // iPhone landscape: the card is 416 wide on the right, nearly as
        // tall as the room above the bar; no lift could clear it.
        let card = CGRect(x: 396, y: 29, width: 416, height: 220)
        let frames = CueLayout.frames(
            tops: [false], measure: { _, width in width < 400 ? 48 : 24 }, in: phone, reservedBottom: 149,
            obstacles: [card])
        #expect(frames[0].minX == 62)
        #expect(abs(frames[0].maxX - (396 - CueLayout.barGap)) < 1e-9)
        // Re-measured at the narrower width, still sitting on the bar's line.
        #expect(frames[0].height == 48)
        #expect(abs(frames[0].maxY - (402 - 149)) < 1e-9)
    }

    @Test func aWideRoomBesideTheCardIsPreferredToALift() {
        // iPad landscape: 690 pt free on the left is more than half the column.
        let pad = CueLayout.Container(width: 1210, height: 834, safeTop: 24, safeBottom: 20)
        let card = CGRect(x: 766, y: 444, width: 416, height: 224)
        let frames = CueLayout.frames(
            tops: [false], measure: { _, _ in 40 }, in: pad, reservedBottom: 162, obstacles: [card])
        #expect(abs(frames[0].maxY - (834 - 162)) < 1e-9)
        #expect(frames[0].maxX <= 766 - CueLayout.barGap + 1e-9)
    }

    @Test func aSignStaysAtTheTopAndStepsAsideFromAnObstacle() {
        let card = CGRect(x: 396, y: 10, width: 416, height: 220)
        let frames = CueLayout.frames(
            tops: [true], measure: { _, _ in 24 }, in: phone, reservedBottom: 149, obstacles: [card])
        #expect(abs(frames[0].minY - CueLayout.restFraction * 402) < 1e-9)
        #expect(frames[0].maxX <= 396 - CueLayout.barGap + 1e-9)
    }

    @Test func theBottomBandReservesTwoLinesOnTheStacksFloor() {
        let band = CueLayout.bottomBand(in: upright, reservedBottom: 162, obstacles: [])
        #expect(abs(band.maxY - (874 - 162)) < 1e-9)
        #expect(abs(band.height - CueLayout.reservedHeight(lines: 2, in: upright)) < 1e-9)
        // Two real lines fit inside it.
        let font = CueLayout.fontSize(upright)
        #expect(cueHeight("a\nb", width: 300, font: font) <= band.height)
        #expect(2 * cueHeight("a", width: 300, font: font) + CueLayout.stackGap(upright) <= band.height)
        // A card lifts the band with the stack.
        let card = CGRect(x: 12, y: 470, width: 378, height: 240)
        let lifted = CueLayout.bottomBand(in: upright, reservedBottom: 162, obstacles: [card])
        #expect(abs(lifted.maxY - (470 - CueLayout.barGap)) < 1e-9)
    }
}

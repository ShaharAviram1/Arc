import CoreMedia
import Foundation
import Testing
@testable import ArcPlayback

// The chrome's pure rules (M23 T6b). Ported web cases are named per group.

private let wide = 16.0 / 9.0

/// The picture's top and bottom edges after the fit, in container points.
private func edges(width: Double, height: Double, aspect: Double, reserve: Double) -> (fit: PictureFit, top: Double, bottom: Double) {
    let fit = PictureFit.fitAbove(width: width, height: height, videoAspect: aspect, reservedBottom: reserve)
    let picture = min(height, width / aspect)
    let centre = height / 2 + fit.translateY
    return (fit, centre - fit.scale * picture / 2, centre + fit.scale * picture / 2)
}

private func close(_ a: Double, _ b: Double, _ tolerance: Double = 1e-6) -> Bool { abs(a - b) <= tolerance }

// Translated from client/src/player/pictureFit.test.ts. Not ported:
// 'writes the transform as translate then scale' (the CSS string; the app
// applies the two numbers as a scale effect about the centre and an offset).
@Suite("PictureFit.fitAbove (FR-S11 burned-in subtitles)")
struct PictureFitTests {
    @Test func isTheIdentityWhenTheLetterboxUnderThePictureAlreadyClearsTheBar() {
        // A 16:9 picture on a 4:3 iPad: 1024×576 in 1024×768 leaves a 96 pt band.
        #expect(PictureFit.fitAbove(width: 1024, height: 768, videoAspect: wide, reservedBottom: 90) == .identity)
        #expect(PictureFit.fitAbove(width: 1024, height: 768, videoAspect: wide, reservedBottom: 96) == .identity)
    }

    @Test func scalesAndMovesThePictureUpJustEnoughOnA169Screen() {
        // 1440×810, a 45 pt band; the bar needs 96.
        let (fit, top, bottom) = edges(width: 1440, height: 900, aspect: wide, reserve: 96)
        #expect(close(fit.scale, 804.0 / 810.0))
        #expect(fit.translateY < 0)
        #expect(close(bottom, 900 - 96))
        #expect(top >= -1e-9)
    }

    @Test func onlyMovesAPictureShorterThanTheRoomButCentredTooLow() {
        // 1000×562.5 in 1000×700 leaves a 68.75 band; the bar needs 100 and
        // the room above it (600) is taller than the picture.
        let (fit, top, bottom) = edges(width: 1000, height: 700, aspect: wide, reserve: 100)
        #expect(fit.scale == 1)
        #expect(close(fit.translateY, -31.25))
        #expect(close(bottom, 600))
        #expect(top > 0)
    }

    @Test func fitsAPhoneHeldSidewaysWhereThePictureFillsTheHeight() {
        // An iPhone in landscape: 844×390, a 16:9 picture 693×390, no band.
        let (fit, top, bottom) = edges(width: 844, height: 390, aspect: wide, reserve: 80)
        #expect(close(fit.scale, 310.0 / 390.0))
        #expect(close(bottom, 310))
        #expect(close(top, 0))
    }

    @Test func isTheIdentityForAnythingThatCannotBeMeasuredYet() {
        #expect(PictureFit.fitAbove(width: 0, height: 0, videoAspect: wide, reservedBottom: 80) == .identity)
        #expect(PictureFit.fitAbove(width: 800, height: 450, videoAspect: .nan, reservedBottom: 80) == .identity)
        #expect(PictureFit.fitAbove(width: 800, height: 450, videoAspect: 0, reservedBottom: 80) == .identity)
        #expect(PictureFit.fitAbove(width: 800, height: 450, videoAspect: wide, reservedBottom: 0) == .identity)
        // A reserve taller than the screen leaves no room: leave the picture be.
        #expect(PictureFit.fitAbove(width: 800, height: 450, videoAspect: wide, reservedBottom: 500) == .identity)
    }
}

// The placement half of client/src/player/SubtitleOverlay.test.tsx and
// useBarClearance.ts (the DOM halves — reading `textTracks`, following a
// track switch, React escaping — have no counterpart: the engine hands the
// model plain cues). Translated:
// - 'lifts the bottom lines above the bar while the chrome shows, and drops
//   them after';
// - 'keeps a cue placed at the top of the picture at the top, whatever the
//   bar does';
// - 'renders the active cues …, several at once' (stacking, here measured:
//   no two cues overlap).
@Suite("CueLayout (FR-S11 text subtitles)")
struct CueLayoutTests {
    /// An iPhone held sideways with a home indicator.
    let phone = CueLayout.Container(width: 844, height: 390, safeTop: 0, safeBottom: 21)

    @Test func liftsTheBottomLinesAboveTheBarWhileTheChromeShowsAndDropsThemAfter() {
        let clearance = 120.0
        let shown = CueLayout.reservedBottom(chromeShown: true, barClearance: clearance)
        #expect(shown == clearance + CueLayout.barGap)
        let hidden = CueLayout.reservedBottom(chromeShown: false, barClearance: clearance)
        #expect(hidden == 0)

        let cue = [(top: false, height: 30.0)]
        let atRest = CueLayout.place(cue, in: phone, reservedBottom: hidden)[0]
        let lifted = CueLayout.place(cue, in: phone, reservedBottom: shown)[0]
        // At rest: 6 % of the height plus the safe area above the bottom edge.
        #expect(close(atRest + 30, 390 - (0.06 * 390 + 21)))
        // Lifted: the lowest line's bottom is the gap above the bar's top.
        #expect(close(lifted + 30, 390 - clearance - CueLayout.barGap))
        #expect(lifted < atRest)
        // Back down when the chrome hides.
        #expect(CueLayout.place(cue, in: phone, reservedBottom: 0)[0] == atRest)
    }

    @Test func aBarLowerThanTheRestingLineLiftsNothing() {
        // The rest is 44.4 pt; a bar reaching 20 pt up needs no lift.
        #expect(CueLayout.lift(phone, reservedBottom: 20) == 0)
        #expect(CueLayout.reservedBottom(chromeShown: true, barClearance: 0) == 0)
    }

    @Test func keepsACuePlacedAtTheTopOfThePictureAtTheTopWhateverTheBarDoes() {
        let cues = [
            SubtitleCue("A sign", linePercent: 5),
            SubtitleCue("Up there too", linePercent: 10),
            SubtitleCue("Dialogue"),
            SubtitleCue("From the bottom", linePercent: 100),
        ]
        let (top, bottom) = CueLayout.split(cues)
        #expect(top.map(\.text) == ["A sign", "Up there too"])
        #expect(bottom.map(\.text) == ["Dialogue", "From the bottom"])

        let items = [(top: true, height: 30.0), (top: false, height: 30.0)]
        let shown = CueLayout.place(items, in: phone, reservedBottom: 150)
        let hidden = CueLayout.place(items, in: phone, reservedBottom: 0)
        // The top stack sits 6 % down (plus the safe area) and never moves:
        // the top bar never moves subtitles.
        #expect(close(shown[0], 0.06 * 390))
        #expect(shown[0] == hidden[0])
        #expect(shown[1] < hidden[1])
    }

    @Test func theTopSafeAreaPushesTheTopStackDown() {
        let portrait = CueLayout.Container(width: 390, height: 844, safeTop: 59, safeBottom: 34)
        let y = CueLayout.place([(top: true, height: 20)], in: portrait, reservedBottom: 0)[0]
        #expect(close(y, 0.06 * 844 + 59))
    }

    @Test func severalCuesAtOnceStackWithoutOverlapping() {
        let items: [(top: Bool, height: Double)] = [
            (true, 28), (true, 56), (false, 56), (false, 28), (false, 28),
        ]
        for reserve in [0.0, 140] {
            let ys = CueLayout.place(items, in: phone, reservedBottom: reserve)
            let gap = CueLayout.stackGap(phone)
            // Each stack in order, one under the other, a gap apart.
            #expect(close(ys[1], ys[0] + 28 + gap))
            #expect(close(ys[3], ys[2] + 56 + gap))
            #expect(close(ys[4], ys[3] + 28 + gap))
            // No two boxes overlap, and the lowest sits on the line.
            let boxes = zip(ys, items.map(\.height)).map { ($0, $0 + $1) }.sorted { $0.0 < $1.0 }
            for (a, b) in zip(boxes, boxes.dropFirst()) {
                #expect(a.1 <= b.0 + 1e-9)
            }
            let floor = reserve > 0 ? 390 - reserve : 390 - CueLayout.rest(phone)
            #expect(close(ys[4] + 28, floor))
        }
    }

    @Test func dropsEmptyCuesAndOrdersEachStackByItsLine() {
        let cues = [
            SubtitleCue("bottom line", linePercent: 100),
            SubtitleCue("  \n"),
            SubtitleCue("upper line", linePercent: 84),
            SubtitleCue("auto"),
        ]
        let (top, bottom) = CueLayout.split(cues)
        #expect(top.isEmpty)
        #expect(bottom.map(\.text) == ["upper line", "bottom line", "auto"])
    }

    @Test func theTextIsSizedToTheScreen() {
        // 4.5 % of the shorter side: the web's 4.5vh in landscape.
        #expect(close(CueLayout.fontSize(phone), 0.045 * 390))
        let pad = CueLayout.Container(width: 1194, height: 834)
        #expect(close(CueLayout.fontSize(pad), 0.045 * 834))
        #expect(CueLayout.fontSize(CueLayout.Container(width: 200, height: 100)) == CueLayout.minimumFont)
    }
}

// From client/src/player/SubtitleOverlay.test.tsx, 'keeps italic, bold and
// underline …' and 'never turns cue text into markup': here the styles come
// as CMTextMarkup attributes from the legible output, and the text is only
// ever text.
@Suite("SubtitleCue from the legible output")
struct SubtitleCueTests {
    private func attributed(_ parts: [(String, [String: Any])]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (text, attributes) in parts {
            out.append(NSAttributedString(string: text, attributes: attributes.reduce(into: [NSAttributedString.Key: Any]()) {
                $0[NSAttributedString.Key($1.key)] = $1.value
            }))
        }
        return out
    }

    @Test func keepsItalicBoldAndUnderlineAndThePosition() {
        let line = kCMTextMarkupAttribute_OrthogonalLinePositionPercentageRelativeToWritingDirection as String
        let cue = SubtitleCue(attributed: attributed([
            ("She ", [line: NSNumber(value: 5)]),
            ("said", [line: NSNumber(value: 5), kCMTextMarkupAttribute_ItalicStyle as String: kCFBooleanTrue as Any]),
            (" no", [line: NSNumber(value: 5), kCMTextMarkupAttribute_BoldStyle as String: kCFBooleanTrue as Any]),
            (" twice", [line: NSNumber(value: 5), kCMTextMarkupAttribute_UnderlineStyle as String: kCFBooleanTrue as Any]),
        ]))
        #expect(cue.text == "She said no twice")
        #expect(cue.runs == [
            .init("She "), .init("said", italic: true), .init(" no", bold: true), .init(" twice", underline: true),
        ])
        #expect(cue.linePercent == 5)
        #expect(CueLayout.isTop(cue))
    }

    @Test func aBottomCueAndOneWithNoPositionAreTheBottom() {
        let line = kCMTextMarkupAttribute_OrthogonalLinePositionPercentageRelativeToWritingDirection as String
        let bottom = SubtitleCue(attributed: attributed([("Dialogue", [line: NSNumber(value: 100)])]))
        let plain = SubtitleCue(attributed: attributed([("First line\nsecond line", [:])]))
        #expect(!CueLayout.isTop(bottom))
        #expect(!CueLayout.isTop(plain))
        #expect(plain.linePercent == nil)
        #expect(plain.text == "First line\nsecond line")
        #expect(plain.runs.count == 1)
    }

    @Test func markupInTheTextStaysText() {
        let cue = SubtitleCue(attributed: attributed([(#"<script>alert(1)</script><i>Safe</i> &amp;"#, [:])]))
        #expect(cue.text == #"<script>alert(1)</script><i>Safe</i> &amp;"#)
        #expect(cue.runs.allSatisfy { !$0.italic && !$0.bold })
    }

    @Test func readsTheAlignment() {
        let key = kCMTextMarkupAttribute_Alignment as String
        let start = SubtitleCue(attributed: attributed([("a", [key: kCMTextMarkupAlignmentType_Start as String])]))
        let end = SubtitleCue(attributed: attributed([("a", [key: kCMTextMarkupAlignmentType_End as String])]))
        #expect(start.alignment == .start)
        #expect(end.alignment == .end)
        #expect(SubtitleCue("a").alignment == .center)
    }
}

// Translated from client/src/pages/Player.chrome.test.tsx ('Skip 1:25
// (M22)', the speed menu's rates) and the chrome's hold (Player.tsx
// `chromeHeld`).
@Suite("Chrome rules: Skip 1:25, speeds, the hide")
struct ChromeRuleTests {
    @Test func skipIsOfferedDuringTheFirstFiveMinutesOnly() {
        #expect(SkipRule.offered(position: 100, total: 1420))
        #expect(!SkipRule.offered(position: 300, total: 1420))
        #expect(SkipRule.label == "Skip 1:25")
        #expect(SkipRule.hint == "Jump 1 minute 25 seconds ahead")
        #expect(SkipRule.aheadSeconds == 85)
    }

    @Test func skipIsNotOfferedWhere85SecondsAheadIsPastTheEnd() {
        #expect(!SkipRule.offered(position: 40, total: 120))
        // An unknown length does not hide it.
        #expect(SkipRule.offered(position: 40, total: 0))
    }

    @Test func theSpeedsAndTheirLabels() {
        #expect(SpeedRule.rates == [0.75, 1, 1.25, 1.5, 2])
        #expect(SpeedRule.rates.map(SpeedRule.label) == ["0.75×", "1×", "1.25×", "1.5×", "2×"])
        #expect(SpeedRule.menuLabel(1) == "1× Normal")
        #expect(SpeedRule.menuLabel(1.5) == "1.5×")
    }

    @Test func whatHoldsTheChrome() {
        #expect(ChromeRule.hideDelay == 1.5)
        #expect(!ChromeRule.held(scrubbing: false, endCard: false, progressWarning: false, menuOpen: false, voiceOver: false))
        #expect(ChromeRule.held(scrubbing: true, endCard: false, progressWarning: false, menuOpen: false, voiceOver: false))
        #expect(ChromeRule.held(scrubbing: false, endCard: true, progressWarning: false, menuOpen: false, voiceOver: false))
        #expect(ChromeRule.held(scrubbing: false, endCard: false, progressWarning: true, menuOpen: false, voiceOver: false))
        #expect(ChromeRule.held(scrubbing: false, endCard: false, progressWarning: false, menuOpen: true, voiceOver: false))
        #expect(ChromeRule.held(scrubbing: false, endCard: false, progressWarning: false, menuOpen: false, voiceOver: true))
    }

    @Test func theCardComesUpWith90SecondsLeftAndAtTheEnd() {
        #expect(!EndCardRule.shown(ended: false, dismissed: false, position: 1329, duration: 1420))
        #expect(EndCardRule.shown(ended: false, dismissed: false, position: 1330, duration: 1420))
        #expect(EndCardRule.shown(ended: true, dismissed: false, position: 10, duration: 1420))
        #expect(!EndCardRule.shown(ended: true, dismissed: true, position: 1420, duration: 1420))
        // Shorter than the window: only at the end.
        #expect(!EndCardRule.shown(ended: false, dismissed: false, position: 1, duration: 60))
    }
}

import CoreMedia
import Foundation

/// One subtitle cue as the engine hands it to the player (spec FR-S11 item
/// 1, FR-N3 item 1): plain values, no AVFoundation type, so the model and
/// `CueLayout` are tested without a stream.
///
/// AVPlayer's legible output (`AVPlayerItemLegibleOutput`, rendering
/// suppressed) delivers each active cue as an attributed string whose
/// CMTextMarkup attributes carry the styling and the position (spike S1:
/// a WebVTT `line:5%` arrives as an orthogonal line position of 5, a bottom
/// cue as 100; italics arrive). `init(attributed:)` reads them.
public struct SubtitleCue: Sendable, Hashable {
    /// A run of text with one style. Only italic, bold and underline are
    /// kept, as the web keeps `<i>`, `<b>` and `<u>`; the text is drawn as
    /// text, never parsed as markup.
    public struct Run: Sendable, Hashable {
        public var text: String
        public var italic: Bool
        public var bold: Bool
        public var underline: Bool

        public init(_ text: String, italic: Bool = false, bold: Bool = false, underline: Bool = false) {
            self.text = text
            self.italic = italic
            self.bold = bold
            self.underline = underline
        }
    }

    public enum Alignment: Sendable, Hashable {
        case start, center, end
    }

    public var runs: [Run]
    /// The line's position across the picture, in percent from the top
    /// (CMTextMarkup's orthogonal line position); nil when the cue does not
    /// say (WebVTT `line:auto`, the bottom).
    public var linePercent: Double?
    /// Carried for completeness; Arc centres every line, as the web does.
    public var alignment: Alignment

    public init(runs: [Run], linePercent: Double? = nil, alignment: Alignment = .center) {
        self.runs = runs
        self.linePercent = linePercent
        self.alignment = alignment
    }

    public init(_ text: String, linePercent: Double? = nil) {
        self.init(runs: [Run(text)], linePercent: linePercent)
    }

    /// The cue's text, styles dropped.
    public var text: String { runs.map(\.text).joined() }

    /// A cue from the legible output's attributed string: its runs with
    /// their italic, bold and underline attributes, the orthogonal line
    /// position, and the alignment. Every other attribute is ignored.
    public init(attributed string: NSAttributedString) {
        var runs: [Run] = []
        var line: Double?
        var alignment = Alignment.center
        let whole = NSRange(location: 0, length: string.length)
        string.enumerateAttributes(in: whole, options: []) { values, range, _ in
            var run = Run((string.string as NSString).substring(with: range))
            for (key, value) in values {
                switch key.rawValue {
                case Keys.italic: run.italic = Self.flag(value)
                case Keys.bold: run.bold = Self.flag(value)
                case Keys.underline: run.underline = Self.flag(value)
                case Keys.line:
                    if let number = value as? NSNumber, number.doubleValue.isFinite { line = number.doubleValue }
                case Keys.alignment:
                    alignment = Self.alignment(value) ?? alignment
                default:
                    break
                }
            }
            // Adjacent runs of one style are one run.
            if let last = runs.last, last.italic == run.italic, last.bold == run.bold, last.underline == run.underline {
                runs[runs.count - 1].text += run.text
            } else {
                runs.append(run)
            }
        }
        self.init(runs: runs, linePercent: line, alignment: alignment)
    }

    private static func flag(_ value: Any) -> Bool {
        (value as? NSNumber)?.boolValue ?? (value as? Bool) ?? false
    }

    private static func alignment(_ value: Any) -> Alignment? {
        guard let name = value as? String else { return nil }
        switch name {
        case Keys.start, Keys.left: return .start
        case Keys.end, Keys.right: return .end
        case Keys.middle: return .center
        default: return nil
        }
    }

    /// The CMTextMarkup names read, as Swift strings.
    private enum Keys {
        static let italic = kCMTextMarkupAttribute_ItalicStyle as String
        static let bold = kCMTextMarkupAttribute_BoldStyle as String
        static let underline = kCMTextMarkupAttribute_UnderlineStyle as String
        static let line = kCMTextMarkupAttribute_OrthogonalLinePositionPercentageRelativeToWritingDirection as String
        static let alignment = kCMTextMarkupAttribute_Alignment as String
        static let start = kCMTextMarkupAlignmentType_Start as String
        static let left = kCMTextMarkupAlignmentType_Left as String
        static let end = kCMTextMarkupAlignmentType_End as String
        static let right = kCMTextMarkupAlignmentType_Right as String
        static let middle = kCMTextMarkupAlignmentType_Middle as String
    }
}

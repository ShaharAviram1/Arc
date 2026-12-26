/// One server-sent event.
public struct SSEEvent: Sendable, Equatable {
    /// The `event:` field, or `"message"` when the event named none.
    public var type: String
    /// The `data:` lines joined with `\n`.
    public var data: String
    /// The last event id seen on the stream (`id:`), `nil` while none was set.
    public var id: String?

    public init(type: String = "message", data: String, id: String? = nil) {
        self.type = type
        self.data = data
        self.id = id
    }
}

/// What the parser produces.
public enum SSEMessage: Sendable, Equatable {
    case event(SSEEvent)
    /// A `retry:` field: the reconnection delay the server asks for, in ms.
    case retry(milliseconds: Int)
}

/// A `text/event-stream` parser (WHATWG HTML §9.2.6), fed bytes in chunks of
/// any size. Pure and synchronous: `APIClient.events` drives it from a
/// `URLSession.bytes` stream.
///
/// Lines end at CRLF, LF or CR, including a CRLF split across two chunks.
/// Lines starting with `:` are comments (Arc's `: open` / `: ping`). A blank
/// line dispatches the pending event if it has data. A field with no colon has
/// an empty value; one leading space after the colon is dropped. An `id`
/// containing NUL is ignored. Bytes are decoded as UTF-8 a whole line at a
/// time, so a character split between chunks decodes intact. At the end of
/// the stream an unfinished event is discarded, as the standard says.
public struct SSEParser: Sendable {
    private var line: [UInt8] = []
    private var afterCR = false
    private var firstLine = true
    private var data = ""
    private var eventType = ""
    private var lastEventID = ""

    public init() {}

    /// Feeds a chunk; returns the messages it completed, in order.
    public mutating func feed(_ bytes: some Sequence<UInt8>) -> [SSEMessage] {
        var out: [SSEMessage] = []
        for byte in bytes {
            if let message = push(byte) { out.append(message) }
        }
        return out
    }

    /// Feeds one byte; a line ends at most one message.
    public mutating func push(_ byte: UInt8) -> SSEMessage? {
        let cr: UInt8 = 0x0D, lf: UInt8 = 0x0A
        if afterCR {
            afterCR = false
            if byte == lf { return nil }  // the second half of a CRLF
        }
        switch byte {
        case cr:
            afterCR = true
            return endLine()
        case lf:
            return endLine()
        default:
            line.append(byte)
            return nil
        }
    }

    private mutating func endLine() -> SSEMessage? {
        var bytes = line[...]
        if firstLine {
            firstLine = false
            if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { bytes = bytes.dropFirst(3) }
        }
        let text = String(decoding: bytes, as: UTF8.self)
        line.removeAll(keepingCapacity: true)
        return process(text)
    }

    private mutating func process(_ text: String) -> SSEMessage? {
        if text.isEmpty { return dispatch() }
        if text.hasPrefix(":") { return nil }

        let field: Substring
        var value: Substring
        if let colon = text.firstIndex(of: ":") {
            field = text[..<colon]
            value = text[text.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = text[...]
            value = ""
        }

        switch field {
        case "event":
            eventType = String(value)
        case "data":
            data += value
            data += "\n"
        case "id":
            if !value.contains("\u{0}") { lastEventID = String(value) }
        case "retry":
            if !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }), let ms = Int(value) {
                return .retry(milliseconds: ms)
            }
        default:
            break
        }
        return nil
    }

    private mutating func dispatch() -> SSEMessage? {
        defer {
            data = ""
            eventType = ""
        }
        guard !data.isEmpty else { return nil }
        if data.hasSuffix("\n") { data.removeLast() }
        return .event(SSEEvent(
            type: eventType.isEmpty ? "message" : eventType,
            data: data,
            id: lastEventID.isEmpty ? nil : lastEventID
        ))
    }
}

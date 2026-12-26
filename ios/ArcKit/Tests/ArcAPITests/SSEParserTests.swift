import ArcAPI
import ArcTestSupport
import Foundation
import Testing

private func parse(_ chunks: [String]) -> [SSEMessage] {
    var parser = SSEParser()
    return chunks.flatMap { parser.feed(Array($0.utf8)) }
}

private func events(_ chunks: [String]) -> [SSEEvent] {
    parse(chunks).compactMap { if case .event(let event) = $0 { event } else { nil } }
}

@Suite("SSE parser")
struct SSEParserTests {
    @Test func arcFrames() {
        // What server/arc/api/events.py sends: a comment on open, pings, data frames.
        let stream = ": open\n\ndata: {\"kind\":\"episode_state\",\"episode_id\":5}\n\n: ping\n\n"
        #expect(events([stream]) == [SSEEvent(data: #"{"kind":"episode_state","episode_id":5}"#)])
    }

    @Test func everyChunkBoundary() {
        let stream = "event: art\r\ndata: one\r\ndata: two\r\nid: 7\r\n\r\ndata: three\n\n"
        let expected = [
            SSEEvent(type: "art", data: "one\ntwo", id: "7"),
            SSEEvent(type: "message", data: "three", id: "7"),
        ]
        let bytes = Array(stream.utf8)
        for split in 0...bytes.count {
            var parser = SSEParser()
            let out = parser.feed(bytes[..<split]) + parser.feed(bytes[split...])
            #expect(out == expected.map(SSEMessage.event), "split at \(split)")
        }
        // One byte at a time.
        var parser = SSEParser()
        #expect(bytes.compactMap { parser.push($0) } == expected.map(SSEMessage.event))
    }

    @Test func lineEndings() {
        #expect(events(["data: a\r\n\r\n"]) == [SSEEvent(data: "a")])
        #expect(events(["data: a\r\r"]) == [SSEEvent(data: "a")])
        #expect(events(["data: a\n\n"]) == [SSEEvent(data: "a")])
        // CR then LF in the next chunk is one line end, not two.
        #expect(events(["data: a\r", "\ndata: b\r", "\n\r", "\n"]) == [SSEEvent(data: "a\nb")])
    }

    @Test func multiLineAndEmptyData() {
        #expect(events(["data: a\ndata:\ndata:  b\n\n"]) == [SSEEvent(data: "a\n\n b")])
        #expect(events(["data\n\n"]) == [SSEEvent(data: "")])
    }

    @Test func commentsAndUnknownFieldsAreIgnored() {
        #expect(events([":comment\n: another\nfoo: bar\ndata: x\n\n"]) == [SSEEvent(data: "x")])
        // A block with no data dispatches nothing and resets the event type.
        #expect(events(["event: art\n\ndata: x\n\n"]) == [SSEEvent(data: "x")])
    }

    @Test func idPersistsAndNulIdsAreIgnored() {
        let out = events(["id: 1\ndata: a\n\ndata: b\n\nid: bad\u{0}\ndata: c\n\nid\ndata: d\n\n"])
        #expect(out.map(\.id) == ["1", "1", "1", nil])
    }

    @Test func retry() {
        #expect(parse(["retry: 3000\n", "retry: soon\nretry:\n\n"]) == [.retry(milliseconds: 3000)])
    }

    @Test func missingTrailingNewlineDiscardsTheUnfinishedEvent() {
        #expect(events(["data: a\n\ndata: b"]) == [SSEEvent(data: "a")])
        #expect(events(["data: a\n"]) == [])
    }

    @Test func utf8SplitAcrossChunksAndBOM() {
        let bytes = Array("\u{FEFF}data: café ✓\n\n".utf8)
        let cut = bytes.firstIndex(of: 0xC3)! + 1  // inside "é"
        var parser = SSEParser()
        let out = parser.feed(bytes[..<cut]) + parser.feed(bytes[cut...])
        #expect(out == [.event(SSEEvent(data: "café ✓"))])
    }
}

@Suite("Event stream")
struct EventStreamTests {
    @Test func yieldsEventsWithBearerAuth() async throws {
        let server = StubServer { _, _ in
            StubServer.Reply(
                headers: ["Content-Type": "text/event-stream"],
                body: Data(": open\n\ndata: {\"kind\":\"art\"}\n\nretry: 5000\n\ndata: two\n\n".utf8))
        }
        let api = APIClient(address: server.address, credentials: FakeCredentials(token: BearerToken("t")), configuration: server.configuration())
        var received: [SSEMessage] = []
        for try await message in api.events() { received.append(message) }
        #expect(received == [.event(SSEEvent(data: #"{"kind":"art"}"#)), .retry(milliseconds: 5000), .event(SSEEvent(data: "two"))])
        let request = try #require(server.requests.first)
        #expect(request.header("Authorization") == "Bearer t")
        #expect(request.header("Accept") == "text/event-stream")
        #expect(request.request.url?.path() == "/api/events")
    }

    @Test func unauthorizedStreamRejectsTheToken() async throws {
        let server = StubServer { _, _ in .json(401, #"{"detail": "not authenticated"}"#) }
        let credentials = FakeCredentials(token: BearerToken("t"))
        let api = APIClient(address: server.address, credentials: credentials, configuration: server.configuration())
        await #expect(throws: APIError.unauthorized) {
            for try await _ in api.events() {}
        }
        #expect(await credentials.rejections == [BearerToken("t")])
    }

    @Test func cancellingTheConsumerEndsTheStream() async throws {
        let server = StubServer { _, _ in
            StubServer.Reply(body: Data("data: a\n\n".utf8))
        }
        let api = APIClient(address: server.address, credentials: FakeCredentials(token: BearerToken("t")), configuration: server.configuration())
        let task = Task {
            var count = 0
            for try await _ in api.events() {
                count += 1
                withUnsafeCurrentTask { $0?.cancel() }
            }
            return count
        }
        let count = try await task.value
        #expect(count <= 1)
    }
}

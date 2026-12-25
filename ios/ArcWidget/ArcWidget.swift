import SwiftUI
import WidgetKit

/// Placeholder Home Screen widget (M23 T18 fills it in from the App Group
/// snapshot and `GET /api/home`).
struct PlaceholderEntry: TimelineEntry {
    let date: Date
}

struct PlaceholderProvider: TimelineProvider {
    func placeholder(in context: Context) -> PlaceholderEntry {
        PlaceholderEntry(date: .now)
    }

    func getSnapshot(in context: Context, completion: @escaping (PlaceholderEntry) -> Void) {
        completion(PlaceholderEntry(date: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<PlaceholderEntry>) -> Void) {
        completion(Timeline(entries: [PlaceholderEntry(date: .now)], policy: .never))
    }
}

struct ArcWidgetView: View {
    var entry: PlaceholderEntry

    var body: some View {
        Text("Arc")
            .font(.headline)
            .containerBackground(.fill.tertiary, for: .widget)
    }
}

@main
struct ArcWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "dev.atomworks.arc.widget.continue", provider: PlaceholderProvider()) { entry in
            ArcWidgetView(entry: entry)
        }
        .configurationDisplayName("Arc")
        .description("Continue watching.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

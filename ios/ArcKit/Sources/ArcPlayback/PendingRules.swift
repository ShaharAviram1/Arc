/// What the waiting player says (FR-A14, M20, M21). Ports of `pendingLabel`
/// and `stillComing` (client/src/lib/playback.ts) and the player page's
/// sentences (client/src/pages/Player.tsx).
public enum PendingRules {
    /// How often the waiting player asks `/play` again.
    public static let pollInterval = 3.0
    /// How often a live player asks `/play` again for the download's numbers.
    public static let livePollInterval = 5.0
    /// How many 404s the player asks through after an accepted demand: the
    /// reconciler may not have made the want visible yet.
    public static let demandNotFoundRetries = 3

    public static let playsWhenReady = "It plays here as soon as it is ready."
    public static let stillOnItsWay = "It is still on its way for your list."
    public static let cannotFetchTitle = "Can’t fetch this episode now"
    /// A demand that failed with no sentence from the server.
    public static let demandFailed = "Could not ask Arc for that episode. Try again shortly."
    public static let notReadyTitle = "Episode not ready"
    public static let notReadyBody = "Arc has no playable file for this episode yet. It may still be downloading or being prepared."
    public static let loadFailedTitle = "Could not load this episode"
    public static let loadFailedBody = "Could not load this episode. Try again shortly."
    public static let offlineOnlyTitle = "Not on this device yet"
    public static let offlineOnlyBody = "This episode is only for your device — keep it offline first. Arc downloads a trip’s episodes by itself while it is open."
    /// The explicit press on the waiting view (FR-N3 item 5).
    public static let fetchButton = "Fetch it"
    public static let fetchHint = "Arc fetches it now; it plays as it downloads, or when the file is complete for a season pack."

    /// The cap refusal's code: the episode may still be on its way for a window.
    public static let capCode = "demand_cap"

    /// `pendingLabel`: "Searching", "Downloading 43 %", "Preparing", or that
    /// no release was found yet.
    public static func label(_ pending: PendingInfo) -> String {
        switch pending.state {
        case .downloading:
            guard let progress = pending.progress else { return "Downloading" }
            let percent = Int((max(0, min(1, progress)) * 100 + 1e-9).rounded(.down))
            return "Downloading \(percent) %"
        case .downloaded, .matching, .matched, .preparing:
            return "Preparing"
        case .unavailable:
            return "No release found yet; Arc looks again every day"
        default:
            return "Searching"
        }
    }

    /// `stillComing`: on its way for somebody's want (not unavailable, not
    /// unwanted).
    public static func stillComing(_ pending: PendingInfo) -> Bool {
        switch pending.state {
        case .unavailable, .not_wanted: false
        default: true
        }
    }

    /// "12 seeders", "1 seeder", or nil before there is a count.
    public static func seedersLine(_ seeders: Int?) -> String? {
        seeders.map { $0 == 1 ? "1 seeder" : "\($0) seeders" }
    }
}

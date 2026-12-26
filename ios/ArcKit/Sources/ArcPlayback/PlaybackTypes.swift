import ArcAPI

// The player's wire types (generated from the server's schema). Named as the
// web client names them (client/src/lib/playback.ts) so a port reads the same.

/// `GET /api/episodes/{id}/play`: everything the player opens with.
public typealias PlayInfo = Components.Schemas.PlayInfo
/// An aired episode that is not ready yet (FR-A14): what the waiting view says.
public typealias PendingInfo = Components.Schemas.PendingOut
/// A stream still being cut from a growing download (FR-P8).
public typealias LiveInfo = Components.Schemas.LiveOut
/// What every progress write, mark and un-mark answers (FR-S4, FR-W7).
public typealias ProgressResult = Components.Schemas.ProgressOut
/// `POST /api/episodes/{id}/demand` answered 202.
public typealias DemandResult = Components.Schemas.DemandOut
/// The episode before or after the one being played.
public typealias EpisodeRef = Components.Schemas.EpisodeRef
/// An episode's state as the server keeps it.
public typealias PlaybackEpisodeState = Components.Schemas.EpisodeState

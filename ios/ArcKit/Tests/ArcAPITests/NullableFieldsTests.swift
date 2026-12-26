import Foundation
import Testing
import ArcAPI

// Nullable fields in the generated types (M23). The server renders `X | None`
// as `anyOf: [X, null]`; server/scripts/export_openapi.py folds that into the
// schema's `type`, so each one generates as a Swift optional. The JSON below
// was produced by the server's own response models (HomePage, AnimeDetail,
// RecsIndex: `model_validate(...).model_dump_json()`, with
// `exclude_unset=True` for RecsIndex as its route does), not written by hand.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try ArcJSON.decoder().decode(type, from: Data(json.utf8))
}

private let homeJSON = """
{"continue_watching":[{"anime":{"id":12,"anilist_id":154587,"mal_id":null,"source":null,\
"title":{"romaji":"Sousou no Frieren","english":null,"native":null,"preferred":"Frieren"},\
"format":null,"status":null,"season":"FALL","season_year":2023,"cover_url":null,\
"cover_large_url":null,"list_status":"watching","episodes":28,"popularity":null,\
"average_score":null,"genres":["Adventure"],"banner_url":null,"backdrop_url":null,"studio":null},\
"episode":{"id":501,"number":3,"title":null,"still_url":null,"air_at":"2026-12-20T15:00:00Z",\
"air_at_estimated":false,"aired":true,"state":"ready","watched":false,"watched_source":null,\
"download_progress":null,"unavailable_reason":null,"search":null,"release":null,\
"prepare_progress":null,"prepare_note":null,"failure_reason":null,"rendition":null,\
"download_url":null,"offline":null,"trip_only":false,"wanted_by_me":false,"fetchable":false,\
"demanded":false,"kept":false,"few_seeders":false,"seeders":null,"live_playable":false,\
"awaiting_pick":false},"position_s":612.5,"duration_s":null,"on_device":false,"in_rewatch":false}],\
"ready_to_watch":[],"behind":[],"new_this_week":[],"failures":[],"arriving":[],\
"demand":{"open":1,"max":3},"keep":null}
"""

@Test func homeDecodesNullsAndValues() throws {
    let home = try decode(Components.Schemas.HomePage.self, homeJSON)

    // A nullable $ref: one present with a value, one an explicit null.
    #expect(home.demand?.open == 1)
    #expect(home.demand?.max == 3)
    #expect(home.keep == nil)

    let entry = try #require(home.continue_watching?.first)
    #expect(entry.position_s == 612.5)
    #expect(entry.duration_s == nil)

    // Nullable scalars and a nullable enum $ref inside a nested schema.
    let anime = entry.anime
    #expect(anime.id == 12)
    #expect(anime.anilist_id == 154587)
    #expect(anime.mal_id == nil)
    #expect(anime.season == "FALL")
    #expect(anime.season_year == 2023)
    #expect(anime.cover_url == nil)
    #expect(anime.list_status == .watching)
    #expect(anime.title.preferred == "Frieren")
    #expect(anime.title.romaji == "Sousou no Frieren")
    #expect(anime.title.english == nil)

    let episode = entry.episode
    #expect(episode.title == nil)
    #expect(episode.air_at == ArcJSON.parseDate("2026-12-20T15:00:00Z"))
    #expect(episode.watched_source == nil)
    #expect(episode.rendition == nil)
    #expect(episode.offline == nil)
    #expect(episode.state == .ready)
}

@Test func homeDecodesAbsentOptionalFields() throws {
    // HomePage has no required field: an older server or a trimmed body omits
    // shelves and counts, and they decode as nil rather than failing.
    let home = try decode(Components.Schemas.HomePage.self, #"{"continue_watching":[]}"#)
    #expect(home.continue_watching?.isEmpty == true)
    #expect(home.demand == nil)
    #expect(home.keep == nil)
    #expect(home.arriving == nil)
}

private let showJSON = """
{"id":12,"anilist_id":154587,"mal_id":null,"source":null,\
"title":{"romaji":"Sousou no Frieren","english":null,"native":null,"preferred":"Frieren"},\
"format":null,"status":null,"season":"FALL","season_year":2023,"cover_url":null,\
"cover_large_url":null,"list_status":"watching","episodes":[\
{"id":501,"number":3,"title":null,"still_url":null,"air_at":"2026-12-20T15:00:00Z",\
"air_at_estimated":false,"aired":true,"state":"ready","watched":false,"watched_source":null,\
"download_progress":null,"unavailable_reason":null,"search":null,"release":null,\
"prepare_progress":null,"prepare_note":null,"failure_reason":null,"rendition":null,\
"download_url":null,"offline":null,"trip_only":false,"wanted_by_me":false,"fetchable":false,\
"demanded":false,"kept":false,"few_seeders":false,"seeders":null,"live_playable":false,\
"awaiting_pick":false},\
{"id":502,"number":4,"title":"The Hero's Statue","still_url":null,"air_at":null,\
"air_at_estimated":false,"aired":false,"state":"not_wanted","watched":false,"watched_source":"arc",\
"download_progress":null,"unavailable_reason":null,"search":null,"release":null,\
"prepare_progress":null,"prepare_note":null,"failure_reason":null,"rendition":null,\
"download_url":null,"offline":null,"trip_only":false,"wanted_by_me":false,"fetchable":false,\
"demanded":false,"kept":false,"few_seeders":false,"seeders":null,"live_playable":false,\
"awaiting_pick":false}],\
"episode_count":28,"synopsis":null,"genres":["Adventure"],"studio":null,"credits":[],\
"banner_url":null,"backdrop_url":null,"tmdb_mapped":false,"next_airing":null,"relations":[],\
"list_entry":{"anime_id":12,"status":"watching","progress":2,"score":null,\
"updated_at":"2026-12-25T09:30:00Z","activated_at":null,"dormant":false,"waiting":false,\
"waiting_reason":null,"fetching_count":0,"slot_cap":0,\
"mal_sync":{"state":"ok","error":null,"last_write_at":"2026-12-25T09:30:01Z"}},\
"sample":null,"demand":{"open":[],"max":0,"refusal":null},"keep":{"open":[],"max":0,"refusal":null},\
"rewatch":null,"trip":null,"trip_limits":{"max_episodes":12,"copy_estimate_bytes":350000000},\
"override":null,"pinned":false}
"""

@Test func showDecodesNullsAndValues() throws {
    let show = try decode(Components.Schemas.AnimeDetail.self, showJSON)
    #expect(show.id == 12)
    #expect(show.episode_count == 28)
    #expect(show.synopsis == nil)
    #expect(show.next_airing == nil)
    #expect(show.rewatch == nil)
    #expect(show.trip == nil)
    #expect(show.trip_limits.max_episodes == 12)
    #expect(show.demand?.refusal == nil)

    let episodes = try #require(show.episodes)
    #expect(episodes.count == 2)
    // The same nullable fields once null, once with a value.
    #expect(episodes[0].title == nil)
    #expect(episodes[1].title == "The Hero's Statue")
    #expect(episodes[0].air_at != nil)
    #expect(episodes[1].air_at == nil)
    #expect(episodes[0].watched_source == nil)
    #expect(episodes[1].watched_source == .arc)

    let entry = try #require(show.list_entry)
    #expect(entry.status == .watching)
    #expect(entry.progress == 2)
    #expect(entry.score == nil)
    #expect(entry.waiting_reason == nil)
    #expect(entry.mal_sync?.state == "ok")
    #expect(entry.mal_sync?.error == nil)
    #expect(entry.mal_sync?.last_write_at == ArcJSON.parseDate("2026-12-25T09:30:01Z"))
}

@Test func showWithoutAListEntryDecodes() throws {
    // `list_entry` and `list_status` are null for a show not on the list.
    let json = showJSON
        .replacingOccurrences(of: #""list_status":"watching""#, with: #""list_status":null"#)
    let start = try #require(json.range(of: #""list_entry":{"#))
    let end = try #require(json.range(of: #""sample":"#))
    let trimmed = json.replacingCharacters(in: start.lowerBound..<end.lowerBound, with: #""list_entry":null,"#)
    let show = try decode(Components.Schemas.AnimeDetail.self, trimmed)
    #expect(show.list_entry == nil)
    #expect(show.list_status == nil)
}

@Test func recsRequiredButNullableRunDecodesNullAndValue() throws {
    // `run` is required and nullable: the server always sends it.
    let none = try decode(
        Components.Schemas.RecsIndex.self,
        #"{"run":null,"remaining_today":3,"configured":true}"#)
    #expect(none.run == nil)
    #expect(none.remaining_today == 3)
    #expect(none.chain == nil)  // absent: omitted for a non-admin

    let some = try decode(Components.Schemas.RecsIndex.self, """
    {"run":{"id":9,"prompt":null,"created_at":"2026-12-24T18:00:00Z","model":"gemini-2.5-flash",\
    "candidate_count":40,"picks":[{"anime":{"id":12,"anilist_id":154587,"mal_id":null,\
    "title":{"romaji":"Sousou no Frieren","english":null,"preferred":"Frieren"},"season":"FALL",\
    "season_year":2023,"cover_url":null,"list_status":"watching","episodes":28,"genres":["Adventure"]},\
    "case":"Because you liked X."}]},"remaining_today":2,"configured":true}
    """)
    let run = try #require(some.run)
    #expect(run.id == 9)
    #expect(run.prompt == nil)
    #expect(run.model == "gemini-2.5-flash")
    let pick = try #require(run.picks.first)
    #expect(pick.anime.title.english == nil)  // explicit null
    #expect(pick.anime.title.native == nil)  // absent (exclude_unset)
    #expect(pick.anime.popularity == nil)  // absent
}

@Test func listEntryPatchOmitsNilFields() throws {
    // The generated body omits a nil field rather than sending `null`. The
    // server reads `"score": null` as "clear the score" and an absent score as
    // "leave it" (ListEntryPatch, arc/api/list.py `model_fields_set`), so this
    // type alone cannot clear a score.
    let patch = Components.Schemas.ListEntryPatch(status: .completed)
    let data = try ArcJSON.encoder().encode(patch)
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(object["status"] as? String == "completed")
    #expect(object.keys.contains("score") == false)
    #expect(object.keys.contains("progress") == false)
}

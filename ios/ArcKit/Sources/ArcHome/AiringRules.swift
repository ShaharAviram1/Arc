import ArcAPI
import Foundation

// Airing this week (spec FR-W1 as amended in M22): the viewer's appointments
// for today and the six days after it, each with one availability chip. A
// port of client/src/pages/home/airing.ts and the calendar helpers it uses
// from client/src/lib/schedule.ts.

public typealias SchedulePage = Components.Schemas.SchedulePage
public typealias ScheduleDay = Components.Schemas.ScheduleDay

/// What a row says about its episode: availability only, never how Arc is
/// getting it (that is the Arriving now panel's job). nil is the honest
/// remainder: aired, and neither here nor on its way.
public enum Availability: Sendable, Hashable {
    case watched, ready, arriving, airs
}

/// One broadcast the viewer keeps an appointment with.
public struct Appointment: Sendable, Hashable, Identifiable {
    public var anime: AnimeSummary
    /// 0 = Monday, as `ScheduleDay.weekday`.
    public var weekday: Int
    /// The day's date ("2026-12-26") when the schedule is dated.
    public var date: String?
    /// "20:00", or "—" when the slot is unknown. Already in the viewer's
    /// time zone: the server renders it in the zone the schedule is dated in.
    public var time: String
    /// The episode the slot names, or nil for "the next one".
    public var number: Int?
    /// The viewer has watched the episode this row names (FR-W5); never true
    /// for a broadcast that has not happened.
    public var watched: Bool
    /// The server answered null: nothing has aired for this slot yet.
    public var upcoming: Bool
    public var tonight: Bool

    public var id: String { "\(date ?? String(weekday)):\(anime.id)" }
}

/// What Home already knows about the viewer's episodes, by `episodeKey`.
public struct Holdings: Sendable, Hashable {
    public var ready: Set<String>
    public var arriving: Set<String>

    public init(ready: Set<String> = [], arriving: Set<String> = []) {
        self.ready = ready
        self.arriving = arriving
    }
}

public enum AiringRules {
    /// Enough rows to cover a week without turning into a schedule.
    public static let thisWeekLimit = 12

    public static let weekdayLabels = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    public static let weekdayCodes = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

    /// The calendar `timeZone` names; the device's own when it names none or
    /// one this system does not know (the web falls back to the browser's).
    static func calendar(_ timeZone: String) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = (timeZone.isEmpty ? nil : TimeZone(identifier: timeZone)) ?? .current
        return calendar
    }

    /// Which column is today in `timeZone`, as `ScheduleDay.weekday` (0 = Monday).
    public static func weekday(in timeZone: String, at now: Date) -> Int {
        let sundayFirst = calendar(timeZone).component(.weekday, from: now)  // 1 = Sunday
        return (sundayFirst + 5) % 7
    }

    /// Today's date in `timeZone`, as "2026-12-26" (the form `ScheduleDay.date` takes).
    public static func today(in timeZone: String, at now: Date) -> String {
        let parts = calendar(timeZone).dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// The week ahead: today and the six dates after it, in date order, each
    /// followed show's slot once. A day already gone this week is not an
    /// appointment. The watched tick is the server's answer about the
    /// episode the row names (`entry.watched`), null for one not yet aired.
    public static func appointments(_ schedule: SchedulePage, timeZone: String, now: Date) -> [Appointment] {
        let todayWeekday = weekday(in: timeZone, at: now)
        let todayDate = today(in: timeZone, at: now)
        let dated = !schedule.days.isEmpty && schedule.days.allSatisfy { $0.date != nil }

        let days: [ScheduleDay]
        if dated {
            days = schedule.days
                .filter { ($0.date ?? "") >= todayDate }
                .sorted { ($0.date ?? "") < ($1.date ?? "") }
        } else {
            // An undated week: by weekday from today, wrapping.
            days = (0..<7).compactMap { offset in
                let weekday = (todayWeekday + offset) % 7
                return schedule.days.first { $0.weekday == weekday }
            }
        }

        var rows: [Appointment] = []
        for day in days {
            let tonight = dated ? day.date == todayDate : day.weekday == todayWeekday
            for entry in day.entries ?? [] where entry.following == true {
                rows.append(Appointment(
                    anime: entry.anime,
                    weekday: day.weekday,
                    date: day.date,
                    time: entry.air_time_local ?? "—",
                    number: entry.next_episode,
                    watched: entry.watched == true,
                    upcoming: entry.watched == nil,
                    tonight: tonight
                ))
            }
        }
        return Array(rows.prefix(thisWeekLimit))
    }

    /// Which of the viewer's episodes are ready and which are on their way,
    /// read off the payload Home already has: the chips cost no request.
    public static func holdings(_ home: HomePage?) -> Holdings {
        var held = Holdings()
        guard let home else { return held }
        let started = (home.continue_watching ?? []).map { ($0.anime, $0.episode) }
        let shelves = ((home.ready_to_watch ?? []) + (home.new_this_week ?? [])).map { ($0.anime, $0.episode) }
        for (anime, episode) in started + shelves where episode.state == .ready {
            held.ready.insert(EpisodeRules.episodeKey(anime.id, episode.number))
        }
        for entry in home.arriving ?? [] {
            held.arriving.insert(EpisodeRules.episodeKey(entry.anime.id, entry.episode.number))
        }
        return held
    }

    /// The one availability a row carries.
    public static func availability(_ row: Appointment, _ held: Holdings) -> Availability? {
        if row.watched { return .watched }
        if let number = row.number {
            let key = EpisodeRules.episodeKey(row.anime.id, number)
            if held.ready.contains(key) { return .ready }
            if held.arriving.contains(key) { return .arriving }
        }
        return row.upcoming ? .airs : nil
    }

    /// "Airs Fri 18:00": the day short, as the slot is.
    public static func airsText(_ row: Appointment) -> String {
        let day = weekdayCodes.indices.contains(row.weekday) ? weekdayCodes[row.weekday] : ""
        return row.time == "—" ? "Airs \(day)" : "Airs \(day) \(row.time)"
    }

    /// The chip for a row (`AiringList.tsx`), or nil for none.
    public static func chip(_ row: Appointment, _ held: Holdings) -> Chip? {
        switch availability(row, held) {
        case .watched: Chip(.watched, "Watched")
        case .ready: Chip(.ready, "Ready")
        case .arriving: Chip(.arriving, "Arriving")
        case .airs: Chip(row.tonight ? .airing : .soon, airsText(row))
        case nil: nil
        }
    }

    /// "Tonight", or the weekday's name.
    public static func dayText(_ row: Appointment) -> String {
        row.tonight ? "Tonight" : (weekdayLabels.indices.contains(row.weekday) ? weekdayLabels[row.weekday] : "")
    }

    /// "Episode 12", or "Next episode" when the slot names none.
    public static func episodeText(_ row: Appointment) -> String {
        row.number.map { "Episode \($0)" } ?? "Next episode"
    }
}

import ArcAPI
import Foundation
import Testing
@testable import ArcHome

// From client/src/pages/Home.test.tsx — the Airing this week cases of
// describe('Home shelves') and describe('Home — Airing this week chips are
// availability only (decision 5)') — and client/src/lib/schedule.test.ts
// (weekdayInTimezone, todayInTimezone). The rules live in
// client/src/pages/home/airing.ts.

/// Wednesday 7 Oct 2026, noon UTC.
private let wednesday = date("2026-10-07T12:00:00Z")

/// The current season's dated days as the server sends them: Monday of the
/// viewer's week through six days past today (`datedDays`).
private func datedDays(_ now: Date) -> [ScheduleDay] {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    let weekday = AiringRules.weekday(in: "UTC", at: now)
    let formatter = DateFormatter()
    formatter.calendar = calendar
    formatter.timeZone = calendar.timeZone
    formatter.dateFormat = "yyyy-MM-dd"
    return (0..<(weekday + 7)).map { index in
        let day = calendar.date(byAdding: .day, value: index - weekday, to: now)!
        return ScheduleDay(date: formatter.string(from: day), entries: [], weekday: index % 7)
    }
}

private func dayIndex(_ days: [ScheduleDay], _ offset: Int, _ now: Date) -> Int {
    let today = AiringRules.today(in: "UTC", at: now)
    return days.firstIndex { $0.date == today }! + offset
}

/// `weekSchedule`: Frieren tonight at 20:00 (episode 12, upcoming unless
/// overridden), Apothecary two days later at 22:00 (episode 2), and a show
/// the viewer does not follow.
private func weekSchedule(now: Date = wednesday, tonight: (inout Schemas.ScheduleEntry) -> Void = { _ in }) -> SchedulePage {
    var days = datedDays(now)
    var frieren = scheduleEntry(with(FRIEREN) { $0.list_status = .watching }, time: "20:00", episode: 12, following: true)
    frieren.next_at = date("2099-01-01T19:00:00Z")
    tonight(&frieren)
    days[dayIndex(days, 0, now)].entries = [frieren]
    days[dayIndex(days, 2, now)].entries = [
        scheduleEntry(with(APOTHECARY) { $0.list_status = .watching }, time: "22:00", episode: 2, following: true),
        scheduleEntry(seasonRow(999, "Unfollowed")),
    ]
    return emptySchedule(days: days)
}

private func rows(_ schedule: SchedulePage, now: Date = wednesday) -> [Appointment] {
    AiringRules.appointments(schedule, timeZone: "UTC", now: now)
}

@Suite("Airing this week (Home.test.tsx)")
struct AiringTests {
    @Test func datedDaysFixtureIsMondayToTodayPlusSix() {
        let days = datedDays(wednesday)
        #expect(days.first?.date == "2026-10-05")
        #expect(days.first?.weekday == 0)
        #expect(days.last?.date == "2026-10-13")
        #expect(days.map(\.weekday) == [0, 1, 2, 3, 4, 5, 6, 0, 1])
    }

    @Test func marksTonightsBroadcastAndNothingElse() {
        let week = rows(weekSchedule())
        #expect(week.filter(\.tonight).count == 1)
        #expect(week.map(AiringRules.dayText) == ["Tonight", "Friday"])
        #expect(week[0].time == "20:00")
        #expect(AiringRules.episodeText(week[0]) == "Episode 12")
        // A show the viewer does not follow keeps no appointment.
        #expect(!week.contains { $0.anime.title.preferred == "Unfollowed" })
        // Rows open the show page.
        #expect(week.allSatisfy { $0.anime.id == FRIEREN.id || $0.anime.id == APOTHECARY.id })
    }

    @Test func carriesNoAcquisitionStateAtAll() {
        let held = AiringRules.holdings(home { $0.ready_to_watch = [.init(anime: FRIEREN, episode: readyEpisode())] })
        let chips = rows(weekSchedule()).map { AiringRules.chip($0, held)?.text }
        #expect(chips == ["Airs Wed 20:00", "Airs Fri 22:00"])
    }

    @Test func neverTicksAnAppointmentThatHasNotHappenedYet() {
        let page = home { $0.new_this_week = [.init(anime: FRIEREN, episode: readyEpisode(id: 9501, number: 11, watched: true))] }
        let week = rows(weekSchedule())
        #expect(AiringRules.episodeText(week[0]) == "Episode 12")
        #expect(AiringRules.availability(week[0], AiringRules.holdings(page)) != .watched)
    }

    @Test func ticksAnAppointmentWhoseOwnEpisodeTheViewerHasWatched() {
        let week = rows(weekSchedule { $0.watched = true })
        let chips = week.compactMap { AiringRules.chip($0, Holdings()) }
        #expect(chips.filter { $0.text == "Watched" }.count == 1)
    }

    @Test func showsTheNextBroadcastNotOneThatAiredYesterday() {
        var days = datedDays(wednesday)
        let frieren = with(FRIEREN) { $0.list_status = .watching }
        days[dayIndex(days, 6, wednesday)].entries = [scheduleEntry(frieren, time: "20:00", episode: 12, following: true)]
        days[dayIndex(days, -1, wednesday)].entries = [scheduleEntry(frieren, time: "20:00", episode: 11, following: true, watched: true)]
        let week = rows(emptySchedule(days: days))
        #expect(week.map(AiringRules.episodeText) == ["Episode 12"])
        #expect(AiringRules.dayText(week[0]) == AiringRules.weekdayLabels[(2 + 6) % 7])
        #expect(week[0].watched == false)
    }

    @Test func keepsTomorrowsBroadcastAsTomorrowsAppointment() {
        var days = datedDays(wednesday)
        days[dayIndex(days, 1, wednesday)].entries = [
            scheduleEntry(with(FRIEREN) { $0.list_status = .watching }, time: "20:00", episode: 5, following: true),
        ]
        let week = rows(emptySchedule(days: days))
        #expect(week.map(AiringRules.dayText) == ["Thursday"])
        #expect(AiringRules.episodeText(week[0]) == "Episode 5")
    }

    @Test(arguments: ["2026-10-10T10:00:00Z", "2026-10-11T10:00:00Z"])
    func onAWeekendTakesNextMondayRatherThanTheOneThatAired(_ now: String) {
        let at = date(now)
        var days = datedDays(at)
        let frieren = with(FRIEREN) { $0.list_status = .watching }
        let nextMonday = days.firstIndex { $0.date == "2026-10-12" }!
        days[0].entries = [scheduleEntry(frieren, time: "20:00", episode: 1, following: true, watched: true)]
        days[nextMonday].entries = [scheduleEntry(frieren, time: "20:00", episode: 2, following: true)]
        let week = rows(emptySchedule(days: days), now: at)
        #expect(week.map(AiringRules.episodeText) == ["Episode 2"])
        #expect(week.map(AiringRules.dayText) == ["Monday"])
        #expect(week[0].watched == false)
    }

    @Test func fallsBackToWeekdaysForAnUndatedWeek() {
        var days = (0..<7).map { ScheduleDay(date: nil, entries: [], weekday: $0) }
        days[0].entries = [scheduleEntry(with(FRIEREN) { $0.list_status = .watching }, episode: 3, following: true)]
        days[2].entries = [scheduleEntry(with(APOTHECARY) { $0.list_status = .watching }, episode: 4, following: true)]
        let week = rows(emptySchedule(days: days))
        // From Wednesday, wrapping: Wednesday's row first, then Monday's.
        #expect(week.map(\.anime.id) == [APOTHECARY.id, FRIEREN.id])
        #expect(week.map(\.tonight) == [true, false])
    }

    @Test func cutsTheListAtTwelve() {
        var days = datedDays(wednesday)
        days[dayIndex(days, 0, wednesday)].entries = (1...20).map {
            scheduleEntry(seasonRow($0, "Show \($0)") { $0.list_status = .watching }, following: true)
        }
        #expect(rows(emptySchedule(days: days)).count == 12)
    }
}

@Suite("Airing this week chips are availability only (Home.test.tsx, decision 5)")
struct AiringChipTests {
    /// Tonight's Frieren slot, already aired (the server's `watched: false`).
    func airedTonight(_ entry: inout Schemas.ScheduleEntry) {
        entry.watched = false
        entry.next_at = date("2000-01-01T19:00:00Z")
    }

    let acquisitionWords = ["Searching", "Downloading", "Preparing", "seeder", "%", "Not fetched", "on demand", "Kept"]

    func tonightChip(_ page: HomePage, _ schedule: SchedulePage) -> Chip? {
        let row = rows(schedule).first { $0.anime.id == FRIEREN.id }!
        return AiringRules.chip(row, AiringRules.holdings(page))
    }

    @Test func saysArrivingAndNothingAboutHow() throws {
        let page = home {
            $0.arriving = [Schemas.ArrivingEntry(
                anime: FRIEREN, demanded: true, episode: .init(id: 9601, number: 12), kept: false,
                progress: 0.62, seeders: 12, state: .downloading)]
        }
        let chip = try #require(tonightChip(page, weekSchedule(tonight: airedTonight)))
        #expect(chip == Chip(.arriving, "Arriving"))
        #expect(!acquisitionWords.contains { chip.text.contains($0) })
        // The panel is where the detail is.
        #expect(ArrivingRules.note(page.arriving![0]) == "62% · 12 seeders")
    }

    @Test func saysReadyForAnAiredEpisodeArcHolds() {
        let page = home { $0.new_this_week = [.init(anime: FRIEREN, episode: readyEpisode(id: 9701, number: 12))] }
        #expect(tonightChip(page, weekSchedule(tonight: airedTonight)) == Chip(.ready, "Ready"))
    }

    @Test func saysWhenAnUpcomingBroadcastAirs() {
        let week = rows(weekSchedule())
        #expect(week.map { AiringRules.chip($0, Holdings()) } == [Chip(.airing, "Airs Wed 20:00"), Chip(.soon, "Airs Fri 22:00")])
    }

    @Test func saysNothingForAnAiredEpisodeThatIsNeitherHereNorOnItsWay() {
        #expect(tonightChip(EMPTY_HOME, weekSchedule(tonight: airedTonight)) == nil)
    }

    @Test func saysWatchedOverEverythingElse() {
        let page = home { $0.new_this_week = [.init(anime: FRIEREN, episode: readyEpisode(id: 9701, number: 12))] }
        #expect(tonightChip(page, weekSchedule { $0.watched = true }) == Chip(.watched, "Watched"))
    }

    @Test func saysJustTheDayWhenTheSlotHasNoTime() {
        let week = rows(weekSchedule { $0.air_time_local = nil })
        #expect(AiringRules.airsText(week[0]) == "Airs Wed")
        #expect(week[0].time == "—")
    }
}

@Suite("Today in the schedule’s zone (schedule.test.ts)")
struct CalendarTests {
    @Test func readsTheWeekdayInTheSchedulesZone() {
        // 23:00 UTC on a Wednesday is already Thursday in Tokyo.
        let at = date("2026-09-09T23:00:00Z")
        #expect(AiringRules.weekday(in: "UTC", at: at) == 2)
        #expect(AiringRules.weekday(in: "Asia/Tokyo", at: at) == 3)
    }

    @Test func fallsBackToTheDevicesZone() {
        let at = date("2026-09-09T12:00:00Z")
        let own = AiringRules.weekday(in: TimeZone.current.identifier, at: at)
        #expect(AiringRules.weekday(in: "Not/AZone", at: at) == own)
        #expect(AiringRules.weekday(in: "", at: at) == own)
    }

    @Test func namesTodayInTheSchedulesZone() {
        let at = date("2026-09-13T23:00:00Z")
        #expect(AiringRules.today(in: "UTC", at: at) == "2026-09-13")
        #expect(AiringRules.today(in: "Asia/Tokyo", at: at) == "2026-09-14")
    }

    @Test func padsTheMonthAndTheDay() {
        #expect(AiringRules.today(in: "UTC", at: date("2027-01-05T12:00:00Z")) == "2027-01-05")
    }
}

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { concertStats } from "../src/server/domain/stats.js";
import { resetDb, testServices, user } from "./helpers.js";

const s = await testServices();
afterAll(() => s.close());
beforeEach(() => resetDb(s.db));

describe("look back stats", () => {
  it("counts past concerts per year, top artists, venues and people, and 'on this day'", async () => {
    const anna = await user(s, "anna@example.com");
    const add = async (artist: string, venue: string, startsAt: string, status = "attended") =>
      (await (await anna.api.post("/api/concerts", { artist, venue, city: "Amsterdam", startsAt, status })).json()) as { id: string };
    const a = await add("Foo Fighters", "Ziggo Dome", "2023-11-24T19:00:00Z");
    await add("foo fighters", "Ziggo Dome", "2024-06-01T19:00:00Z");
    await add("Muse", "Paradiso", "2024-07-01T19:00:00Z");
    await add("Skipped Band", "Paradiso", "2024-08-01T19:00:00Z", "skipped");
    await add("Future", "AFAS Live", "2099-01-01T19:00:00Z", "planned");
    const bob = await (await anna.api.post("/api/people", { name: "Bob" })).json();
    await anna.api.put(`/api/concerts/${a.id}/people`, { personIds: [bob.id] });

    const st = await concertStats(s.db, anna.id, new Date("2026-11-24T12:00:00Z"), "Europe/Amsterdam");
    expect(st.totals).toMatchObject({ concerts: 3, artists: 2, venues: 2, photos: 0 });
    expect(st.perYear).toEqual([
      { year: 2023, count: 1 },
      { year: 2024, count: 2 },
    ]);
    expect(st.topArtists[0]).toEqual({ name: "Foo Fighters", count: 2 });
    expect(st.topVenues[0]).toMatchObject({ name: "Ziggo Dome", count: 2 });
    expect(st.topPeople).toEqual([{ id: bob.id, name: "Bob", count: 1 }]);
    expect(st.onThisDay.map((c) => c.artist)).toEqual(["Foo Fighters"]);

    const res = await anna.api.get("/api/stats?tz=Europe/Amsterdam");
    expect(res.status).toBe(200);
    expect((await res.json()).totals.concerts).toBe(3);
  });

  it("adds ratings, places, months, weekdays, statuses, highlights and a year filter", async () => {
    const anna = await user(s, "anna@example.com");
    const add = async (b: Record<string, unknown>) =>
      (await (await anna.api.post("/api/concerts", { status: "attended", ...b })).json()) as { id: string };
    // Fri 2023-06-02, Sat 2024-06-01, Mon 2024-07-01 (Amsterdam time)
    const a = await add({ artist: "Muse", venue: "Ziggo Dome", city: "Amsterdam", country: "NL", startsAt: "2023-06-02T19:00:00Z", rating: 5 });
    const b = await add({ artist: "muse", venue: "Paradiso", city: "Amsterdam", country: "NL", startsAt: "2024-06-01T19:00:00Z", rating: 3 });
    const c = await add({ artist: "Blur", venue: "Wembley", city: "London", country: "UK", startsAt: "2024-07-01T19:00:00Z" });
    await add({ artist: "Gone", startsAt: "2024-08-01T19:00:00Z", status: "cancelled" });
    await add({ artist: "Future", startsAt: "2099-01-01T19:00:00Z", status: "attending" });
    const bob = await (await anna.api.post("/api/people", { name: "Bob" })).json();
    const eve = await (await anna.api.post("/api/people", { name: "Eve" })).json();
    await anna.api.put(`/api/concerts/${a.id}/people`, { personIds: [bob.id] });
    await anna.api.put(`/api/concerts/${b.id}/people`, { personIds: [bob.id, eve.id] });

    const now = new Date("2026-11-24T12:00:00Z");
    const st = await concertStats(s.db, anna.id, now, "Europe/Amsterdam");
    expect(st.year).toBeNull();
    expect(st.totals).toMatchObject({ concerts: 3, artists: 2, venues: 3, cities: 2, countries: 2, people: 2, upcoming: 1 });
    expect(st.ratings).toEqual({ average: 4, rated: 2, distribution: [0, 0, 1, 0, 1] });
    expect(st.topRated.map((r) => [r.id, r.rating])).toEqual([[a.id, 5], [b.id, 3]]);
    expect(st.topCities[0]).toEqual({ name: "Amsterdam", country: "Netherlands", count: 2 });
    expect(st.topCountries).toEqual([{ name: "Netherlands", count: 2 }, { name: "United Kingdom", count: 1 }]);
    expect(st.perMonth).toHaveLength(12);
    expect(st.perMonth[5]).toBe(2); // June
    expect(st.perMonth[6]).toBe(1); // July
    expect(st.perWeekday).toEqual([1, 0, 0, 0, 1, 1, 0]); // Mon..Sun
    expect(st.byStatus).toMatchObject({ attended: 3, cancelled: 1, attending: 1 });
    expect(st.first?.id).toBe(a.id);
    expect(st.latest?.id).toBe(c.id);
    expect(st.longestGap).toMatchObject({ days: 365, from: { id: a.id }, to: { id: b.id } });
    expect(st.busiestMonth).toEqual({ month: "2023-06", count: 1 });
    expect(st.years).toEqual([2023, 2024, 2099]);

    const y = await concertStats(s.db, anna.id, now, "Europe/Amsterdam", 2024);
    expect(y.year).toBe(2024);
    expect(y.totals).toMatchObject({ concerts: 2, artists: 2, newArtists: 1, cities: 2, people: 2, upcoming: 0 });
    expect(y.perYear).toEqual([{ year: 2023, count: 1 }, { year: 2024, count: 2 }]); // always all years
    expect(y.byStatus).toMatchObject({ attended: 2, cancelled: 1 });
    expect(y.first?.id).toBe(b.id);

    const res = await anna.api.get("/api/stats?tz=Europe/Amsterdam&year=2024");
    expect((await res.json()).totals.concerts).toBe(2);
    expect((await (await anna.api.get("/api/stats?year=nope")).json()).year).toBeNull();
  });

  it("only counts the user's own concerts", async () => {
    const anna = await user(s, "anna@example.com");
    const bob = await user(s, "bob@example.com");
    await anna.api.post("/api/concerts", { artist: "X", startsAt: "2020-01-01T19:00:00Z", status: "attended" });
    expect((await concertStats(s.db, bob.id)).totals.concerts).toBe(0);
  });
});

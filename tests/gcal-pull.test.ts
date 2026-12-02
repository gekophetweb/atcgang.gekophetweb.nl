import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { concertMembers, concerts, gcalConnections, gcalLinks, photos } from "../src/server/db/schema.js";
import { GoogleGoneError } from "../src/server/gcal/google.js";
import { syncUser } from "../src/server/gcal/sync.js";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import { connectActive } from "./gcal-helpers.js";
import { resetDb, testServices, user } from "./helpers.js";

const fake = new FakeGoogleCalendar();
const s = await testServices({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" }, { google: fake });
afterAll(() => s.close());
beforeEach(async () => {
  await resetDb(s.db);
  s.jobs.queue.length = 0;
  for (const id of ["cal", "cal-b"]) {
    fake.removeCalendar(id);
    fake.addCalendar({ id, summary: "Concerts", timeZone: "Europe/Amsterdam" });
  }
});

type U = Awaited<ReturnType<typeof user>>;
type ConcertView = { id: string; artist: string; title: string | null; venue: string; status: string; notes: string; myRole: string; photoCount: number; startsAt: string };

const day = 86400_000;
const future = (days = 30) => new Date(Date.now() + days * day).toISOString();

async function create(u: U, over: Record<string, unknown> = {}) {
  const res = await u.api.post("/api/concerts", {
    artist: "Foo Fighters",
    venue: "Ziggo Dome",
    city: "Amsterdam",
    country: "NL",
    startsAt: future(),
    ...over,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; startsAt: string };
}

async function inviteAndAccept(owner: U, guest: U, id: string) {
  const inv = await (await owner.api.post(`/api/concerts/${id}/invites`, { role: "editor" })).json();
  const token = inv.url.split("/invite/")[1];
  expect((await guest.api.post(`/api/invites/${token}/accept`)).status).toBe(200);
}

const sync = (u: U) => syncUser(s.gcal.deps, u.id);
const list = async (u: U) => (await (await u.api.get("/api/concerts")).json()) as ConcertView[];
const events = (cal = "cal") => fake.events(cal);
const links = () => s.db.select().from(gcalLinks);

async function connectedUser(email: string, cal = "cal") {
  const u = await user(s, email);
  await connectActive(s, u, cal);
  return u;
}

const timed = (start: string, hours = 3) => ({
  start: { dateTime: start },
  end: { dateTime: new Date(new Date(start).getTime() + hours * 3600_000).toISOString() },
});

/**
 * Splits the fake's next full read into two pages; asking for the second page throws `pageError` once.
 * Later calls behave normally.
 */
async function withTwoPages(pageError: Error, run: () => Promise<unknown>) {
  const original = fake.listEvents.bind(fake);
  let failed = false;
  fake.listEvents = async (token, calendarId, p) => {
    if (failed) return original(token, calendarId, p);
    if (p.pageToken) {
      failed = true;
      throw pageError;
    }
    const all = await original(token, calendarId, p);
    return { items: all.items.slice(0, 1), nextPageToken: "page-2" };
  };
  try {
    await run();
  } finally {
    fake.listEvents = original;
  }
}

/** Lists events in reverse order while `run` runs. */
async function withReversedListing(run: () => Promise<unknown>) {
  const original = fake.listEvents.bind(fake);
  fake.listEvents = async (token, calendarId, p) => {
    const page = await original(token, calendarId, p);
    return { ...page, items: [...page.items].reverse() };
  };
  try {
    await run();
  } finally {
    fake.listEvents = original;
  }
}

describe("google calendar pull", () => {
  it("imports a new event as an owned concert", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse", location: "Ziggo Dome, Amsterdam", ...timed("2026-12-05T19:00:00Z") });
    await sync(anna);
    const [c, ...rest] = await list(anna);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ artist: "Muse", venue: "Ziggo Dome", status: "planned", myRole: "owner" });
    expect(await links()).toHaveLength(1);
    expect(events()).toHaveLength(1);
  });

  it("first sync imports past events as attended", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse", ...timed("2024-06-01T19:00:00Z") });
    await sync(anna);
    expect((await list(anna)).map((c) => c.status)).toEqual(["attended"]);
  });

  it("import ignores the new-account daily limit", async () => {
    const anna = await connectedUser("anna@example.com");
    for (let i = 0; i < 30; i++) fake.userAdds("cal", { summary: `Band ${i}`, ...timed(future(i + 1)) });
    await sync(anna);
    expect(await list(anna)).toHaveLength(30);
  });

  it("pull ignores events the app wrote", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    fake.calls.length = 0;
    await sync(anna);
    expect(await list(anna)).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(fake.calls).not.toContain("insertEvent");
    expect(fake.calls).not.toContain("patchEvent");
  });

  it("pull skips non-default event types", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Bob's birthday", eventType: "birthday", start: { date: "2026-12-05" }, end: { date: "2026-12-06" } });
    await sync(anna);
    expect(await list(anna)).toEqual([]);
  });

  it("pull skips events without a start", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse" });
    await sync(anna);
    expect(await list(anna)).toEqual([]);
  });

  it("matches an existing owned concert instead of duplicating", async () => {
    const anna = await connectedUser("anna@example.com");
    // 21:00 in Amsterdam
    const c = await create(anna, { artist: "Muse", startsAt: "2026-12-05T20:00:00Z" });
    fake.userAdds("cal", { summary: "muse", ...timed("2026-12-05T19:00:00Z") });
    await sync(anna);
    const all = await list(anna);
    expect(all.map((x) => x.id)).toEqual([c.id]);
    expect(all[0]!.startsAt).toBe(c.startsAt);
    expect(events()).toHaveLength(1);
    const [link] = await links();
    expect(link!.concertId).toBe(c.id);
    expect(link!.eventId).toBe(events()[0]!.id);
  });

  it("matches on the local date of the calendar's time zone", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse", startsAt: "2026-12-06T19:00:00Z" });
    // 23:30Z on Dec 5 is 00:30 on Dec 6 in Amsterdam: the same local day as the concert
    fake.userAdds("cal", { summary: "Muse", ...timed("2026-12-05T23:30:00Z") });
    await sync(anna);
    expect((await list(anna)).map((x) => x.id)).toEqual([c.id]);
    expect(events()).toHaveLength(1);
  });

  it("prefers an invited concert when matching", async () => {
    const anna = await user(s, "anna@example.com");
    const bob = await user(s, "bob@example.com");
    const theirs = await create(bob, { artist: "Muse", title: "Will of the People", startsAt: "2026-12-05T19:00:00Z" });
    await inviteAndAccept(bob, anna, theirs.id);
    await connectActive(s, anna, "cal");
    fake.userAdds("cal", { summary: "Muse", ...timed("2026-12-05T18:00:00Z") });
    await sync(anna);
    expect((await list(anna)).map((x) => x.id)).toEqual([theirs.id]);
    const [ev, ...rest] = events();
    expect(rest).toEqual([]);
    expect(ev!.summary).toBe("Muse – Will of the People");
    expect(ev!.start?.dateTime).toBe("2026-12-05T19:00:00.000Z");
    expect(ev!.extendedProperties?.private?.atcgangConcertId).toBe(theirs.id);
  });

  it("reconnect relinks by private property", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    expect((await anna.api.del("/api/gcal")).status).toBe(204);
    await connectActive(s, anna, "cal");
    fake.calls.length = 0;
    await sync(anna);
    expect(await list(anna)).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(await links()).toHaveLength(1);
    expect(fake.calls).not.toContain("insertEvent");
  });

  it("an event carrying our concert id takes over a link to another event", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse" });
    await sync(anna);
    const [old] = events();
    // A copy written by a reconcile that stopped before it saved the link.
    const copy = fake.userAdds("cal", { ...old!, id: undefined });
    await sync(anna);
    expect(await list(anna)).toHaveLength(1);
    expect(events().map((e) => e.id)).toEqual([copy.id]);
    const [link, ...rest] = await links();
    expect(rest).toEqual([]);
    expect(link).toMatchObject({ concertId: c.id, eventId: copy.id, etag: copy.etag });
  });

  it("Google edit updates the concert", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    fake.userEdits("cal", events()[0]!.id, { location: "Paradiso, Amsterdam" });
    fake.calls.length = 0;
    await sync(anna);
    expect((await list(anna))[0]!.venue).toBe("Paradiso");
    expect(fake.calls).not.toContain("patchEvent");
    fake.calls.length = 0;
    await sync(anna);
    expect(fake.calls).not.toContain("patchEvent");
  });

  it("newest wins: app edit after Google edit keeps the app", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse" });
    await sync(anna);
    fake.userEdits("cal", events()[0]!.id, { summary: "Coldplay", updated: new Date(Date.now() - 60_000).toISOString() });
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "front row" })).status).toBe(200);
    await sync(anna);
    expect((await list(anna))[0]).toMatchObject({ artist: "Muse", notes: "front row" });
    expect(events()[0]).toMatchObject({ summary: "Muse", description: "front row" });
  });

  it("newest wins: Google edit after app edit wins", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse" });
    await sync(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "front row" })).status).toBe(200);
    fake.userEdits("cal", events()[0]!.id, { summary: "Coldplay", updated: new Date(Date.now() + 60_000).toISOString() });
    fake.calls.length = 0;
    await sync(anna);
    expect((await list(anna))[0]).toMatchObject({ artist: "Coldplay", notes: "" });
    expect(events()[0]).toMatchObject({ summary: "Coldplay" });
    expect(fake.calls).not.toContain("patchEvent");
  });

  it("Google edit on invited concert is overwritten", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const c = await create(bob, { artist: "Muse" });
    await inviteAndAccept(bob, anna, c.id);
    await sync(anna);
    fake.userEdits("cal", events()[0]!.id, { location: "Paradiso, Amsterdam", updated: future(1) });
    await sync(anna);
    expect((await list(anna))[0]!.venue).toBe("Ziggo Dome");
    expect(events()[0]!.location).toBe("Ziggo Dome, Amsterdam, Netherlands");
  });

  it("deleting an upcoming owned event cancels the concert", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    expect((await list(anna)).map((c) => c.status)).toEqual(["cancelled"]);
    expect(await links()).toEqual([]);
    await sync(anna);
    expect(events()).toEqual([]);
  });

  it("deleting a past owned event leaves the concert alone", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { startsAt: "2024-06-01T19:00:00Z", status: "attended" });
    await s.db.insert(photos).values({ concertId: c.id, uploaderId: anna.id, storageKey: "k", bytes: 1, mime: "image/jpeg" });
    await sync(anna);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    await sync(anna);
    expect(await list(anna)).toMatchObject([{ status: "attended", photoCount: 1 }]);
    expect(events()).toEqual([]);
    expect(await links()).toMatchObject([{ concertId: c.id, removedByUser: true }]);
  });

  it("deleting an invited concert's event stops syncing it for me only", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await connectedUser("bob@example.com", "cal-b");
    const c = await create(bob);
    await inviteAndAccept(bob, anna, c.id);
    await sync(anna);
    await sync(bob);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    await sync(anna);
    await sync(bob);
    expect(events()).toEqual([]);
    expect(events("cal-b")).toHaveLength(1);
    const [concert] = await s.db.select().from(concerts);
    expect(concert!.status).toBe("planned");
    expect(await s.db.select().from(concertMembers).where(eq(concertMembers.concertId, c.id))).toHaveLength(2);
    const [mine] = await s.db.select().from(gcalLinks).where(eq(gcalLinks.userId, anna.id));
    expect(mine!.removedByUser).toBe(true);
  });

  it("re-adding a deleted owned event in Google revives the concert", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    await sync(anna);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    expect((await list(anna))[0]!.status).toBe("cancelled");
    const again = fake.userAdds("cal", { summary: "Muse", ...timed("2026-12-05T19:00:00Z") });
    await sync(anna);
    await sync(anna);
    expect(await list(anna)).toMatchObject([{ id: c.id, status: "planned" }]);
    expect(events().map((e) => e.id)).toEqual([again.id]);
    expect(await links()).toMatchObject([{ concertId: c.id, eventId: again.id, removedByUser: false }]);
  });

  it("an event carrying our id revives an owned cancelled concert", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse" });
    await sync(anna);
    const [ev] = events();
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { status: "skipped" })).status).toBe(200);
    await sync(anna);
    expect(events()).toEqual([]);
    const back = fake.userAdds("cal", { ...ev!, id: undefined });
    await sync(anna);
    expect(await list(anna)).toMatchObject([{ id: c.id, status: "planned" }]);
    expect(events().map((e) => e.id)).toEqual([back.id]);
  });

  it("an invited cancelled concert is not matched: the event is imported and stays", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const theirs = await create(bob, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    await inviteAndAccept(bob, anna, theirs.id);
    expect((await bob.api.patch(`/api/concerts/${theirs.id}`, { status: "cancelled" })).status).toBe(200);
    const added = fake.userAdds("cal", { summary: "Muse", ...timed("2026-12-05T19:00:00Z") });
    await sync(anna);
    await sync(anna);
    const mine = (await list(anna)).filter((c) => c.id !== theirs.id);
    expect(mine).toMatchObject([{ artist: "Muse", status: "planned", myRole: "owner" }]);
    expect(events().map((e) => e.id)).toEqual([added.id]);
    const [theirsNow] = await s.db.select().from(concerts).where(eq(concerts.id, theirs.id));
    expect(theirsNow!.status).toBe("cancelled");
  });

  it("an event carrying the id of an invited cancelled concert is not relinked", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const theirs = await create(bob, { artist: "Muse" });
    await inviteAndAccept(bob, anna, theirs.id);
    await sync(anna);
    const [ev] = events();
    expect((await bob.api.patch(`/api/concerts/${theirs.id}`, { status: "cancelled" })).status).toBe(200);
    await sync(anna);
    const back = fake.userAdds("cal", { ...ev!, id: undefined });
    await sync(anna);
    await sync(anna);
    const mine = (await list(anna)).filter((c) => c.id !== theirs.id);
    expect(mine).toMatchObject([{ status: "planned", myRole: "owner" }]);
    expect(events().map((e) => e.id)).toEqual([back.id]);
  });

  it("a Google edit to a shared owned concert queues a sync for the other connected members", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await connectedUser("bob@example.com", "cal-b");
    const carl = await user(s, "carl@example.com");
    const c = await create(anna);
    await inviteAndAccept(anna, bob, c.id);
    await inviteAndAccept(anna, carl, c.id);
    await sync(anna);
    fake.userEdits("cal", events()[0]!.id, { location: "Paradiso, Amsterdam" });
    s.jobs.queue.length = 0;
    await sync(anna);
    expect(s.jobs.queue.map((j) => [j.name, j.data.userId, j.key])).toEqual([["gcal-sync", bob.id, `gcal:${bob.id}`]]);
    expect(s.jobs.queue[0]!.runAt).toBeGreaterThan(Date.now());
  });

  for (const order of ["listing order", "reversed listing"]) {
    it(`two events carrying our id in one listing settle on one (${order})`, async () => {
      const anna = await connectedUser("anna@example.com");
      const c = await create(anna, { artist: "Muse" });
      await sync(anna);
      const [first] = events();
      const copy = fake.userAdds("cal", { ...first!, id: undefined });
      fake.expireSyncTokens();
      const run = () => sync(anna);
      await (order === "reversed listing" ? withReversedListing(run) : run());
      await sync(anna);
      expect(await list(anna)).toMatchObject([{ id: c.id, status: "planned" }]);
      expect(events().map((e) => e.id)).toEqual([copy.id]);
      expect(await links()).toMatchObject([{ concertId: c.id, eventId: copy.id, removedByUser: false }]);
    });
  }

  it("re-adding a removed past owned event on the same day syncs it again", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse", startsAt: "2024-06-01T19:00:00Z", status: "attended" });
    await sync(anna);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    const again = fake.userAdds("cal", { summary: "muse", ...timed("2024-06-01T18:00:00Z") });
    await sync(anna);
    expect(await list(anna)).toMatchObject([{ id: c.id, status: "attended" }]);
    expect(await links()).toMatchObject([{ concertId: c.id, eventId: again.id, removedByUser: false }]);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "great show" })).status).toBe(200);
    await sync(anna);
    expect(events()).toMatchObject([{ id: again.id, description: "great show" }]);
  });

  it("re-adding a removed past owned event with our id syncs it again", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse", startsAt: "2024-06-01T19:00:00Z", status: "attended" });
    await sync(anna);
    const [old] = events();
    fake.userDeletes("cal", old!.id);
    await sync(anna);
    const again = fake.userAdds("cal", { ...old!, id: undefined });
    await sync(anna);
    expect(await list(anna)).toMatchObject([{ id: c.id, status: "attended" }]);
    expect(await links()).toMatchObject([{ concertId: c.id, eventId: again.id, removedByUser: false }]);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "great show" })).status).toBe(200);
    await sync(anna);
    expect(events()).toMatchObject([{ id: again.id, description: "great show" }]);
  });

  it("restoring a removed invited concert's event resumes syncing with the app version", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const c = await create(bob, { artist: "Muse" });
    await inviteAndAccept(bob, anna, c.id);
    await sync(anna);
    const [old] = events();
    fake.userDeletes("cal", old!.id);
    await sync(anna);
    expect(await links()).toMatchObject([{ removedByUser: true }]);
    fake.userAdds("cal", { ...old!, status: "confirmed", location: "Paradiso, Amsterdam" });
    await sync(anna);
    expect(await links()).toMatchObject([{ concertId: c.id, eventId: old!.id, removedByUser: false }]);
    expect(events()).toMatchObject([{ id: old!.id, location: "Ziggo Dome, Amsterdam, Netherlands" }]);
    expect((await list(anna))[0]!.venue).toBe("Ziggo Dome");
  });

  it("expired sync token falls back to full read without duplicates", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    fake.userAdds("cal", { summary: "Muse", ...timed(future(3)) });
    await sync(anna);
    fake.expireSyncTokens();
    await sync(anna);
    expect(await list(anna)).toHaveLength(2);
    expect(events()).toHaveLength(2);
    const [conn] = await s.db.select().from(gcalConnections);
    expect(conn!.syncToken).toBeTruthy();
  });

  it("saves the sync token only after every page", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse", ...timed(future(3)) });
    fake.userAdds("cal", { summary: "Coldplay", ...timed(future(4)) });
    await withTwoPages(new Error("boom"), async () => {
      await expect(sync(anna)).rejects.toThrow("boom");
    });
    const [conn] = await s.db.select().from(gcalConnections);
    expect(conn!.syncToken).toBeNull();
    await sync(anna);
    expect(await list(anna)).toHaveLength(2);
  });

  it("an expired page token falls back to a full read without duplicates", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse", ...timed(future(3)) });
    fake.userAdds("cal", { summary: "Coldplay", ...timed(future(4)) });
    await withTwoPages(new GoogleGoneError("gone"), () => sync(anna));
    expect((await list(anna)).map((c) => c.artist)).toEqual(["Muse", "Coldplay"]);
    expect(events()).toHaveLength(2);
  });

  it("recurring events become one concert per instance", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { id: "x_1", summary: "Residency", ...timed(future(3)) });
    fake.userAdds("cal", { id: "x_2", summary: "Residency", ...timed(future(10)) });
    await sync(anna);
    expect(await list(anna)).toHaveLength(2);
    expect((await links()).map((l) => l.eventId).sort()).toEqual(["x_1", "x_2"]);
  });

  it("with both twins, the user's own event goes to their owned concert and stays", async () => {
    const anna = await user(s, "anna@example.com");
    const bob = await user(s, "bob@example.com");
    const mine = await create(anna, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    const theirs = await create(bob, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    await inviteAndAccept(bob, anna, theirs.id);
    const own = fake.userAdds("cal", { summary: "Muse", ...timed("2026-12-05T19:00:00Z") });
    await connectActive(s, anna, "cal");
    await sync(anna);
    await sync(anna);
    expect(events().map((e) => e.id)).toEqual([own.id]);
    const [link, ...rest] = await links();
    expect(rest).toEqual([]);
    expect(link).toMatchObject({ concertId: mine.id, eventId: own.id });
  });

  it("an event carrying the id of a concert the user is not a member of is skipped", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const theirs = await create(bob, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    fake.userAdds("cal", {
      summary: "Muse",
      ...timed("2026-12-05T19:00:00Z"),
      extendedProperties: { private: { atcgangConcertId: theirs.id } },
    });
    await sync(anna);
    await sync(anna);
    expect(await list(anna)).toEqual([]);
    expect(await links()).toEqual([]);
    expect(events()).toHaveLength(1);
  });

  it("deleting the event of an already skipped concert keeps it skipped", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { status: "skipped" })).status).toBe(200);
    fake.userDeletes("cal", events()[0]!.id);
    await sync(anna);
    expect((await list(anna)).map((x) => x.status)).toEqual(["skipped"]);
  });

  it("an untitled event imports as (untitled)", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { ...timed(future(3)) });
    fake.userAdds("cal", { summary: "  ", ...timed(future(4)) });
    await sync(anna);
    expect((await list(anna)).map((c) => c.artist)).toEqual(["(untitled)", "(untitled)"]);
  });

  it("imported notes are capped at 20000 characters", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal", { summary: "Muse", description: "x".repeat(25000), ...timed(future(3)) });
    await sync(anna);
    const [c] = await s.db.select().from(concerts);
    expect(c!.notes).toHaveLength(20000);
  });
});

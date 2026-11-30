import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { gcalConnections, gcalLinks } from "../src/server/db/schema.js";
import { accessToken } from "../src/server/gcal/connection.js";
import { reconcile, syncUser } from "../src/server/gcal/sync.js";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import { connectActive } from "./gcal-helpers.js";
import { resetDb, testServices, user } from "./helpers.js";

const fake = new FakeGoogleCalendar();
const s = await testServices({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" }, { google: fake });
afterAll(() => s.close());
beforeEach(async () => {
  await resetDb(s.db);
  s.jobs.queue.length = 0;
  fake.removeCalendar("cal");
  fake.addCalendar({ id: "cal", summary: "Concerts", timeZone: "Europe/Amsterdam" });
});

type U = Awaited<ReturnType<typeof user>>;

const day = 86400_000;

async function create(u: U, over: Record<string, unknown> = {}) {
  const res = await u.api.post("/api/concerts", {
    artist: "Foo Fighters",
    venue: "Ziggo Dome",
    city: "Amsterdam",
    country: "NL",
    startsAt: new Date(Date.now() + 30 * day).toISOString(),
    ...over,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function inviteAndAccept(owner: U, guest: U, id: string) {
  const inv = await (await owner.api.post(`/api/concerts/${id}/invites`, { role: "editor" })).json();
  const token = inv.url.split("/invite/")[1];
  expect((await guest.api.post(`/api/invites/${token}/accept`)).status).toBe(200);
}

/** Queues a sync for the users and runs it through the job queue. */
async function sync(...users: U[]) {
  await s.gcal.touchUsers(users.map((u) => u.id));
  await s.jobs.drain(Date.now() + 10_000);
}

const events = () => fake.events("cal");
const concertIds = () => events().map((e) => e.extendedProperties?.private?.atcgangConcertId);

async function connectedUser(email: string) {
  const u = await user(s, email);
  await connectActive(s, u, "cal");
  return u;
}

describe("google calendar push", () => {
  it("pushes owned concerts", async () => {
    const anna = await connectedUser("anna@example.com");
    const a = await create(anna, { artist: "Muse", title: "Will of the People" });
    const b = await create(anna, { artist: "Foo Fighters" });
    await sync(anna);
    expect(events().map((e) => e.summary).sort()).toEqual(["Foo Fighters", "Muse – Will of the People"]);
    expect(concertIds().sort()).toEqual([a.id, b.id].sort());
    expect(events()[0]!.start?.timeZone).toBe("Europe/Amsterdam");
    expect(await s.db.select().from(gcalLinks)).toHaveLength(2);
  });

  it("pushes accepted invite concerts", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const c = await create(bob, { artist: "Muse" });
    await inviteAndAccept(bob, anna, c.id);
    await sync(anna);
    expect(concertIds()).toEqual([c.id]);
  });

  it("edits are pushed once", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "front row" })).status).toBe(200);
    await syncUser(s.gcal.deps, anna.id);
    expect(events()[0]!.description).toBe("front row");
    fake.calls.length = 0;
    await syncUser(s.gcal.deps, anna.id);
    expect(fake.calls).not.toContain("patchEvent");
    expect(fake.calls).not.toContain("insertEvent");
  });

  it("rating-only edit does not patch", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { rating: 4 })).status).toBe(200);
    fake.calls.length = 0;
    await syncUser(s.gcal.deps, anna.id);
    expect(fake.calls).not.toContain("patchEvent");
  });

  it("cancelled and skipped are removed and come back", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    const first = events()[0]!.id;
    for (const status of ["cancelled", "skipped"]) {
      expect((await anna.api.patch(`/api/concerts/${c.id}`, { status })).status).toBe(200);
      await syncUser(s.gcal.deps, anna.id);
      expect(events()).toHaveLength(0);
      expect(await s.db.select().from(gcalLinks)).toHaveLength(0);
      expect((await anna.api.patch(`/api/concerts/${c.id}`, { status: "planned" })).status).toBe(200);
      await syncUser(s.gcal.deps, anna.id);
      expect(concertIds()).toEqual([c.id]);
    }
    expect(events()[0]!.id).not.toBe(first);
  });

  it("leaving an invited concert removes it from my calendar", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const c = await create(bob);
    await inviteAndAccept(bob, anna, c.id);
    await sync(anna);
    expect(events()).toHaveLength(1);
    expect((await anna.api.del(`/api/concerts/${c.id}/members/${anna.id}`)).status).toBe(204);
    await sync(anna);
    expect(events()).toHaveLength(0);
    expect(await s.db.select().from(gcalLinks)).toHaveLength(0);
  });

  it("deleted concert's event is deleted", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    expect((await anna.api.del(`/api/concerts/${c.id}`)).status).toBe(204);
    const [orphan] = await s.db.select().from(gcalLinks);
    expect(orphan!.concertId).toBeNull();
    await sync(anna);
    expect(events()).toHaveLength(0);
    expect(await s.db.select().from(gcalLinks)).toHaveLength(0);
  });

  it("invited twin is not pushed", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const mine = await create(anna, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    await sync(anna);
    // 23:30 in Amsterdam: the same local day
    const theirs = await create(bob, { artist: "muse", startsAt: "2026-12-05T22:30:00Z" });
    await inviteAndAccept(bob, anna, theirs.id);
    await sync(anna);
    expect(concertIds()).toEqual([mine.id]);
  });

  it("invited concert on the same day is pushed when my twin is not linked", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const mine = await create(anna, { artist: "Muse", startsAt: "2026-12-05T19:00:00Z" });
    await sync(anna);
    await s.db.update(gcalLinks).set({ removedByUser: true }).where(eq(gcalLinks.concertId, mine.id));
    const theirs = await create(bob, { artist: "muse", startsAt: "2026-12-05T22:30:00Z" });
    await inviteAndAccept(bob, anna, theirs.id);
    await sync(anna);
    expect(concertIds().sort()).toEqual([mine.id, theirs.id].sort());
  });

  it("patch on vanished event recreates it", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    const [gone] = events();
    fake.userDeletes("cal", gone!.id);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { notes: "again" })).status).toBe(200);
    // Push alone: a pull would see the deletion first and cancel the concert.
    const [conn] = await s.db.select().from(gcalConnections).where(eq(gcalConnections.userId, anna.id));
    const failures = { count: 0 };
    await reconcile(s.gcal.deps, conn!, await accessToken(s.gcal.deps, anna.id), failures);
    expect(failures.count).toBe(0);
    const [now] = events();
    expect(now!.id).not.toBe(gone!.id);
    expect(now!.description).toBe("again");
    const [link] = await s.db.select().from(gcalLinks).where(eq(gcalLinks.concertId, c.id));
    expect(link!.eventId).toBe(now!.id);
    expect(link!.etag).toBe(now!.etag);
  });

  it("removed-by-user links are left alone", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await s.db.insert(gcalLinks).values({ userId: anna.id, concertId: c.id, eventId: "gone", removedByUser: true });
    await sync(anna);
    expect(events()).toHaveLength(0);
    expect(await s.db.select().from(gcalLinks)).toHaveLength(1);
  });

  it("sync without an active connection does nothing", async () => {
    const anna = await user(s, "anna@example.com");
    await create(anna);
    fake.calls.length = 0;
    await syncUser(s.gcal.deps, anna.id);
    expect(fake.calls).toEqual([]);
  });

  it("gcal-sync-all queues a sync for every active connection", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    s.jobs.queue.length = 0;
    await s.jobs.send("gcal-sync-all", {});
    await s.jobs.drain(Date.now() + 10_000);
    expect(events()).toHaveLength(1);
  });
});

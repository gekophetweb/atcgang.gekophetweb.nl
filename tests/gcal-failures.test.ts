import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { concerts, gcalConnections, gcalLinks, notifications } from "../src/server/db/schema.js";
import { GoogleAuthError, GoogleError, GoogleNotFoundError } from "../src/server/gcal/google.js";
import { syncUser } from "../src/server/gcal/sync.js";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import { connect, connectActive, gcalCallback, startConnect } from "./gcal-helpers.js";
import { resetDb, testServices, user } from "./helpers.js";

const fake = new FakeGoogleCalendar();
const s = await testServices({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" }, { google: fake });
afterAll(() => s.close());
beforeEach(async () => {
  await resetDb(s.db);
  s.jobs.queue.length = 0;
  fake.restoreAccess();
  fake.calls.length = 0;
  for (const id of ["cal1", "cal2"]) {
    fake.removeCalendar(id);
    fake.addCalendar({ id, summary: id, timeZone: "Europe/Amsterdam" });
  }
});

type U = Awaited<ReturnType<typeof user>>;

const future = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();

async function create(u: U, over: Record<string, unknown> = {}) {
  const res = await u.api.post("/api/concerts", {
    artist: "Foo Fighters",
    venue: "Ziggo Dome",
    city: "Amsterdam",
    country: "NL",
    startsAt: future(30),
    ...over,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

const sync = (u: U) => syncUser(s.gcal.deps, u.id);
const conn = async (u: U) => (await s.db.select().from(gcalConnections).where(eq(gcalConnections.userId, u.id)))[0]!;
const links = () => s.db.select().from(gcalLinks);
const reconnectNotes = (u: U) => s.db.select().from(notifications).where(eq(notifications.userId, u.id));

async function connectedUser(email: string, cal = "cal1") {
  const u = await user(s, email);
  await connectActive(s, u, cal);
  return u;
}

describe("google calendar change calendar", () => {
  it("moves linked events to the new calendar", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna, { artist: "Muse" });
    await create(anna, { artist: "Coldplay" });
    await sync(anna);
    const ids = fake.events("cal1").map((e) => e.id).sort();
    expect(ids).toHaveLength(2);
    const stray = fake.userAdds("cal1", { summary: "Dentist" });

    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    expect(fake.events("cal2").map((e) => e.id).sort()).toEqual(ids);
    expect(fake.events("cal1").map((e) => e.id)).toEqual([stray.id]);

    await sync(anna);
    expect(fake.events("cal2")).toHaveLength(2);
    expect(await links()).toHaveLength(2);
    expect((await conn(anna)).calendarId).toBe("cal2");
  });

  it("keeps removed-by-user links without moving them, so they are not pushed again", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    await s.db.update(gcalLinks).set({ removedByUser: true });

    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    expect(await links()).toMatchObject([{ removedByUser: true }]);
    expect(fake.calls).not.toContain("moveEvent");
    await sync(anna);
    expect(fake.events("cal2")).toHaveLength(0);
  });

  it("imports what the new calendar already has without duplicating", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna, { artist: "Muse", startsAt: "2026-12-05T19:00:00.000Z" });
    await sync(anna);
    expect(fake.events("cal1")).toHaveLength(1);
    // The new calendar already holds the same show, added by hand.
    fake.userAdds("cal2", {
      summary: "Muse",
      start: { dateTime: "2026-12-05T19:00:00Z" },
      end: { dateTime: "2026-12-05T22:00:00Z" },
    });
    // The old event vanishes, so the move can't carry it.
    fake.userDeletes("cal1", fake.events("cal1")[0]!.id);
    await sync(anna);
    await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" });
    await sync(anna);
    await sync(anna);

    expect(fake.events("cal2")).toHaveLength(1);
    expect(await s.db.select().from(concerts)).toHaveLength(1);
    const all = await links();
    expect(all).toHaveLength(1);
    expect(all[0]!.concertId).toBe(c.id);
  });

  it("a move that fails halfway pauses sync and finishes when picked again", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna, { artist: "Muse" });
    await create(anna, { artist: "Coldplay" });
    await sync(anna);
    fake.calls.length = 0;
    // First move succeeds, second fails: queue the failure behind one successful call.
    const original = fake.moveEvent.bind(fake);
    let n = 0;
    fake.moveEvent = async (...a) => {
      if (++n === 2) throw new Error("boom");
      return original(...a);
    };
    let res;
    try {
      res = await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" });
    } finally {
      fake.moveEvent = original;
    }
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Moving events to the new calendar failed. Pick the calendar again to finish." });
    expect(await conn(anna)).toMatchObject({ status: "pending", calendarId: "cal1" });

    await sync(anna);
    expect((await s.db.select().from(concerts)).map((c) => c.status)).toEqual(["planned", "planned"]);
    expect((await links()).some((l) => l.removedByUser)).toBe(false);

    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    await sync(anna);
    await sync(anna);
    expect(fake.events("cal2")).toHaveLength(2);
    expect(fake.events("cal1")).toHaveLength(0);
    const all = await s.db.select().from(concerts);
    expect(all).toHaveLength(2);
    expect(all.every((c) => c.status === "planned")).toBe(true);
    expect(await links()).toHaveLength(2);
  });

  it("drops the old links and re-pushes when the old calendar is gone", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    fake.removeCalendar("cal1");
    await sync(anna);
    expect((await conn(anna)).status).toBe("calendar_unavailable");

    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    expect(await links()).toHaveLength(0);
    expect(fake.calls).not.toContain("moveEvent");
    expect((await conn(anna)).status).toBe("active");
    await sync(anna);
    expect(fake.events("cal2")).toHaveLength(1);
    expect(await links()).toHaveLength(1);
  });

  it("drops links when moving finds the source calendar gone", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await sync(anna);
    fake.removeCalendar("cal1");

    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    expect(await links()).toHaveLength(0);
    await sync(anna);
    expect(fake.events("cal2")).toHaveLength(1);
  });
});

describe("google calendar failures", () => {
  it("a revoked token marks needs_reconnect and notifies once", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    fake.revokeAll();
    await sync(anna);
    expect(await conn(anna)).toMatchObject({
      status: "needs_reconnect",
      lastError: "Google access was revoked. Reconnect to keep syncing.",
    });
    expect(await reconnectNotes(anna)).toHaveLength(1);
    expect((await reconnectNotes(anna))[0]).toMatchObject({ type: "gcal_reconnect", payload: {} });
    expect((await conn(anna)).reconnectNotifiedAt).not.toBeNull();

    await expect(sync(anna)).resolves.toBeUndefined();
    // An inactive connection isn't synced at all, and still only one notification exists.
    expect(await reconnectNotes(anna)).toHaveLength(1);
  });

  it("an auth error on an active connection doesn't notify twice", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.revokeAll();
    await sync(anna);
    await s.db.update(gcalConnections).set({ status: "active" }).where(eq(gcalConnections.userId, anna.id));
    await expect(sync(anna)).resolves.toBeUndefined();
    expect(await reconnectNotes(anna)).toHaveLength(1);
  });

  it("a removed calendar marks calendar_unavailable", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.removeCalendar("cal1");
    await expect(sync(anna)).resolves.toBeUndefined();
    expect(await conn(anna)).toMatchObject({
      status: "calendar_unavailable",
      lastError: "The chosen calendar is gone or no longer writable. Pick another calendar.",
    });
    expect(await reconnectNotes(anna)).toHaveLength(1);
  });

  it("a vanished single event is not mistaken for a missing calendar", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    await sync(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { venue: "AFAS Live" })).status).toBe(200);
    fake.failNext("patchEvent", new GoogleNotFoundError("no event"));
    await sync(anna);
    expect((await conn(anna)).status).toBe("active");
    expect(fake.events("cal1")).toHaveLength(2);
    expect(await reconnectNotes(anna)).toHaveLength(0);
  });

  it("a transient error is recorded and rethrown, then cleared", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.failNext("listEvents", new GoogleError("Google 503: backend error", 503));
    await expect(sync(anna)).rejects.toThrow("Google 503: backend error");
    expect(await conn(anna)).toMatchObject({ status: "active", lastError: "Google 503: backend error" });
    await sync(anna);
    expect((await conn(anna)).lastError).toBeNull();
  });

  it("a non-Google error stores a generic message and logs the details", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.failNext("listEvents", new Error("connection terminated: secret internals"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(sync(anna)).rejects.toThrow("secret internals");
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect((await conn(anna)).lastError).toBe("Sync failed. It will be retried automatically.");
  });
});

describe("google calendar reconnect", () => {
  it("reconnecting clears needs_reconnect, resets the notice and syncs again", async () => {
    const anna = await connectedUser("anna@example.com");
    await s.db.update(gcalConnections).set({ accessTokenExpiresAt: new Date(Date.now() - 1000) }).where(eq(gcalConnections.userId, anna.id));
    fake.failNext("refresh", new GoogleAuthError("invalid_grant"));
    await sync(anna);
    expect((await conn(anna)).status).toBe("needs_reconnect");
    s.jobs.queue.length = 0;

    expect((await connect(s, anna, "again")).headers.get("location")).toBe("/settings?gcal=connected");
    expect(await conn(anna)).toMatchObject({ status: "active", lastError: null, reconnectNotifiedAt: null, calendarId: "cal1" });
    const jobs = s.jobs.queue.filter((j) => j.name === "gcal-sync");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toEqual({ userId: anna.id });
  });

  it("a first connect without a calendar doesn't enqueue a sync", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(s, anna);
    expect(s.jobs.queue).toHaveLength(0);
  });

  it("an unexpected error in the callback redirects instead of a 500", async () => {
    const anna = await user(s, "anna@example.com");
    const { cookie, state } = await startConnect(anna);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      fake.failNext("exchangeCode", new Error("google is down"));
      const res = await gcalCallback(s, `code=abc&state=${state}`, cookie);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/settings?gcal=error");
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("google calendar per-item failures", () => {
  it("an event whose patch always fails doesn't stop the other concerts", async () => {
    const anna = await connectedUser("anna@example.com");
    const a = await create(anna, { artist: "Muse" });
    await sync(anna);
    const [stuck] = fake.events("cal1");
    expect((await anna.api.patch(`/api/concerts/${a.id}`, { venue: "AFAS Live" })).status).toBe(200);
    await create(anna, { artist: "Coldplay" });
    await create(anna, { artist: "Blur" });
    const original = fake.patchEvent.bind(fake);
    fake.patchEvent = async (token, cal, eventId, body) => {
      if (eventId === stuck!.id) throw new GoogleError("Google 400: Invalid value", 400);
      return original(token, cal, eventId, body);
    };
    try {
      await expect(sync(anna)).rejects.toThrow();
    } finally {
      fake.patchEvent = original;
    }
    expect(fake.events("cal1").map((e) => e.summary).sort()).toEqual(["Blur", "Coldplay", "Muse"]);
    expect(await links()).toHaveLength(3);
    expect((await conn(anna)).lastError).toBe("Some concerts could not be synced: 1 failed. Google 400: Invalid value");
  });

  it("an event that fails to import doesn't stop the others and is retried", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.userAdds("cal1", { summary: "Broken", start: { dateTime: "not a date" }, end: { dateTime: "not a date" } });
    fake.userAdds("cal1", { summary: "Muse", start: { dateTime: future(3) }, end: { dateTime: future(4) } });
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(sync(anna)).rejects.toThrow();
      expect((await s.db.select().from(concerts)).map((c) => c.artist)).toEqual(["Muse"]);
      // The token is not advanced: the next run reads everything again and doesn't duplicate.
      expect((await conn(anna)).syncToken).toBeNull();
      expect((await conn(anna)).lastError).toBe("Some concerts could not be synced: 1 failed. Unexpected error.");
      await expect(sync(anna)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect((await s.db.select().from(concerts)).map((c) => c.artist)).toEqual(["Muse"]);
    expect(fake.events("cal1")).toHaveLength(2);
  });

  it("a 403 forbidden on insert marks the calendar unavailable", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    fake.failNext("insertEvent", new GoogleError("Google 403: Forbidden", 403, ["forbidden"]));
    await expect(sync(anna)).resolves.toBeUndefined();
    expect(await conn(anna)).toMatchObject({
      status: "calendar_unavailable",
      lastError: "The chosen calendar is gone or no longer writable. Pick another calendar.",
    });
  });

  it("a 403 rate limit on insert is retried, not treated as an unavailable calendar", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    fake.failNext("insertEvent", new GoogleError("Google 403: Rate Limit Exceeded", 403, ["rateLimitExceeded"]));
    await expect(sync(anna)).rejects.toThrow("Google 403: Rate Limit Exceeded");
    expect(await conn(anna)).toMatchObject({
      status: "active",
      lastError: "Some concerts could not be synced: 1 failed. Google 403: Rate Limit Exceeded",
    });
    await sync(anna);
    expect(await conn(anna)).toMatchObject({ status: "active", lastError: null });
    expect(fake.events("cal1")).toHaveLength(1);
  });
});

describe("google calendar sync lease", () => {
  const hold = (u: U, until: Date) =>
    s.db.update(gcalConnections).set({ syncingUntil: until }).where(eq(gcalConnections.userId, u.id));

  it("a held lease makes a sync a no-op that queues one retry", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    s.jobs.queue.length = 0;
    await hold(anna, new Date(Date.now() + 60_000));
    fake.calls.length = 0;
    await expect(sync(anna)).resolves.toBeUndefined();
    await expect(sync(anna)).resolves.toBeUndefined();
    expect(fake.calls).not.toContain("listEvents");
    expect(fake.events("cal1")).toHaveLength(0);
    expect(s.jobs.queue.filter((j) => j.name === "gcal-sync")).toHaveLength(1);
  });

  it("a held lease makes choosing a calendar a 409", async () => {
    const anna = await connectedUser("anna@example.com");
    await hold(anna, new Date(Date.now() + 60_000));
    const res = await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "A sync is running. Try again in a moment." });
    expect((await conn(anna)).calendarId).toBe("cal1");
  });

  it("the lease is released after a sync that throws", async () => {
    const anna = await connectedUser("anna@example.com");
    fake.failNext("listEvents", new GoogleError("Google 500: backend error", 500));
    await expect(sync(anna)).rejects.toThrow();
    expect((await conn(anna)).syncingUntil).toBeNull();
    await create(anna);
    await sync(anna);
    expect(fake.events("cal1")).toHaveLength(1);
  });

  it("an expired lease is taken over", async () => {
    const anna = await connectedUser("anna@example.com");
    await create(anna);
    await hold(anna, new Date(Date.now() - 1000));
    await sync(anna);
    expect(fake.events("cal1")).toHaveLength(1);
    expect((await conn(anna)).syncingUntil).toBeNull();
  });

  it("choosing a calendar releases the lease", async () => {
    const anna = await connectedUser("anna@example.com");
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(200);
    expect((await conn(anna)).syncingUntil).toBeNull();
  });
});

describe("google calendar interrupted move", () => {
  /** Connects anna on cal1 with two synced concerts and moves to cal2, failing after the first event. */
  async function interruptedMove() {
    const anna = await connectedUser("anna@example.com");
    await create(anna, { artist: "Muse" });
    await create(anna, { artist: "Coldplay" });
    await sync(anna);
    const original = fake.moveEvent.bind(fake);
    let n = 0;
    fake.moveEvent = async (...a) => {
      if (++n === 2) throw new Error("boom");
      return original(...a);
    };
    try {
      expect((await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" })).status).toBe(502);
    } finally {
      fake.moveEvent = original;
    }
    return anna;
  }

  it("shows the unfinished move and refuses another calendar until it is finished", async () => {
    const anna = await interruptedMove();
    const view = await (await anna.api.get("/api/gcal")).json();
    expect(view.connection).toMatchObject({ status: "pending", calendarId: "cal1", movingTo: { id: "cal2", name: "cal2" } });

    const res = await anna.api.put("/api/gcal/calendar", { calendarId: "cal1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Finish moving to cal2 first, or disconnect." });
    expect(await conn(anna)).toMatchObject({ status: "pending", calendarId: "cal1", movingTo: "cal2" });
    await sync(anna);
    expect((await s.db.select().from(concerts)).map((c) => c.status)).toEqual(["planned", "planned"]);
  });

  it("finishing the move cancels nothing and leaves each event once in the new calendar", async () => {
    const anna = await interruptedMove();
    const res = await anna.api.put("/api/gcal/calendar", { calendarId: "cal2" });
    expect(res.status).toBe(200);
    expect((await res.json()).connection).toMatchObject({ status: "active", calendarId: "cal2", movingTo: null });
    await sync(anna);
    await sync(anna);
    expect((await s.db.select().from(concerts)).map((c) => c.status)).toEqual(["planned", "planned"]);
    expect(fake.events("cal2").map((e) => e.summary).sort()).toEqual(["Coldplay", "Muse"]);
    expect(fake.events("cal1")).toHaveLength(0);
    expect(await links()).toHaveLength(2);
  });

  it("a reconnect during an unfinished move stays pending", async () => {
    const anna = await interruptedMove();
    expect((await connect(s, anna, "again")).headers.get("location")).toBe("/settings?gcal=connected");
    expect(await conn(anna)).toMatchObject({ status: "pending", calendarId: "cal1", movingTo: "cal2" });
    await sync(anna);
    expect((await s.db.select().from(concerts)).map((c) => c.status)).toEqual(["planned", "planned"]);
  });
});

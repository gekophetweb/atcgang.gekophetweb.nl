import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { gcalConnections, gcalLinks } from "../src/server/db/schema.js";
import { decrypt } from "../src/server/settings.js";
import { GCAL_SCOPES, GoogleAuthError } from "../src/server/gcal/google.js";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import { connect as connectGcal, gcalCallback, startConnect } from "./gcal-helpers.js";
import { resetDb, testServices, user } from "./helpers.js";

const fake = new FakeGoogleCalendar();
const s = await testServices({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" }, { google: fake });
afterAll(() => s.close());
beforeEach(async () => {
  await resetDb(s.db);
  s.jobs.queue.length = 0;
  for (const id of ["primary", "work", "holidays"]) fake.removeCalendar(id);
  fake.addCalendar({ id: "primary", summary: "Me", accessRole: "owner", primary: true });
  fake.addCalendar({ id: "work", summary: "Work", accessRole: "writer" });
  fake.addCalendar({ id: "holidays", summary: "Holidays", accessRole: "reader" });
});

type U = Awaited<ReturnType<typeof user>>;

const callback = (query: string, cookie: string) => gcalCallback(s, query, cookie);
const connect = (u: U, code = "abc") => connectGcal(s, u, code);

const status = async (u: U) => (await u.api.get("/api/gcal")).json();

describe("google calendar connection", () => {
  it("status says unavailable without Google SSO", async () => {
    const plain = await testServices({}, { google: fake });
    try {
      const u = await user(plain, "anna@example.com");
      const body = await (await u.api.get("/api/gcal")).json();
      expect(body.available).toBe(false);
      expect((await u.api.get("/api/gcal/connect")).status).toBe(400);
    } finally {
      await plain.close();
    }
  });

  it("connect redirects to Google with state cookie", async () => {
    const anna = await user(s, "anna@example.com");
    const res = await anna.api.get("/api/gcal/connect");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
    expect(res.headers.get("location")).toContain(encodeURIComponent("http://localhost:3000/api/gcal/callback"));
    expect(res.headers.getSetCookie().join("\n")).toContain("gcal_state");
  });

  it("callback with wrong state does not connect", async () => {
    const anna = await user(s, "anna@example.com");
    const { cookie } = await startConnect(anna);
    const res = await callback("code=abc&state=nope", cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/settings?gcal=error");
    expect((await status(anna)).connection).toBeNull();
  });

  it("callback stores encrypted tokens and is pending", async () => {
    const anna = await user(s, "anna@example.com");
    const res = await connect(anna, "abc");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/settings?gcal=connected");
    const body = await status(anna);
    expect(body.available).toBe(true);
    expect(body.connection.status).toBe("pending");
    expect(JSON.stringify(body)).not.toContain("r-abc");
    const [row] = await s.db.select().from(gcalConnections).where(eq(gcalConnections.userId, anna.id));
    expect(row!.refreshToken).not.toBe("r-abc");
    expect(decrypt(s.config.BETTER_AUTH_SECRET, row!.refreshToken)).toBe("r-abc");
    expect(decrypt(s.config.BETTER_AUTH_SECRET, row!.accessToken)).toMatch(/^a-/);
  });

  it("denied consent redirects with denied", async () => {
    const anna = await user(s, "anna@example.com");
    const { cookie, state } = await startConnect(anna);
    const res = await callback(`error=access_denied&state=${state}`, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/settings?gcal=denied");
    expect((await status(anna)).connection).toBeNull();
  });

  it("calendars lists only writable ones", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    const list = await (await anna.api.get("/api/gcal/calendars")).json();
    expect(list.map((c: { id: string }) => c.id).sort()).toEqual(["primary", "work"]);
    expect(list.find((c: { id: string }) => c.id === "primary")).toMatchObject({ name: "Me", primary: true });
  });

  it("choosing a calendar activates the connection and enqueues sync", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    const res = await anna.api.put("/api/gcal/calendar", { calendarId: "work" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connection).toMatchObject({ status: "active", calendarId: "work", calendarName: "Work" });
    const jobs = s.jobs.queue.filter((j) => j.name === "gcal-sync");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toEqual({ userId: anna.id });
  });

  it("choosing a read-only calendar is rejected", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "holidays" })).status).toBe(400);
    expect((await status(anna)).connection.status).toBe("pending");
  });

  it("manual sync enqueues only for active connections", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    expect((await anna.api.post("/api/gcal/sync")).status).toBe(202);
    expect(s.jobs.queue).toHaveLength(0);
    await anna.api.put("/api/gcal/calendar", { calendarId: "primary" });
    s.jobs.queue.length = 0;
    expect((await anna.api.post("/api/gcal/sync")).status).toBe(202);
    expect(s.jobs.queue).toHaveLength(1);
    // Sync now runs right away, not after the debounce of a concert change.
    expect(s.jobs.queue[0]!.runAt).toBeLessThanOrEqual(Date.now());
  });

  it("disconnect removes connection and links but not events", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    await anna.api.put("/api/gcal/calendar", { calendarId: "primary" });
    const ev = fake.userAdds("primary", { summary: "Foo Fighters" });
    await s.db.insert(gcalLinks).values({ userId: anna.id, eventId: ev.id });
    const res = await anna.api.del("/api/gcal");
    expect(res.status).toBe(204);
    expect(await s.db.select().from(gcalConnections)).toHaveLength(0);
    expect(await s.db.select().from(gcalLinks)).toHaveLength(0);
    expect(fake.events("primary").map((e) => e.id)).toEqual([ev.id]);
    expect((await status(anna)).connection).toBeNull();
    expect(fake.calls).toContain("revoke");
  });

  it("reconnect keeps chosen calendar", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    await anna.api.put("/api/gcal/calendar", { calendarId: "work" });
    await connect(anna, "second");
    const body = await status(anna);
    expect(body.connection).toMatchObject({ status: "active", calendarId: "work" });
    const [row] = await s.db.select().from(gcalConnections).where(eq(gcalConnections.userId, anna.id));
    expect(decrypt(s.config.BETTER_AUTH_SECRET, row!.refreshToken)).toBe("r-second");
  });

  it("calendars without a connection asks to reconnect, not a server error", async () => {
    const anna = await user(s, "anna@example.com");
    const res = await anna.api.get("/api/gcal/calendars");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Reconnect Google Calendar" });
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "primary" })).status).toBe(409);
  });

  it("a revoked grant on refresh is 409", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    await s.db.update(gcalConnections).set({ accessTokenExpiresAt: new Date(Date.now() - 1000) }).where(eq(gcalConnections.userId, anna.id));
    fake.failNext("refresh", new GoogleAuthError("invalid_grant"));
    const res = await anna.api.get("/api/gcal/calendars");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Reconnect Google Calendar" });
  });

  it("choosing an unknown calendar is 400", async () => {
    const anna = await user(s, "anna@example.com");
    await connect(anna);
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "nope" })).status).toBe(400);
    expect((await status(anna)).connection.status).toBe("pending");
  });

  for (const missing of GCAL_SCOPES) {
    it(`a grant without ${missing.split("/").pop()} is not connected`, async () => {
      const anna = await user(s, "anna@example.com");
      const original = fake.exchangeCode.bind(fake);
      fake.exchangeCode = async (c, code) => {
        const t = await original(c, code);
        return { ...t, scope: GCAL_SCOPES.filter((x) => x !== missing).join(" ") };
      };
      try {
        const res = await connect(anna);
        expect(res.headers.get("location")).toBe("/settings?gcal=error");
      } finally {
        fake.exchangeCode = original;
      }
      expect((await status(anna)).connection).toBeNull();
    });
  }

  it("a calendar another account already syncs with is refused", async () => {
    const anna = await user(s, "anna@example.com");
    const bob = await user(s, "bob@example.com");
    await connect(anna);
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "work" })).status).toBe(200);
    await connect(bob);
    const res = await bob.api.put("/api/gcal/calendar", { calendarId: "work" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Another ATC Gang account already syncs with this calendar." });
    expect((await status(bob)).connection).toMatchObject({ status: "pending", calendarId: null });
    // Anna can pick her own calendar again.
    expect((await anna.api.put("/api/gcal/calendar", { calendarId: "work" })).status).toBe(200);
  });
});

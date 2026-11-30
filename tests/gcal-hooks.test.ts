import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { syncUser } from "../src/server/gcal/sync.js";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import { connectActive } from "./gcal-helpers.js";
import { resetDb, testServices, user } from "./helpers.js";
import { callTool, getAccessToken } from "./mcp-helpers.js";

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

const future = (days = 30) => new Date(Date.now() + days * 86400_000).toISOString();

async function create(u: U, over: Record<string, unknown> = {}) {
  const res = await u.api.post("/api/concerts", { artist: "Foo Fighters", venue: "Ziggo Dome", startsAt: future(), ...over });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; startsAt: string };
}

async function inviteAndAccept(owner: U, guest: U, id: string) {
  const inv = await (await owner.api.post(`/api/concerts/${id}/invites`, { role: "editor" })).json();
  const token = inv.url.split("/invite/")[1];
  expect((await guest.api.post(`/api/invites/${token}/accept`)).status).toBe(200);
}

async function connectedUser(email: string, cal = "cal") {
  const u = await user(s, email);
  await connectActive(s, u, cal);
  s.jobs.queue.length = 0;
  return u;
}

const syncJobs = () => s.jobs.queue.filter((j) => j.name === "gcal-sync");
const summaries = (cal = "cal") => fake.events(cal).map((e) => e.summary);

describe("Google Calendar hooks", () => {
  it("REST create enqueues a debounced sync for connected members only", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const before = Date.now();
    const c = await create(anna);
    await inviteAndAccept(anna, bob, c.id);
    s.jobs.queue.length = 0;
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { venue: "AFAS" })).status).toBe(200);
    expect(syncJobs()).toHaveLength(1);
    expect(syncJobs()[0]).toMatchObject({ data: { userId: anna.id }, key: `gcal:${anna.id}` });
    expect(syncJobs()[0]!.runAt).toBeGreaterThanOrEqual(before + 5000);
  });

  it("two quick edits enqueue one job", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { venue: "AFAS" })).status).toBe(200);
    expect((await anna.api.patch(`/api/concerts/${c.id}`, { venue: "Paradiso" })).status).toBe(200);
    expect(syncJobs()).toHaveLength(1);
  });

  it("MCP create_concert triggers sync", async () => {
    const anna = await connectedUser("anna@example.com");
    const token = await getAccessToken(s, anna.cookie);
    s.jobs.queue.length = 0;
    const res = await callTool(s, token, "add_concert", { artist: "Muse", startsAt: future() });
    expect(res.isError).toBeFalsy();
    expect(syncJobs().map((j) => j.key)).toEqual([`gcal:${anna.id}`]);
  });

  it("MCP update and delete trigger sync", async () => {
    const anna = await connectedUser("anna@example.com");
    const c = await create(anna);
    const token = await getAccessToken(s, anna.cookie);
    s.jobs.queue.length = 0;
    expect((await callTool(s, token, "update_concert", { id: c.id, venue: "AFAS" })).isError).toBeFalsy();
    expect(syncJobs()).toHaveLength(1);
    s.jobs.queue.length = 0;
    expect((await callTool(s, token, "delete_concert", { id: c.id, confirm: true })).isError).toBeFalsy();
    expect(syncJobs()).toHaveLength(1);
  });

  it("removing a member and accepting an invite sync the affected user", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await connectedUser("bob@example.com", "cal-b");
    const c = await create(anna);
    s.jobs.queue.length = 0;
    await inviteAndAccept(anna, bob, c.id);
    expect(syncJobs().map((j) => j.key)).toEqual([`gcal:${bob.id}`]);
    s.jobs.queue.length = 0;
    expect((await anna.api.del(`/api/concerts/${c.id}/members/${bob.id}`)).status).toBe(204);
    expect(syncJobs().map((j) => j.key).sort()).toEqual([`gcal:${anna.id}`, `gcal:${bob.id}`].sort());
  });

  it("merge keeps my Google event on the target", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await user(s, "bob@example.com");
    const when = future();
    const x = await create(anna, { artist: "Foo Fighters", startsAt: when });
    await syncUser(s.gcal.deps, anna.id);
    const [e] = fake.events("cal");
    const y = await create(bob, { artist: "Foo Fighters", venue: "Johan Cruijff Arena", startsAt: when });
    await inviteAndAccept(bob, anna, y.id);
    s.jobs.queue.length = 0;

    expect((await anna.api.post(`/api/concerts/${x.id}/merge-into/${y.id}`)).status).toBe(200);
    expect(syncJobs().map((j) => j.key)).toEqual([`gcal:${anna.id}`]);
    await s.jobs.drain(Date.now() + 60_000);

    const after = fake.events("cal");
    expect(after.map((ev) => ev.id)).toEqual([e!.id]);
    expect(after[0]!.location).toContain("Johan Cruijff Arena");
  });

  it("deleting a shared concert removes it from every connected member's calendar", async () => {
    const anna = await connectedUser("anna@example.com");
    const bob = await connectedUser("bob@example.com", "cal-b");
    const c = await create(anna);
    await inviteAndAccept(anna, bob, c.id);
    await s.jobs.drain(Date.now() + 60_000);
    expect(summaries("cal")).toHaveLength(1);
    expect(summaries("cal-b")).toHaveLength(1);

    expect((await anna.api.del(`/api/concerts/${c.id}`)).status).toBe(204);
    expect(syncJobs().map((j) => j.key).sort()).toEqual([`gcal:${anna.id}`, `gcal:${bob.id}`].sort());
    await s.jobs.drain(Date.now() + 60_000);
    expect(summaries("cal")).toHaveLength(0);
    expect(summaries("cal-b")).toHaveLength(0);
  });
});

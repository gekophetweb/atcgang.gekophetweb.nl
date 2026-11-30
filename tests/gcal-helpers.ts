import { expect } from "vitest";
import type { TestServices, user } from "./helpers.js";

type U = Awaited<ReturnType<typeof user>>;

function cookieValue(res: Response, name: string) {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(name + "="));
  return line?.split(";")[0]?.slice(name.length + 1);
}

/** Starts the OAuth flow; returns the cookie header and the state to pass back to the callback. */
export async function startConnect(u: U) {
  const res = await u.api.get("/api/gcal/connect");
  expect(res.status).toBe(302);
  const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
  const cookie = `${u.cookie}; gcal_state=${cookieValue(res, "gcal_state")}`;
  return { cookie, state };
}

export async function gcalCallback(s: TestServices, query: string, cookie: string) {
  return s.app.request(`/api/gcal/callback?${query}`, { headers: { cookie } });
}

export async function connect(s: TestServices, u: U, code = "abc") {
  const { cookie, state } = await startConnect(u);
  return gcalCallback(s, `code=${code}&state=${state}`, cookie);
}

/** Connects `u` and chooses `calendarId`, leaving an active connection. */
export async function connectActive(s: TestServices, u: U, calendarId: string) {
  await connect(s, u);
  expect((await u.api.put("/api/gcal/calendar", { calendarId })).status).toBe(200);
}

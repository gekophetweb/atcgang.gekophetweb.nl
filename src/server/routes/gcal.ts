import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { z } from "zod";
import type { AppDeps } from "../app.js";
import { currentUser, type Env } from "../context.js";
import { CalendarMoveError, chooseCalendar, completeOAuth, disconnect, oauthClient, statusView, writableCalendars } from "../gcal/connection.js";
import { GoogleAuthError } from "../gcal/google.js";

const COOKIE = "gcal_state";
const COOKIE_PATH = "/api/gcal";

/** Not connected, revoked or expired grant: the user has to reconnect (not a server fault). */
async function orReconnect<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GoogleAuthError) throw new HTTPException(409, { message: "Reconnect Google Calendar" });
    throw e;
  }
}

export function gcalRoutes(deps: AppDeps) {
  const { gcal, config } = deps;
  const d = gcal.deps;
  const r = new Hono<Env>();

  r.get("/gcal", async (c) => c.json(await statusView(d, currentUser(c).id)));

  r.get("/gcal/connect", async (c) => {
    const client = oauthClient(d);
    if (!client) return c.json({ error: "Google sign-in is not configured" }, 400);
    const state = randomBytes(32).toString("hex");
    await setSignedCookie(c, COOKIE, state, config.BETTER_AUTH_SECRET, {
      httpOnly: true,
      sameSite: "Lax",
      path: COOKIE_PATH,
      maxAge: 600,
      secure: config.BASE_URL.startsWith("https:"),
    });
    return c.redirect(d.google.authUrl(client, state), 302);
  });

  r.get("/gcal/callback", async (c) => {
    const expected = await getSignedCookie(c, config.BETTER_AUTH_SECRET, COOKIE);
    deleteCookie(c, COOKIE, { path: COOKIE_PATH });
    const { code, state, error } = c.req.query();
    if (!expected || state !== expected) return c.redirect("/settings?gcal=error", 302);
    if (error) return c.redirect("/settings?gcal=denied", 302);
    if (!code) return c.redirect("/settings?gcal=error", 302);
    try {
      await completeOAuth(d, currentUser(c).id, code);
    } catch (e) {
      if (!(e instanceof GoogleAuthError)) console.error("[gcal] callback failed", e);
      return c.redirect("/settings?gcal=error", 302);
    }
    return c.redirect("/settings?gcal=connected", 302);
  });

  r.get("/gcal/calendars", async (c) => c.json(await orReconnect(() => writableCalendars(d, currentUser(c).id))));

  r.put("/gcal/calendar", async (c) => {
    const { calendarId } = z.object({ calendarId: z.string().min(1) }).parse(await c.req.json());
    const me = currentUser(c).id;
    if (!(await orReconnect(() => writableCalendars(d, me))).some((cal) => cal.id === calendarId)) return c.json({ error: "Calendar is not writable" }, 400);
    try {
      await orReconnect(() => chooseCalendar(d, me, calendarId));
    } catch (e) {
      if (e instanceof CalendarMoveError) return c.json({ error: e.message }, 502);
      throw e;
    }
    await gcal.touchUsers([me]);
    return c.json(await statusView(d, me));
  });

  r.post("/gcal/sync", async (c) => {
    await gcal.touchUsers([currentUser(c).id], { delayMs: 0 });
    return c.body(null, 202);
  });

  r.delete("/gcal", async (c) => {
    await disconnect(d, currentUser(c).id);
    return c.body(null, 204);
  });

  return r;
}

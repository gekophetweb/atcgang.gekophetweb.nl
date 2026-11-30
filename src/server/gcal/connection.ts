import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { gcalConnections, gcalLinks } from "../db/schema.js";
import type { Jobs } from "../lib/jobs.js";
import { decrypt, encrypt, ssoReady, type SettingsStore } from "../settings.js";
import { GCAL_SCOPES, GoogleAuthError, GoogleNotFoundError, type GCalendar, type GoogleCalendarApi, type OAuthClient } from "./google.js";

export interface GcalDeps {
  db: Db;
  config: Config;
  settings: SettingsStore;
  google: GoogleCalendarApi;
  jobs: Jobs;
}

export type Connection = typeof gcalConnections.$inferSelect;

export interface GcalStatusView {
  available: boolean;
  connection: null | {
    status: "pending" | "active" | "needs_reconnect" | "calendar_unavailable";
    calendarId: string | null;
    calendarName: string | null;
    lastSyncedAt: string | null;
    lastError: string | null;
    /** A calendar move that didn't finish: only finishing it (or disconnecting) is allowed. */
    movingTo: { id: string; name: string } | null;
  };
}

const REFRESH_MARGIN_MS = 60_000;
const SYNC_DEBOUNCE_MS = 5000;

/**
 * Queues a sync for each of these users that has an active connection, after `delayMs` (debounced: the
 * gcal-sync queue keeps at most one queued job per user).
 */
export async function touchUsers(d: GcalDeps, ids: string[], { delayMs = SYNC_DEBOUNCE_MS } = {}): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await d.db
    .select({ userId: gcalConnections.userId })
    .from(gcalConnections)
    .where(and(inArray(gcalConnections.userId, unique), eq(gcalConnections.status, "active")));
  for (const { userId } of rows) {
    await d.jobs.send("gcal-sync", { userId }, {
      ...(delayMs > 0 ? { startAfter: new Date(Date.now() + delayMs) } : {}),
      singletonKey: `gcal:${userId}`,
    });
  }
}

const LEASE = sql`now() + interval '10 minutes'`;

/**
 * Takes the user's sync lease, which a sync or a calendar move holds so neither overlaps another. False
 * while someone else holds it; an expired lease (a holder that crashed) is taken over.
 */
export async function takeLease(d: GcalDeps, userId: string): Promise<boolean> {
  const rows = await d.db
    .update(gcalConnections)
    .set({ syncingUntil: LEASE })
    .where(
      and(
        eq(gcalConnections.userId, userId),
        or(isNull(gcalConnections.syncingUntil), lt(gcalConnections.syncingUntil, sql`now()`)),
      ),
    )
    .returning({ userId: gcalConnections.userId });
  return rows.length > 0;
}

export async function releaseLease(d: GcalDeps, userId: string): Promise<void> {
  await d.db.update(gcalConnections).set({ syncingUntil: null }).where(eq(gcalConnections.userId, userId));
}

/** The Google OAuth client, or null when Google sign-in is not configured. */
export function oauthClient(d: GcalDeps): OAuthClient | null {
  const g = d.settings.sso.google;
  if (!ssoReady("google", g)) return null;
  return { clientId: g.clientId!, clientSecret: g.clientSecret!, redirectUri: `${d.config.BASE_URL}/api/gcal/callback` };
}

async function find(d: GcalDeps, userId: string): Promise<Connection | undefined> {
  const [row] = await d.db.select().from(gcalConnections).where(eq(gcalConnections.userId, userId));
  return row;
}

export async function statusView(d: GcalDeps, userId: string): Promise<GcalStatusView> {
  const available = oauthClient(d) !== null;
  const row = await find(d, userId);
  if (!row) return { available, connection: null };
  return {
    available,
    connection: {
      status: row.status,
      calendarId: row.calendarId,
      calendarName: row.calendarName,
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      lastError: row.lastError,
      movingTo: row.movingTo ? { id: row.movingTo, name: row.movingToName ?? row.movingTo } : null,
    },
  };
}

export async function completeOAuth(d: GcalDeps, userId: string, code: string): Promise<void> {
  const client = oauthClient(d);
  if (!client) throw new GoogleAuthError("Google sign-in is not configured");
  const tokens = await d.google.exchangeCode(client, code);
  const granted = tokens.scope.split(" ");
  if (!GCAL_SCOPES.every((s) => granted.includes(s))) throw new GoogleAuthError("Calendar access was not granted");
  const secret = d.config.BETTER_AUTH_SECRET;
  const existing = await find(d, userId);
  const refreshToken = tokens.refreshToken ?? (existing ? decrypt(secret, existing.refreshToken) : undefined);
  if (!refreshToken) throw new GoogleAuthError("Google did not return a refresh token");
  const values = {
    accessToken: encrypt(secret, tokens.accessToken),
    refreshToken: encrypt(secret, refreshToken),
    accessTokenExpiresAt: tokens.expiresAt,
    scope: tokens.scope,
    // A connection paused by an unfinished calendar move stays paused until the move is finished.
    status: existing?.calendarId && existing.status !== "pending" ? ("active" as const) : ("pending" as const),
    lastError: null,
    reconnectNotifiedAt: null,
  };
  await d.db
    .insert(gcalConnections)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: gcalConnections.userId, set: values });
  // A reconnect picks up where it left off.
  if (values.status === "active") await touchUsers(d, [userId]);
}

/** A valid access token, refreshed first when it has under a minute left. */
export async function accessToken(d: GcalDeps, userId: string): Promise<string> {
  const secret = d.config.BETTER_AUTH_SECRET;
  const row = await find(d, userId);
  if (!row) throw new GoogleAuthError("Google Calendar is not connected");
  if (row.accessTokenExpiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS) return decrypt(secret, row.accessToken);
  const client = oauthClient(d);
  if (!client) throw new GoogleAuthError("Google sign-in is not configured");
  const t = await d.google.refresh(client, decrypt(secret, row.refreshToken));
  await d.db
    .update(gcalConnections)
    .set({
      accessToken: encrypt(secret, t.accessToken),
      accessTokenExpiresAt: t.expiresAt,
      ...(t.refreshToken ? { refreshToken: encrypt(secret, t.refreshToken) } : {}),
    })
    .where(eq(gcalConnections.userId, userId));
  return t.accessToken;
}

export async function writableCalendars(d: GcalDeps, userId: string): Promise<{ id: string; name: string; primary: boolean }[]> {
  const all = await d.google.listCalendars(await accessToken(d, userId));
  return all
    .filter((c) => c.accessRole === "owner" || c.accessRole === "writer")
    .map((c) => ({ id: c.id, name: c.summary, primary: c.primary === true }));
}

export async function chooseCalendar(d: GcalDeps, userId: string, calendarId: string): Promise<void> {
  const token = await accessToken(d, userId);
  const cal = (await d.google.listCalendars(token)).find((c) => c.id === calendarId);
  if (!cal) throw new HTTPException(400, { message: "Calendar not found" });
  // A sync running during the move would see the moved events as deleted.
  if (!(await takeLease(d, userId))) throw new HTTPException(409, { message: "A sync is running. Try again in a moment." });
  try {
    await switchCalendar(d, userId, token, cal);
  } finally {
    await releaseLease(d, userId);
  }
}

async function switchCalendar(d: GcalDeps, userId: string, token: string, cal: GCalendar): Promise<void> {
  const row = await find(d, userId);
  // Part of the events is in each calendar: syncing either one would take the others as deleted.
  if (row?.movingTo && row.movingTo !== cal.id) {
    throw new HTTPException(409, { message: `Finish moving to ${row.movingToName ?? row.movingTo} first, or disconnect.` });
  }
  // Two accounts syncing one calendar would import each other's concerts.
  const [taken] = await d.db
    .select({ userId: gcalConnections.userId })
    .from(gcalConnections)
    .where(
      and(
        ne(gcalConnections.userId, userId),
        or(eq(gcalConnections.calendarId, cal.id), eq(gcalConnections.movingTo, cal.id)),
      ),
    );
  if (taken) throw new HTTPException(409, { message: "Another ATC Gang account already syncs with this calendar." });
  if (row?.calendarId && row.calendarId !== cal.id) await leaveCalendar(d, row, token, cal);
  await d.db
    .update(gcalConnections)
    .set({
      movingTo: null,
      movingToName: null,
      calendarId: cal.id,
      calendarName: cal.summary,
      timeZone: cal.timeZone,
      syncToken: null,
      status: "active",
      lastError: null,
      reconnectNotifiedAt: null,
    })
    .where(eq(gcalConnections.userId, userId));
}

/**
 * Moves the user's linked events from the old calendar to the new one. Links of events that are gone and
 * every link of an unreachable calendar are deleted: the next sync re-pushes what is still in scope and
 * matching keeps that from duplicating anything the new calendar already has. Links the user removed stay
 * as they are, so those concerts are not pushed to the new calendar either.
 */
async function leaveCalendar(d: GcalDeps, row: Connection, token: string, destination: GCalendar): Promise<void> {
  const destinationId = destination.id;
  const links = await d.db.select().from(gcalLinks).where(eq(gcalLinks.userId, row.userId));
  const reachable = row.status !== "calendar_unavailable";
  // Sync only runs for active connections: pausing it keeps pull from seeing moved events as deleted. The
  // destination is remembered until the move finishes, and nothing else may be picked until then.
  await d.db
    .update(gcalConnections)
    .set({ status: "pending", movingTo: destinationId, movingToName: destination.summary })
    .where(eq(gcalConnections.userId, row.userId));
  for (const link of links) {
    if (link.removedByUser) continue;
    if (reachable) {
      try {
        const ev = await d.google.moveEvent(token, row.calendarId!, link.eventId, destinationId);
        await d.db.update(gcalLinks).set({ etag: ev.etag }).where(eq(gcalLinks.id, link.id));
        continue;
      } catch (e) {
        if (e instanceof GoogleAuthError) throw e;
        if (!(e instanceof GoogleNotFoundError)) {
          await d.db.update(gcalConnections).set({ lastError: MOVE_FAILED }).where(eq(gcalConnections.userId, row.userId));
          throw new CalendarMoveError(MOVE_FAILED);
        }
      }
    }
    await d.db.delete(gcalLinks).where(eq(gcalLinks.id, link.id));
  }
}

const MOVE_FAILED = "Moving events to the new calendar failed. Pick the calendar again to finish.";

/** Moving events to the new calendar stopped halfway; the connection stays paused on the old calendar. */
export class CalendarMoveError extends Error {}

/** Forgets the connection and its links. Events already in the user's calendar stay untouched. */
export async function disconnect(d: GcalDeps, userId: string): Promise<void> {
  const row = await find(d, userId);
  if (row) {
    try {
      await d.google.revoke(decrypt(d.config.BETTER_AUTH_SECRET, row.refreshToken));
    } catch {
      // best effort: the tokens are deleted either way
    }
  }
  await d.db.transaction(async (tx) => {
    await tx.delete(gcalLinks).where(eq(gcalLinks.userId, userId));
    await tx.delete(gcalConnections).where(eq(gcalConnections.userId, userId));
  });
}

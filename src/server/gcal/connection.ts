import { and, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { gcalConnections, gcalLinks } from "../db/schema.js";
import type { Jobs } from "../lib/jobs.js";
import { decrypt, encrypt, ssoReady, type SettingsStore } from "../settings.js";
import { GoogleAuthError, type GoogleCalendarApi, type OAuthClient } from "./google.js";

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
  };
}

const EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const REFRESH_MARGIN_MS = 60_000;
const SYNC_DEBOUNCE_MS = 5000;

/** Queues a debounced sync for each of these users that has an active connection. */
export async function touchUsers(d: GcalDeps, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await d.db
    .select({ userId: gcalConnections.userId })
    .from(gcalConnections)
    .where(and(inArray(gcalConnections.userId, unique), eq(gcalConnections.status, "active")));
  for (const { userId } of rows) {
    await d.jobs.send("gcal-sync", { userId }, { startAfter: new Date(Date.now() + SYNC_DEBOUNCE_MS), singletonKey: `gcal:${userId}` });
  }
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
    },
  };
}

export async function completeOAuth(d: GcalDeps, userId: string, code: string): Promise<void> {
  const client = oauthClient(d);
  if (!client) throw new GoogleAuthError("Google sign-in is not configured");
  const tokens = await d.google.exchangeCode(client, code);
  if (!tokens.scope.split(" ").includes(EVENTS_SCOPE)) throw new GoogleAuthError("Calendar access was not granted");
  const secret = d.config.BETTER_AUTH_SECRET;
  const existing = await find(d, userId);
  const refreshToken = tokens.refreshToken ?? (existing ? decrypt(secret, existing.refreshToken) : undefined);
  if (!refreshToken) throw new GoogleAuthError("Google did not return a refresh token");
  const values = {
    accessToken: encrypt(secret, tokens.accessToken),
    refreshToken: encrypt(secret, refreshToken),
    accessTokenExpiresAt: tokens.expiresAt,
    scope: tokens.scope,
    status: existing?.calendarId ? ("active" as const) : ("pending" as const),
    lastError: null,
    reconnectNotifiedAt: null,
  };
  await d.db
    .insert(gcalConnections)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: gcalConnections.userId, set: values });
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
  const cal = (await d.google.listCalendars(await accessToken(d, userId))).find((c) => c.id === calendarId);
  if (!cal) throw new HTTPException(400, { message: "Calendar not found" });
  await d.db
    .update(gcalConnections)
    .set({ calendarId: cal.id, calendarName: cal.summary, timeZone: cal.timeZone, syncToken: null, status: "active", lastError: null })
    .where(eq(gcalConnections.userId, userId));
}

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

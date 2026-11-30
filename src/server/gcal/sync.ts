import { and, eq, notInArray } from "drizzle-orm";
import { concertMembers, concerts, gcalConnections, gcalLinks } from "../db/schema.js";
import { accessToken, type Connection, type GcalDeps } from "./connection.js";
import { GoogleNotFoundError } from "./google.js";
import { mappedHash, sameConcertKey, toEventBody } from "./mapping.js";

type Concert = typeof concerts.$inferSelect;
type Link = typeof gcalLinks.$inferSelect;

/** Syncs one user's calendar. Quietly does nothing unless the connection is active with a calendar. */
export async function syncUser(d: GcalDeps, userId: string, now = new Date()): Promise<void> {
  const [conn] = await d.db.select().from(gcalConnections).where(eq(gcalConnections.userId, userId));
  if (!conn || conn.status !== "active" || !conn.calendarId) return;
  const token = await accessToken(d, userId);
  await reconcile(d, conn, token);
  await d.db.update(gcalConnections).set({ lastSyncedAt: now, lastError: null }).where(eq(gcalConnections.userId, userId));
}

/**
 * The concerts that belong in the user's calendar: the ones they are a member of that are not
 * cancelled or skipped, except invited concerts that duplicate one of their own linked concerts.
 */
async function inScope(d: GcalDeps, conn: Connection, links: Link[]): Promise<Concert[]> {
  const tz = conn.timeZone ?? "UTC";
  const rows = await d.db
    .select({ c: concerts })
    .from(concerts)
    .innerJoin(concertMembers, eq(concertMembers.concertId, concerts.id))
    .where(and(eq(concertMembers.userId, conn.userId), notInArray(concerts.status, ["cancelled", "skipped"])));
  const all = rows.map((r) => r.c);
  const linkOf = new Map(links.map((l) => [l.concertId, l]));
  const owned = all.filter((c) => c.ownerId === conn.userId);
  // An owned concert without a link gets one in this reconcile, so it already counts as a twin.
  const twinKeys = new Set(
    owned.filter((c) => !linkOf.get(c.id)?.removedByUser).map((c) => sameConcertKey(c.artist, c.startsAt, tz)),
  );
  return all.filter((c) => c.ownerId === conn.userId || !twinKeys.has(sameConcertKey(c.artist, c.startsAt, tz)));
}

/** Pushes app → Google: creates, updates and removes events so the calendar matches the concerts in scope. */
export async function reconcile(d: GcalDeps, conn: Connection, token: string): Promise<void> {
  const calendarId = conn.calendarId!;
  const tz = conn.timeZone ?? "UTC";
  const links = await d.db.select().from(gcalLinks).where(eq(gcalLinks.userId, conn.userId));
  const scope = await inScope(d, conn, links);
  const linkOf = new Map(links.map((l) => [l.concertId, l]));
  const body = (c: Concert) => toEventBody(c, d.config.BASE_URL, tz);

  for (const c of scope) {
    const link = linkOf.get(c.id);
    const hash = mappedHash(c);
    if (!link) {
      const ev = await d.google.insertEvent(token, calendarId, body(c));
      await d.db.insert(gcalLinks).values({ userId: conn.userId, concertId: c.id, eventId: ev.id, etag: ev.etag, appHash: hash });
      continue;
    }
    if (link.removedByUser || link.appHash === hash) continue;
    let ev;
    try {
      ev = await d.google.patchEvent(token, calendarId, link.eventId, body(c));
    } catch (e) {
      if (!(e instanceof GoogleNotFoundError)) throw e;
      ev = await d.google.insertEvent(token, calendarId, body(c));
    }
    await d.db
      .update(gcalLinks)
      .set({ eventId: ev.id, etag: ev.etag, appHash: hash })
      .where(eq(gcalLinks.id, link.id));
  }

  const inScopeIds = new Set(scope.map((c) => c.id));
  for (const link of links) {
    if (link.concertId && inScopeIds.has(link.concertId)) continue;
    if (!link.removedByUser) await d.google.deleteEvent(token, calendarId, link.eventId);
    await d.db.delete(gcalLinks).where(eq(gcalLinks.id, link.id));
  }
}

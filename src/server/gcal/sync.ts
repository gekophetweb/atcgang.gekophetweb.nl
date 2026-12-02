import { and, eq, isNull, ne, notInArray } from "drizzle-orm";
import { concertMembers, concerts, gcalConnections, gcalLinks, notifications } from "../db/schema.js";
import { accessToken, releaseLease, takeLease, touchUsers, type Connection, type GcalDeps } from "./connection.js";
import { GoogleAuthError, GoogleError, GoogleGoneError, GoogleNotFoundError, type GEvent, type GEventBody } from "./google.js";
import { eventArtist, fromEvent, mappedHash, sameConcertKey, toEventBody } from "./mapping.js";
import { fillFromVenue } from "../domain/places.js";

type Concert = typeof concerts.$inferSelect;
type Link = typeof gcalLinks.$inferSelect;

/** The chosen calendar itself is gone (as opposed to one event in it). */
class CalendarGoneError extends Error {}
/** 403 reasons that mean the user may no longer write to the calendar (as opposed to rate limits or quota). */
const NOT_WRITABLE = new Set(["forbidden", "requiredAccessLevel"]);

const REVOKED = "Google access was revoked. Reconnect to keep syncing.";
const CALENDAR_GONE = "The chosen calendar is gone or no longer writable. Pick another calendar.";

/**
 * Syncs one user's calendar. Quietly does nothing unless the connection is active with a calendar.
 * A revoked grant or a missing calendar is recorded and ends the sync without an error, since a retry can't
 * fix it; any other failure is recorded and rethrown so the job retries.
 *
 * A run holds the user's sync lease, so it never overlaps another run or a calendar move. When the lease is
 * held, it does nothing and queues one more run for later.
 */
export async function syncUser(d: GcalDeps, userId: string, now = new Date()): Promise<void> {
  const active = (c: Connection | undefined): c is Connection => c?.status === "active" && !!c.calendarId;
  if (!active(await findConnection(d, userId))) return;
  if (!(await takeLease(d, userId))) return touchUsers(d, [userId]);
  try {
    // Read again under the lease: a calendar move may have just finished.
    const conn = await findConnection(d, userId);
    if (active(conn)) await run(d, conn, now);
  } finally {
    await releaseLease(d, userId);
  }
}

async function findConnection(d: GcalDeps, userId: string): Promise<Connection | undefined> {
  const [row] = await d.db.select().from(gcalConnections).where(eq(gcalConnections.userId, userId));
  return row;
}

async function run(d: GcalDeps, conn: Connection, now: Date): Promise<void> {
  const userId = conn.userId;
  const failures: Failures = { count: 0 };
  try {
    const token = await accessToken(d, userId);
    await pull(d, conn, token, now, failures);
    await reconcile(d, conn, token, failures);
  } catch (e) {
    if (e instanceof GoogleAuthError) return needAttention(d, userId, "needs_reconnect", REVOKED, now);
    if (e instanceof CalendarGoneError) return needAttention(d, userId, "calendar_unavailable", CALENDAR_GONE, now);
    if (!(e instanceof GoogleError)) console.error("[gcal] sync failed", userId, e);
    await d.db.update(gcalConnections).set({ lastError: shown(e) }).where(eq(gcalConnections.userId, userId));
    throw e;
  }
  if (failures.count) {
    const reason = failures.first instanceof GoogleError ? failures.first.message : "Unexpected error.";
    const lastError = `Some concerts could not be synced: ${failures.count} failed. ${reason}`.slice(0, 500);
    await d.db.update(gcalConnections).set({ lastError }).where(eq(gcalConnections.userId, userId));
    throw new Error(lastError, { cause: failures.first });
  }
  await d.db.update(gcalConnections).set({ lastSyncedAt: now, lastError: null }).where(eq(gcalConnections.userId, userId));
}

/** Only Google's own messages are shown to the user; anything else is logged and shown as a generic message. */
function shown(e: unknown): string {
  return e instanceof GoogleError ? e.message.slice(0, 300) : SYNC_FAILED;
}

const SYNC_FAILED = "Sync failed. It will be retried automatically.";

/** Items (pulled events, pushed concerts) that failed in this run; the rest of the run goes on without them. */
export interface Failures {
  count: number;
  first?: unknown;
}

/**
 * Runs one item. A failure is counted and the run goes on, except the failures that stop the whole run:
 * a revoked grant or a calendar that is gone.
 */
async function item(failures: Failures, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    if (e instanceof GoogleAuthError || e instanceof CalendarGoneError) throw e;
    if (!(e instanceof GoogleError)) console.error("[gcal] sync item failed", e);
    failures.count++;
    if (failures.count === 1) failures.first = e;
  }
}

/** Stops syncing until the user acts, and tells them once (until they reconnect or pick a calendar). */
async function needAttention(
  d: GcalDeps,
  userId: string,
  status: "needs_reconnect" | "calendar_unavailable",
  lastError: string,
  now: Date,
): Promise<void> {
  await d.db.transaction(async (tx) => {
    await tx.update(gcalConnections).set({ status, lastError }).where(eq(gcalConnections.userId, userId));
    const first = await tx
      .update(gcalConnections)
      .set({ reconnectNotifiedAt: now })
      .where(and(eq(gcalConnections.userId, userId), isNull(gcalConnections.reconnectNotifiedAt)))
      .returning({ userId: gcalConnections.userId });
    if (first.length) await tx.insert(notifications).values({ userId, type: "gcal_reconnect", payload: {} });
  });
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
export async function reconcile(d: GcalDeps, conn: Connection, token: string, failures: Failures): Promise<void> {
  const calendarId = conn.calendarId!;
  const tz = conn.timeZone ?? "UTC";
  const links = await d.db.select().from(gcalLinks).where(eq(gcalLinks.userId, conn.userId));
  const scope = await inScope(d, conn, links);
  const linkOf = new Map(links.map((l) => [l.concertId, l]));
  const body = (c: Concert) => toEventBody(c, d.config.BASE_URL, tz);
  const insert = (b: GEventBody) =>
    d.google.insertEvent(token, calendarId, b).catch((e) => {
      // Can't add events: the calendar is no longer writable for this user. Other 403s (rate limits, quota)
      // stay ordinary errors, so they are retried instead of pausing the sync.
      const denied = e instanceof GoogleError && e.status === 403 && e.reasons.some((r) => NOT_WRITABLE.has(r));
      throw denied ? new CalendarGoneError(e.message) : e;
    });

  for (const c of scope) {
    await item(failures, async () => {
      const link = linkOf.get(c.id);
      const hash = mappedHash(c);
      if (!link) {
        const ev = await insert(body(c));
        await d.db.insert(gcalLinks).values({ userId: conn.userId, concertId: c.id, eventId: ev.id, etag: ev.etag, appHash: hash });
        return;
      }
      if (link.removedByUser || link.appHash === hash) return;
      let ev;
      try {
        ev = await d.google.patchEvent(token, calendarId, link.eventId, body(c));
      } catch (e) {
        if (!(e instanceof GoogleNotFoundError)) throw e;
        ev = await insert(body(c));
      }
      await d.db
        .update(gcalLinks)
        .set({ eventId: ev.id, etag: ev.etag, appHash: hash })
        .where(eq(gcalLinks.id, link.id));
    });
  }

  const inScopeIds = new Set(scope.map((c) => c.id));
  for (const link of links) {
    if (link.concertId && inScopeIds.has(link.concertId)) continue;
    await item(failures, async () => {
      if (!link.removedByUser) await d.google.deleteEvent(token, calendarId, link.eventId);
      await d.db.delete(gcalLinks).where(eq(gcalLinks.id, link.id));
    });
  }
}

type Role = (typeof concertMembers.$inferSelect)["role"];
type Mine = { c: Concert; role: Role };

/** What pull knows about the user while it walks the events; kept current as it writes. */
interface PullState {
  d: GcalDeps;
  conn: Connection;
  token: string;
  now: Date;
  tz: string;
  mine: Map<string, Mine>;
  byEvent: Map<string, Link>;
  byConcert: Map<string, Link>;
  /** Events this run deleted or moved a link away from; a later item for them in the same listing is stale. */
  gone: Set<string>;
  failures: Failures;
}

/** Pulls Google → app: imports, matches and updates concerts from the calendar's changes since the last pull. */
export async function pull(d: GcalDeps, conn: Connection, token: string, now: Date, failures: Failures): Promise<void> {
  const links = await d.db.select().from(gcalLinks).where(eq(gcalLinks.userId, conn.userId));
  const rows = await d.db
    .select({ c: concerts, role: concertMembers.role })
    .from(concerts)
    .innerJoin(concertMembers, eq(concertMembers.concertId, concerts.id))
    .where(eq(concertMembers.userId, conn.userId));
  const st: PullState = {
    d,
    conn,
    token,
    now,
    tz: conn.timeZone ?? "UTC",
    mine: new Map(rows.map((r) => [r.c.id, r])),
    byEvent: new Map(links.map((l) => [l.eventId, l])),
    byConcert: new Map(links.filter((l) => l.concertId).map((l) => [l.concertId!, l])),
    gone: new Set(),
    failures,
  };
  const failedBefore = failures.count;

  let nextSyncToken: string | undefined;
  try {
    nextSyncToken = await readPages(st, conn.syncToken ?? undefined);
  } catch (e) {
    // The sync token, or a page token of this read, expired: start over with a full read.
    if (!(e instanceof GoogleGoneError)) throw e;
    await d.db.update(gcalConnections).set({ syncToken: null }).where(eq(gcalConnections.userId, conn.userId));
    nextSyncToken = await readPages(st, undefined);
  }
  // An event that failed isn't done: without a new token, the next run reads it again.
  if (nextSyncToken && failures.count === failedBefore) {
    await d.db.update(gcalConnections).set({ syncToken: nextSyncToken }).where(eq(gcalConnections.userId, conn.userId));
  }
}

/** Reads every page (incrementally with a sync token, else the whole calendar) and returns the next sync token. */
async function readPages(st: PullState, syncToken: string | undefined): Promise<string | undefined> {
  let pageToken: string | undefined;
  for (;;) {
    const page = await st.d.google
      .listEvents(st.token, st.conn.calendarId!, pageToken ? { pageToken } : { syncToken })
      .catch((e) => {
        throw e instanceof GoogleNotFoundError ? new CalendarGoneError(e.message) : e;
      });
    for (const ev of page.items) await item(st.failures, () => pullEvent(st, ev));
    if (!page.nextPageToken) return page.nextSyncToken;
    pageToken = page.nextPageToken;
  }
}

async function pullEvent(st: PullState, ev: GEvent): Promise<void> {
  if (ev.eventType && ev.eventType !== "default") return;
  if (st.gone.has(ev.id)) return;
  const link = st.byEvent.get(ev.id);
  if (ev.status === "cancelled") {
    if (link) await pullDeleted(st, ev, link);
    return;
  }
  // Without a start there is no date to map to.
  if (!ev.start?.dateTime && !ev.start?.date) return;
  if (link) await pullChanged(st, ev, link);
  else await pullNew(st, ev);
}

async function setLink(st: PullState, link: Link, patch: Partial<Link>): Promise<void> {
  const [row] = await st.d.db.update(gcalLinks).set(patch).where(eq(gcalLinks.id, link.id)).returning();
  remember(st, link, row!);
}

async function dropLink(st: PullState, link: Link): Promise<void> {
  await st.d.db.delete(gcalLinks).where(eq(gcalLinks.id, link.id));
  st.byEvent.delete(link.eventId);
  if (link.concertId) st.byConcert.delete(link.concertId);
}

function remember(st: PullState, old: Link | undefined, row: Link): void {
  if (old) st.byEvent.delete(old.eventId);
  st.byEvent.set(row.eventId, row);
  if (row.concertId) st.byConcert.set(row.concertId, row);
}

async function pullDeleted(st: PullState, ev: GEvent, link: Link): Promise<void> {
  if (link.removedByUser) return;
  const m = link.concertId ? st.mine.get(link.concertId) : undefined;
  if (!m) return dropLink(st, link);
  if (m.role === "owner" && m.c.startsAt > st.now && !isOff(m.c)) {
    const [c] = await st.d.db.update(concerts).set({ status: "cancelled" }).where(eq(concerts.id, m.c.id)).returning();
    st.mine.set(m.c.id, { ...m, c: c! });
    await dropLink(st, link);
    return touchOtherMembers(st, m.c.id);
  }
  // A past owned concert stays as it is; an invited one stays for the other members. Either way: not recreated.
  await setLink(st, link, { removedByUser: true });
}

async function pullChanged(st: PullState, ev: GEvent, link: Link): Promise<void> {
  // Unchanged since our last write (or since the user removed it).
  if (ev.etag === link.etag) return;
  const m = link.concertId ? st.mine.get(link.concertId) : undefined;
  // The user restored an event they had deleted: it syncs again.
  if (link.removedByUser) return m && matchable(m) ? take(st, m, ev) : undefined;
  // The concert is gone or no longer mine: reconcile removes the event.
  if (!m) return;
  // Invited concerts are one-way: the app version overwrites the event.
  if (m.role !== "owner") return setLink(st, link, { appHash: "" });
  const appDirty = mappedHash(m.c) !== link.appHash;
  // Newest wins; a tie goes to the app.
  if (appDirty && !(new Date(ev.updated) > m.c.updatedAt)) return setLink(st, link, { appHash: "" });
  const mapped = await fillFromVenue(st.d.db, m.c.ownerId, fromEvent(ev, st.tz, m.c), m.c.id);
  const [c] = await st.d.db.update(concerts).set(mapped).where(eq(concerts.id, m.c.id)).returning();
  st.mine.set(c!.id, { ...m, c: c! });
  await setLink(st, link, { etag: ev.etag, appHash: mappedHash(c!) });
  await touchOtherMembers(st, c!.id);
}

/** The link values for an event taken over by a concert: an owned one keeps the event, an invited one rewrites it. */
const linkValues = (m: Mine, ev: GEvent) => ({
  eventId: ev.id,
  etag: ev.etag,
  appHash: m.role === "owner" ? mappedHash(m.c) : "",
  removedByUser: false,
});

async function pullNew(st: PullState, ev: GEvent): Promise<void> {
  const { d, conn, tz } = st;
  const marked = ev.extendedProperties?.private?.atcgangConcertId;
  const ours = marked ? st.mine.get(marked) : undefined;
  // Another user's event in a calendar they share with U, or one of a concert U left or that is gone: not U's.
  if (marked && !ours) return;
  if (ours && matchable(ours)) return take(st, ours, ev);

  const mapped = await fillFromVenue(d.db, conn.userId, fromEvent(ev, tz));
  const key = sameConcertKey(eventArtist(ev.summary ?? ""), mapped.startsAt, tz);
  const matches = [...st.mine.values()].filter(
    (m) =>
      matchable(m) &&
      (st.byConcert.get(m.c.id)?.removedByUser ?? true) &&
      sameConcertKey(m.c.artist, m.c.startsAt, tz) === key,
  );
  // The user's own concert keeps their event. An invited twin takes it only when no owned concert in scope
  // matches: an invited twin of an owned concert isn't pushed, so linking the event to it would delete the event.
  const match =
    matches.find((m) => m.role === "owner" && !isOff(m.c)) ?? matches.find((m) => m.role !== "owner") ?? matches[0];
  if (match) return take(st, match, ev);

  const imported = await d.db.transaction(async (tx) => {
    const [c] = await tx
      .insert(concerts)
      .values({ ...mapped, ownerId: conn.userId, status: mapped.startsAt < st.now ? "attended" : "planned" })
      .returning();
    await tx.insert(concertMembers).values({ concertId: c!.id, userId: conn.userId, role: "owner" });
    const [link] = await tx
      .insert(gcalLinks)
      .values({ userId: conn.userId, concertId: c!.id, eventId: ev.id, etag: ev.etag, appHash: mappedHash(c!) })
      .returning();
    return { c: c!, link: link! };
  });
  st.mine.set(imported.c.id, { c: imported.c, role: "owner" });
  remember(st, undefined, imported.link);
}

const isOff = (c: Concert) => c.status === "cancelled" || c.status === "skipped";

/** An invited concert that is cancelled or skipped can't take an event: U can't change its status. */
const matchable = (m: Mine) => m.role === "owner" || !isOff(m.c);

/**
 * An owned cancelled or skipped concert that takes an event is one the user put back in their calendar, so it
 * comes back into scope (and the event stays).
 */
async function revive(st: PullState, m: Mine): Promise<Mine> {
  if (!isOff(m.c)) return m;
  const status = m.c.startsAt < st.now ? "attended" : "planned";
  const [c] = await st.d.db.update(concerts).set({ status }).where(eq(concerts.id, m.c.id)).returning();
  const revived = { ...m, c: c! };
  st.mine.set(c!.id, revived);
  await touchOtherMembers(st, c!.id);
  return revived;
}

/** Queues a sync for the concert's other connected members; U's own run is the one in progress. */
async function touchOtherMembers(st: PullState, concertId: string): Promise<void> {
  const others = await st.d.db
    .select({ userId: concertMembers.userId })
    .from(concertMembers)
    .where(and(eq(concertMembers.concertId, concertId), ne(concertMembers.userId, st.conn.userId)));
  await touchUsers(st.d, others.map((o) => o.userId));
}

/**
 * Links the event to the concert (reviving it when needed), creating the link or pointing the concert's
 * existing one at this event. An event the existing link pointed to before is ours and goes, unless the user
 * deleted it already (removed by user).
 */
async function take(st: PullState, m: Mine, ev: GEvent): Promise<void> {
  const values = linkValues(await revive(st, m), ev);
  const existing = st.byConcert.get(m.c.id);
  if (!existing) {
    const [row] = await st.d.db.insert(gcalLinks).values({ userId: st.conn.userId, concertId: m.c.id, ...values }).returning();
    return remember(st, undefined, row!);
  }
  await setLink(st, existing, values);
  if (existing.eventId === ev.id) return;
  // Say, a reconcile that stopped before saving the link, or a copy of our event: this one takes over.
  st.gone.add(existing.eventId);
  if (!existing.removedByUser) {
    await st.d.google.deleteEvent(st.token, st.conn.calendarId!, existing.eventId).catch(() => undefined);
  }
}

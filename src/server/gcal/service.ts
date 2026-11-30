import { and, eq, inArray } from "drizzle-orm";
import { concertMembers, gcalConnections } from "../db/schema.js";
import { touchUsers, type GcalDeps } from "./connection.js";
import { syncUser } from "./sync.js";

export type Gcal = {
  deps: GcalDeps;
  /** Queues a sync (debounced unless delayMs is 0) for each of these users that has an active connection. */
  touchUsers(ids: string[], opts?: { delayMs?: number }): Promise<void>;
  /** Members of the concert whose Google Calendar connection is active. */
  connectedMembers(concertId: string): Promise<string[]>;
  touchConcert(concertId: string): Promise<void>;
};

export function createGcal(d: GcalDeps): Gcal {
  const active = async (ids: string[]) => {
    if (!ids.length) return [];
    const rows = await d.db
      .select({ userId: gcalConnections.userId })
      .from(gcalConnections)
      .where(and(inArray(gcalConnections.userId, ids), eq(gcalConnections.status, "active")));
    return rows.map((r) => r.userId);
  };

  const gcal: Gcal = {
    deps: d,
    touchUsers: (ids, opts) => touchUsers(d, ids, opts),
    async connectedMembers(concertId) {
      const members = await d.db.select({ userId: concertMembers.userId }).from(concertMembers).where(eq(concertMembers.concertId, concertId));
      return active(members.map((m) => m.userId));
    },
    async touchConcert(concertId) {
      await gcal.touchUsers(await gcal.connectedMembers(concertId));
    },
  };

  // short: at most one queued sync per user (singletonKey), so a burst of changes runs one sync.
  d.jobs.register("gcal-sync", (data) => syncUser(d, String(data.userId)), { policy: "short" });
  d.jobs.register("gcal-sync-all", async () => {
    const rows = await d.db.select({ userId: gcalConnections.userId }).from(gcalConnections).where(eq(gcalConnections.status, "active"));
    await gcal.touchUsers(rows.map((r) => r.userId));
  });
  d.jobs.schedule("gcal-sync-all", "*/15 * * * *");
  return gcal;
}

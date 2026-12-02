import { and, desc, eq, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { concerts } from "../db/schema.js";
import { formatLocation, knownCountry } from "../../shared/countries.js";
import { parseLocation, type Place } from "../gcal/mapping.js";

const PLACE_FIELDS = ["address", "postalCode", "city", "country"] as const;

/**
 * Fills the empty address, postal code, city and country of `place` from the owner's most recent other concert
 * at the same venue (matched case-insensitively). Fields that are already set are kept.
 */
export async function fillFromVenue<T extends Place>(db: Db, ownerId: string, place: T, exceptId?: string): Promise<T> {
  if (!place.venue || PLACE_FIELDS.every((k) => place[k])) return place;
  const [known] = await db
    .select({ address: concerts.address, postalCode: concerts.postalCode, city: concerts.city, country: concerts.country })
    .from(concerts)
    .where(
      and(
        eq(concerts.ownerId, ownerId),
        sql`lower(${concerts.venue}) = lower(${place.venue})`,
        or(ne(concerts.address, ""), ne(concerts.city, "")),
        exceptId ? ne(concerts.id, exceptId) : undefined,
      ),
    )
    .orderBy(desc(concerts.updatedAt))
    .limit(1);
  if (!known) return place;
  const filled = { ...place };
  for (const k of PLACE_FIELDS) if (!filled[k]) filled[k] = known[k];
  return filled;
}

/**
 * Splits locations stored before concerts had an address, e.g. city "Vesterbrogade 3" and country
 * "1630 KØBENHAVN V" from a calendar import, and gives countries the list's spelling ("NL" → "Netherlands").
 * Safe to run on every start: concerts that already look right are left alone. Returns how many changed.
 */
export async function repairPlaces(db: Db): Promise<number> {
  const rows = await db
    .select({ id: concerts.id, venue: concerts.venue, city: concerts.city, country: concerts.country })
    .from(concerts)
    .where(and(eq(concerts.address, ""), eq(concerts.postalCode, "")));
  let changed = 0;
  for (const r of rows) {
    let next: Partial<Place> | null = null;
    const parsed = parseLocation(formatLocation(r));
    // Only trust the re-split when it found a postal code and kept the venue name as it was.
    if (parsed.postalCode && parsed.venue === r.venue) {
      next = { address: parsed.address, postalCode: parsed.postalCode, city: parsed.city, country: parsed.country };
    }
    const country = knownCountry(next?.country ?? r.country);
    if (country && country !== (next?.country ?? r.country)) next = { ...next, country };
    if (!next) continue;
    // Don't bump updatedAt: this is a data fix, not a user edit, and calendar sync uses it to pick the newest side.
    await db.update(concerts).set({ ...next, updatedAt: sql`${concerts.updatedAt}` }).where(eq(concerts.id, r.id));
    changed++;
  }
  return changed;
}

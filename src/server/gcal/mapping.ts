import { createHash } from "node:crypto";
import type { concerts } from "../db/schema.js";
import type { GEvent, GEventBody } from "./google.js";
import { formatLocation, knownCountry } from "../../shared/countries.js";

type Concert = typeof concerts.$inferSelect;

export type MappedFields = Pick<
  Concert,
  "artist" | "title" | "venue" | "address" | "postalCode" | "city" | "country" | "startsAt" | "endsAt" | "notes"
>;

const DEFAULT_LENGTH_MS = 3 * 60 * 60 * 1000;
/** A concert needs an artist; an event without a title gets this one. */
export const UNTITLED = "(untitled)";
/** The longest notes a concert can hold. */
const MAX_NOTES = 20000;
const SEPARATOR = " – ";

function summaryOf(c: Pick<Concert, "artist" | "title">): string {
  return c.title ? `${c.artist}${SEPARATOR}${c.title}` : c.artist;
}

function locationOf(c: Pick<Concert, "venue" | "address" | "postalCode" | "city" | "country">): string {
  return formatLocation(c);
}

export function toEventBody(c: Concert, baseUrl: string, timeZone: string): GEventBody {
  const end = c.endsAt ?? new Date(c.startsAt.getTime() + DEFAULT_LENGTH_MS);
  return {
    summary: summaryOf(c),
    location: locationOf(c),
    description: c.notes,
    start: { dateTime: c.startsAt.toISOString(), timeZone },
    end: { dateTime: end.toISOString(), timeZone },
    extendedProperties: { private: { atcgangConcertId: c.id } },
    source: { title: "ATC Gang", url: `${baseUrl}/concerts/${c.id}` },
  };
}

export function fromEvent(e: GEvent, timeZone: string, current?: MappedFields): MappedFields {
  const summary = (e.summary ?? "").trim();
  let artist = summary;
  let title: string | null = null;
  if (current) {
    const prefix = `${current.artist}${SEPARATOR}`;
    if (summary.startsWith(prefix) && summary.length > prefix.length) {
      artist = current.artist;
      title = summary.slice(prefix.length).trim() || null;
    }
  }

  const loc = e.location ?? "";
  const place = current && loc === locationOf(current) ? current : parseLocation(loc);

  const startsAt = e.start?.dateTime
    ? new Date(e.start.dateTime)
    : e.start?.date
      ? zonedMidnight(e.start.date, timeZone)
      : (current?.startsAt ?? new Date(NaN));
  let endsAt = e.end?.dateTime ? new Date(e.end.dateTime) : null;
  // A concert without an end is pushed with the default length; that end is ours, not the user's.
  if (current && current.endsAt === null && endsAt?.getTime() === startsAt.getTime() + DEFAULT_LENGTH_MS) {
    endsAt = null;
  }

  return {
    artist: artist || UNTITLED,
    title,
    venue: place.venue,
    address: place.address,
    postalCode: place.postalCode,
    city: place.city,
    country: place.country,
    startsAt,
    endsAt,
    notes: (e.description ?? "").slice(0, MAX_NOTES),
  };
}

export function mappedHash(c: MappedFields): string {
  const canonical = JSON.stringify([
    c.artist,
    c.title,
    c.venue,
    c.city,
    c.country,
    c.startsAt.toISOString(),
    c.endsAt ? c.endsAt.toISOString() : null,
    c.notes,
    // Appended only when set, so concerts without an address keep the hash they had before these fields existed.
    ...(c.address || c.postalCode ? [c.address, c.postalCode] : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** "1101 AX Amsterdam", "1630 København V", "75001 Paris", "00-950 Warszawa", "SW1A 1AA London". */
const POSTCODE_CITY = /^(\d{4}\s?[A-Z]{2}(?=\s)|\d{3,5}|\d{2}-\d{3}|[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2})\s+(.+)$/;

export type Place = { venue: string; address: string; postalCode: string; city: string; country: string };

/**
 * Splits a calendar location like "Venue, Street 1, 1234 AB City, Country". The part that starts with a
 * postal code is the city; parts between the venue and it are the address. A known country name at the end
 * is the country. Without a postal code it falls back to "Venue[, …], City[, Country]".
 */
export function parseLocation(loc: string): Place {
  const parts = loc
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const place: Place = { venue: parts[0] ?? "", address: "", postalCode: "", city: "", country: "" };
  const rest = parts.slice(1);
  if (!rest.length) return place;

  const country = knownCountry(rest[rest.length - 1]!);
  if (country && rest.length > 1) {
    place.country = country;
    rest.pop();
  }
  const i = rest.findIndex((p) => POSTCODE_CITY.test(p));
  if (i >= 0) {
    const [, postal, city] = POSTCODE_CITY.exec(rest[i]!)!;
    place.postalCode = postal!;
    place.city = city!;
    place.address = rest.slice(0, i).join(", ");
    if (!place.country && i < rest.length - 1) place.country = rest.slice(i + 1).join(", ");
    return place;
  }
  if (!place.country && rest.length > 1) place.country = rest.pop()!;
  place.city = rest.pop()!;
  place.address = rest.join(", ");
  return place;
}

function zonedParts(d: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Offset of the zone from UTC at the given instant, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  const p = zonedParts(new Date(instant), timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(instant / 1000) * 1000;
}

/** "YYYY-MM-DD" of the instant as seen in the zone. */
export function localDate(d: Date, timeZone: string): string {
  const p = zonedParts(d, timeZone);
  return `${String(p.y).padStart(4, "0")}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** The instant at which the given calendar date starts in the zone. */
export function zonedMidnight(date: string, timeZone: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetAt(wall, timeZone);
  // The offset at the first guess can differ from the offset at midnight itself around a DST change.
  t = wall - offsetAt(t, timeZone);
  return new Date(t);
}

export function sameConcertKey(artist: string, startsAt: Date, timeZone: string): string {
  return `${artist.trim().toLowerCase()}|${localDate(startsAt, timeZone)}`;
}

export function eventArtist(summary: string): string {
  const i = summary.indexOf(SEPARATOR);
  return (i === -1 ? summary : summary.slice(0, i)).trim();
}

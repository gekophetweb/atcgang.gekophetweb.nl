import { createHash } from "node:crypto";
import type { concerts } from "../db/schema.js";
import type { GEvent, GEventBody } from "./google.js";

type Concert = typeof concerts.$inferSelect;

export type MappedFields = Pick<
  Concert,
  "artist" | "title" | "venue" | "city" | "country" | "startsAt" | "endsAt" | "notes"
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

function locationOf(c: Pick<Concert, "venue" | "city" | "country">): string {
  return [c.venue, c.city, c.country].filter(Boolean).join(", ");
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
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

const POSTCODE = /^\d{4,5}(\s?[A-Z]{2})?\s+/;

export function parseLocation(loc: string): { venue: string; city: string; country: string } {
  const parts = loc
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const strip = (s: string) => s.replace(POSTCODE, "");
  if (parts.length === 0) return { venue: "", city: "", country: "" };
  if (parts.length === 1) return { venue: parts[0]!, city: "", country: "" };
  if (parts.length === 2) return { venue: parts[0]!, city: strip(parts[1]!), country: "" };
  return { venue: parts[0]!, city: strip(parts[parts.length - 2]!), country: parts[parts.length - 1]! };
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

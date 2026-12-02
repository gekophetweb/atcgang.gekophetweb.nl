import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { concerts } from "../src/server/db/schema.js";
import type { GEvent } from "../src/server/gcal/google.js";
import {
  eventArtist,
  fromEvent,
  localDate,
  mappedHash,
  parseLocation,
  sameConcertKey,
  toEventBody,
  zonedMidnight,
} from "../src/server/gcal/mapping.js";

type Concert = typeof concerts.$inferSelect;

const TZ = "Europe/Amsterdam";

function concert(over: Partial<Concert> = {}): Concert {
  return {
    id: "c0ffee00-0000-4000-8000-000000000001",
    ownerId: "u1",
    artist: "Muse",
    title: "Will of the People",
    venue: "Ziggo Dome",
    address: "",
    postalCode: "",
    city: "Amsterdam",
    country: "",
    startsAt: new Date("2026-12-05T19:00:00.000Z"),
    endsAt: null,
    status: "planned",
    ticketInfo: null,
    setlistUrl: null,
    notes: "Bring earplugs",
    rating: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

function event(over: Partial<GEvent> = {}): GEvent {
  return { id: "e1", etag: "x", status: "confirmed", updated: "2026-01-01T00:00:00Z", ...over };
}

describe("toEventBody", () => {
  it("uses artist – title and joins location", () => {
    const c = concert();
    const b = toEventBody(c, "https://atc.example", TZ);
    expect(b.summary).toBe("Muse – Will of the People");
    expect(b.location).toBe("Ziggo Dome, Amsterdam");
    expect(b.description).toBe("Bring earplugs");
    expect(b.start).toEqual({ dateTime: c.startsAt.toISOString(), timeZone: TZ });
    expect(b.extendedProperties?.private?.atcgangConcertId).toBe(c.id);
    expect(b.source).toEqual({ title: "ATC Gang", url: `https://atc.example/concerts/${c.id}` });
  });

  it("uses the artist alone without a title", () => {
    expect(toEventBody(concert({ title: null }), "https://x", TZ).summary).toBe("Muse");
  });

  it("defaults end to start + 3 h when endsAt is null", () => {
    const b = toEventBody(concert(), "https://x", TZ);
    expect(b.end).toEqual({ dateTime: "2026-12-05T22:00:00.000Z", timeZone: TZ });
  });

  it("uses endsAt when set", () => {
    const b = toEventBody(concert({ endsAt: new Date("2026-12-05T21:00:00.000Z") }), "https://x", TZ);
    expect(b.end?.dateTime).toBe("2026-12-05T21:00:00.000Z");
  });
});

describe("fromEvent", () => {
  const timed = { start: { dateTime: "2026-12-05T20:00:00+01:00" }, end: { dateTime: "2026-12-05T23:00:00+01:00" } };

  it("takes the whole summary as artist for a new concert", () => {
    const m = fromEvent(event({ summary: "Muse – Live", ...timed }), TZ);
    expect(m.artist).toBe("Muse – Live");
    expect(m.title).toBeNull();
  });

  it("keeps artist and updates title when summary still starts with artist", () => {
    const current = concert();
    const m = fromEvent(event({ summary: "Muse – Encore", ...timed }), TZ, current);
    expect(m.artist).toBe("Muse");
    expect(m.title).toBe("Encore");
    const other = fromEvent(event({ summary: "Coldplay", ...timed }), TZ, current);
    expect(other.artist).toBe("Coldplay");
    expect(other.title).toBeNull();
  });

  it("drops the title when the summary is exactly the artist", () => {
    const m = fromEvent(event({ summary: "Muse", ...timed }), TZ, concert());
    expect(m.artist).toBe("Muse");
    expect(m.title).toBeNull();
  });

  it("uses dateTime instants directly and end.dateTime as endsAt", () => {
    const m = fromEvent(event({ summary: "A", ...timed }), TZ);
    expect(m.startsAt.toISOString()).toBe("2026-12-05T19:00:00.000Z");
    expect(m.endsAt?.toISOString()).toBe("2026-12-05T22:00:00.000Z");
  });

  it("keeps endsAt null when the end is the pushed default of start + 3 h", () => {
    const current = concert({ endsAt: null });
    const pushed = toEventBody(current, "https://x", TZ);
    expect(fromEvent(event(pushed), TZ, current).endsAt).toBeNull();
    const longer = { ...pushed, end: { dateTime: "2026-12-05T23:00:00.000Z" } };
    expect(fromEvent(event(longer), TZ, current).endsAt?.toISOString()).toBe("2026-12-05T23:00:00.000Z");
    const set = concert({ endsAt: new Date("2026-12-05T21:00:00.000Z") });
    expect(fromEvent(event(pushed), TZ, set).endsAt?.toISOString()).toBe("2026-12-05T22:00:00.000Z");
    expect(fromEvent(event(pushed), TZ).endsAt?.toISOString()).toBe("2026-12-05T22:00:00.000Z");
  });

  it("maps all-day events to local midnight with no end", () => {
    const m = fromEvent(event({ summary: "A", start: { date: "2026-12-05" }, end: { date: "2026-12-06" } }), TZ);
    expect(m.startsAt.toISOString()).toBe("2026-12-04T23:00:00.000Z");
    expect(m.endsAt).toBeNull();
  });

  it("parses location and maps description to notes", () => {
    const m = fromEvent(
      event({ summary: "A", location: "Paradiso, Amsterdam", description: "hi", ...timed }),
      TZ,
    );
    expect(m).toMatchObject({ venue: "Paradiso", city: "Amsterdam", country: "", notes: "hi" });
    const empty = fromEvent(event({ summary: "A", ...timed }), TZ);
    expect(empty).toMatchObject({ venue: "", city: "", country: "", notes: "" });
  });

  it("keeps the current location parts when the location text is unchanged", () => {
    const current = concert({ venue: "Ziggo Dome", city: "Amsterdam", country: "Netherlands" });
    const m = fromEvent(event({ summary: "A", location: "Ziggo Dome, Amsterdam, Netherlands", ...timed }), TZ, current);
    expect(m).toMatchObject({ venue: "Ziggo Dome", city: "Amsterdam", country: "Netherlands" });
  });
});

describe("parseLocation", () => {
  const place = (venue: string, address: string, postalCode: string, city: string, country: string) => ({ venue, address, postalCode, city, country });

  it("splits venue, address, postal code, city and country", () => {
    expect(parseLocation("Ziggo Dome, De Passage 100, 1101 AX Amsterdam, Netherlands")).toEqual(place("Ziggo Dome", "De Passage 100", "1101 AX", "Amsterdam", "Netherlands"));
    expect(parseLocation("Glassalen i Tivoli, Vesterbrogade 3, 1630 KØBENHAVN V")).toEqual(place("Glassalen i Tivoli", "Vesterbrogade 3", "1630", "KØBENHAVN V", ""));
    expect(parseLocation("Accor Arena, 8 Bd de Bercy, 75012 Paris, France")).toEqual(place("Accor Arena", "8 Bd de Bercy", "75012", "Paris", "France"));
    expect(parseLocation("Paradiso, 1017 SG Amsterdam")).toEqual(place("Paradiso", "", "1017 SG", "Amsterdam", ""));
  });

  it("recognises country names in other spellings", () => {
    expect(parseLocation("Paradiso, Amsterdam, Nederland")).toEqual(place("Paradiso", "", "", "Amsterdam", "Netherlands"));
    expect(parseLocation("Paradiso, Weteringschans 6, Amsterdam, The Netherlands")).toEqual(place("Paradiso", "Weteringschans 6", "", "Amsterdam", "Netherlands"));
  });

  it("handles short forms and empty", () => {
    expect(parseLocation("Paradiso, Amsterdam")).toEqual(place("Paradiso", "", "", "Amsterdam", ""));
    expect(parseLocation("Ziggo Dome, Amsterdam, NL")).toEqual(place("Ziggo Dome", "", "", "Amsterdam", "Netherlands"));
    expect(parseLocation("Paradiso")).toEqual(place("Paradiso", "", "", "", ""));
    expect(parseLocation("")).toEqual(place("", "", "", "", ""));
  });
});

describe("time zone helpers", () => {
  it("zonedMidnight handles DST", () => {
    expect(zonedMidnight("2026-07-01", TZ).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    expect(zonedMidnight("2026-12-05", TZ).toISOString()).toBe("2026-12-04T23:00:00.000Z");
    expect(zonedMidnight("2026-03-29", TZ).toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(zonedMidnight("2026-03-30", TZ).toISOString()).toBe("2026-03-29T22:00:00.000Z");
  });

  it("localDate uses the zone", () => {
    expect(localDate(new Date("2026-12-04T23:30:00Z"), TZ)).toBe("2026-12-05");
    expect(localDate(new Date("2026-12-04T23:30:00Z"), "UTC")).toBe("2026-12-04");
  });

  it("sameConcertKey normalises artist and uses the local date", () => {
    expect(sameConcertKey("  MUSE ", new Date("2026-12-04T23:30:00Z"), TZ)).toBe("muse|2026-12-05");
  });
});

describe("eventArtist", () => {
  it("returns the part before the en dash, or the whole summary", () => {
    expect(eventArtist("Muse – Live")).toBe("Muse");
    expect(eventArtist("  Muse  ")).toBe("Muse");
    expect(eventArtist("Muse - Live")).toBe("Muse - Live");
  });
});

describe("mappedHash", () => {
  it("changes when notes change and ignores unmapped fields", () => {
    const c = concert();
    expect(mappedHash({ ...c, address: "De Passage 100" })).not.toBe(mappedHash(c));
    // Without an address the hash is what it was before the address fields existed, so nothing resyncs.
    const before = JSON.stringify([c.artist, c.title, c.venue, c.city, c.country, c.startsAt.toISOString(), null, c.notes]);
    expect(mappedHash(c)).toBe(createHash("sha256").update(before).digest("hex"));
    expect(mappedHash(c)).toMatch(/^[0-9a-f]{64}$/);
    const rated = concert({ rating: 5, status: "attended" });
    expect(mappedHash(c)).toBe(mappedHash(rated));
    expect(mappedHash(c)).not.toBe(mappedHash({ ...c, notes: "other" }));
  });
});

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { concerts } from "../src/server/db/schema.js";
import { fillFromVenue, repairPlaces } from "../src/server/domain/places.js";
import { COUNTRIES, DEFAULT_COUNTRY, formatLocation, knownCountry } from "../src/shared/countries.js";
import { resetDb, testServices, user } from "./helpers.js";

const s = await testServices();
afterAll(() => s.close());
beforeEach(() => resetDb(s.db));

async function add(u: Awaited<ReturnType<typeof user>>, over: Record<string, unknown>) {
  const res = await u.api.post("/api/concerts", { artist: "Muse", startsAt: "2026-04-19T17:30:00Z", ...over });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; address: string; postalCode: string; city: string; country: string };
}

const placeOf = async (id: string) => {
  const [c] = await s.db.select().from(concerts).where(eq(concerts.id, id));
  return { venue: c!.venue, address: c!.address, postalCode: c!.postalCode, city: c!.city, country: c!.country, updatedAt: c!.updatedAt };
};

describe("countries", () => {
  it("lists every country by name and knows codes and common spellings", () => {
    expect(COUNTRIES.length).toBeGreaterThan(240);
    expect(COUNTRIES).toContain(DEFAULT_COUNTRY);
    expect(knownCountry("NL")).toBe("Netherlands");
    expect(knownCountry("the netherlands")).toBe("Netherlands");
    expect(knownCountry("dk")).toBe("Denmark");
    expect(knownCountry("UK")).toBe("United Kingdom");
    expect(knownCountry("Atlantis")).toBeUndefined();
    expect(formatLocation({ venue: "Ziggo Dome", address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "Netherlands" })).toBe(
      "Ziggo Dome, De Passage 100, 1101 AX Amsterdam, Netherlands",
    );
  });
});

describe("concert address", () => {
  it("stores address and postal code and gives known countries the list's spelling", async () => {
    const anna = await user(s, "anna@example.com");
    const c = await add(anna, { venue: "Ziggo Dome", address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "nl" });
    expect(c).toMatchObject({ address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "Netherlands" });
    const free = await add(anna, { venue: "Somewhere", country: "Middle-earth" });
    expect(free.country).toBe("Middle-earth");
  });
});

describe("repairPlaces", () => {
  it("splits locations from before the address fields and normalises countries, without touching updatedAt", async () => {
    const anna = await user(s, "anna@example.com");
    // As a calendar import stored "Glassalen i Tivoli, Vesterbrogade 3, 1630 KØBENHAVN V" before this change.
    const tivoli = await add(anna, { venue: "Glassalen i Tivoli", city: "Vesterbrogade 3", country: "1630 KØBENHAVN V" });
    const paradiso = await add(anna, { venue: "Paradiso", city: "Amsterdam" });
    await s.db.update(concerts).set({ country: "NL" }).where(eq(concerts.id, paradiso.id)); // stored before countries were normalised
    const fine = await add(anna, { venue: "Ziggo Dome", city: "Amsterdam", country: "Netherlands" });
    const before = await placeOf(tivoli.id);

    expect(await repairPlaces(s.db)).toBe(2);
    expect(await placeOf(tivoli.id)).toMatchObject({ address: "Vesterbrogade 3", postalCode: "1630", city: "KØBENHAVN V", country: "", updatedAt: before.updatedAt });
    expect(await placeOf(paradiso.id)).toMatchObject({ city: "Amsterdam", country: "Netherlands" });
    expect(await placeOf(fine.id)).toMatchObject({ address: "", city: "Amsterdam", country: "Netherlands" });
    expect(await repairPlaces(s.db)).toBe(0);
  });
});

describe("fillFromVenue", () => {
  it("fills empty place fields from the owner's last concert at the same venue", async () => {
    const anna = await user(s, "anna@example.com");
    const bob = await user(s, "bob@example.com");
    await add(anna, { venue: "Ziggo Dome", address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "Netherlands" });
    const blank = { venue: "ziggo dome", address: "", postalCode: "", city: "", country: "" };

    expect(await fillFromVenue(s.db, anna.id, blank)).toEqual({ venue: "ziggo dome", address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "Netherlands" });
    expect(await fillFromVenue(s.db, anna.id, { ...blank, city: "Elsewhere" })).toMatchObject({ address: "De Passage 100", city: "Elsewhere" });
    // Another user's concerts are private.
    expect(await fillFromVenue(s.db, bob.id, blank)).toEqual(blank);
    expect(await fillFromVenue(s.db, anna.id, { ...blank, venue: "Paradiso" })).toMatchObject({ address: "", city: "" });
  });
});

describe("location filters", () => {
  it("filters by country and city, lists places and finds incomplete locations", async () => {
    const anna = await user(s, "anna@example.com");
    const full = { address: "De Passage 100", postalCode: "1101 AX", city: "Amsterdam", country: "Netherlands" };
    const ziggo = await add(anna, { venue: "Ziggo Dome", ...full });
    const noAddress = await add(anna, { venue: "Paradiso", city: "Amsterdam", country: "Netherlands" });
    const odd = await add(anna, { venue: "Tivoli", address: "Vesterbrogade 3", postalCode: "1630", city: "København", country: "Narnia" });
    const london = await add(anna, { venue: "Wembley", address: "Wembley Park", postalCode: "HA9 0WS", city: "London", country: "UK" });
    const ids = async (query: string) => ((await (await anna.api.get(`/api/concerts${query}`)).json()) as { id: string }[]).map((c) => c.id).sort();

    expect(await ids("?country=netherlands")).toEqual([ziggo.id, noAddress.id].sort());
    expect(await ids("?city=LONDON")).toEqual([london.id]);
    expect(await ids("?place=incomplete")).toEqual([noAddress.id, odd.id].sort());

    const places = await (await anna.api.get("/api/concerts/places")).json();
    expect(places.countries).toEqual([
      { name: "Narnia", count: 1 },
      { name: "Netherlands", count: 2 },
      { name: "United Kingdom", count: 1 },
    ]);
    expect(places.cities).toContainEqual({ name: "Amsterdam", country: "Netherlands", count: 2 });
    expect(places.incomplete).toBe(2);
    // Other users see nothing of Anna's places.
    const bob = await user(s, "bob@example.com");
    expect(await (await bob.api.get("/api/concerts/places")).json()).toEqual({ countries: [], cities: [], incomplete: 0 });
  });
});

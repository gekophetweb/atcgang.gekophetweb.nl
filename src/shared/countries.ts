// ISO 3166-1 alpha-2 codes; names come from Intl so they stay current and correctly spelled.
const CODES =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(
    " ",
  );

const names = new Intl.DisplayNames(["en"], { type: "region" });

/** Every country by its English name, sorted. Concerts store the name. */
export const COUNTRIES: readonly string[] = [...new Set(CODES.map((c) => names.of(c) ?? c))].sort((a, b) => a.localeCompare(b));

export const DEFAULT_COUNTRY = "Netherlands";

const byLower = new Map(COUNTRIES.map((c) => [c.toLowerCase(), c]));
// Two-letter codes ("NL", "DK") as people and calendars often write them.
for (const code of CODES) {
  const name = names.of(code);
  if (name) byLower.set(code.toLowerCase(), name);
}
// Common ways people write a few countries that differ from the Intl name.
for (const [alias, name] of [
  ["the netherlands", "Netherlands"],
  ["nederland", "Netherlands"],
  ["holland", "Netherlands"],
  ["uk", "United Kingdom"],
  ["england", "United Kingdom"],
  ["usa", "United States"],
  ["united states of america", "United States"],
  ["deutschland", "Germany"],
  ["belgië", "Belgium"],
  ["belgique", "Belgium"],
  ["danmark", "Denmark"],
] as const) {
  byLower.set(alias, name);
}

/** The list's spelling of a country name or code, or undefined when it isn't a known country. */
export function knownCountry(name: string): string | undefined {
  return byLower.get(name.trim().toLowerCase());
}

/** One line for maps and calendars: "Venue, Street 1, 1234 AB City, Country". */
export function formatLocation(c: { venue: string; address?: string; postalCode?: string; city: string; country: string }): string {
  const town = [c.postalCode, c.city].filter(Boolean).join(" ");
  return [c.venue, c.address, town, c.country].filter(Boolean).join(", ");
}

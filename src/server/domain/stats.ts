import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

interface ConcertRef {
  id: string;
  artist: string;
  venue: string;
  city: string;
  startsAt: string;
}
type ConcertRow = { id: string; artist: string; venue: string; city: string; starts_at: string };
const ref = (r: ConcertRow | undefined): ConcertRef | null =>
  r ? { id: r.id, artist: r.artist, venue: r.venue, city: r.city, startsAt: new Date(r.starts_at).toISOString() } : null;

/**
 * Numbers over the user's past concerts (any concert they're a member of that has started and
 * wasn't cancelled or skipped). `tz` is an IANA zone for years, months, weekdays and "on this day".
 * `year` narrows everything to that calendar year, except `perYear`, `years` and `onThisDay`.
 */
export async function concertStats(db: Db, userId: string, now = new Date(), tz = "UTC", year?: number) {
  const nowIso = now.toISOString();
  const inYear = year === undefined ? sql`` : sql`and extract(year from c.starts_at at time zone ${tz})::int = ${year}::int`;
  const mine = sql`select c.* from concerts c join concert_members m on m.concert_id = c.id where m.user_id = ${userId}`;
  const allPast = sql`${mine} and c.starts_at < ${nowIso} and c.status not in ('cancelled','skipped')`;
  const past = sql`${allPast} ${inYear}`;

  const [totals] = await db.execute<{
    concerts: number;
    artists: number;
    venues: number;
    cities: number;
    countries: number;
    photos: number;
    people: number;
    new_artists: number;
    upcoming: number;
  }>(sql`
    with p as (${past})
    select count(*)::int as concerts,
           count(distinct lower(artist))::int as artists,
           count(distinct lower(nullif(venue, '')))::int as venues,
           count(distinct lower(nullif(city, '')))::int as cities,
           count(distinct lower(nullif(country, '')))::int as countries,
           (select count(*)::int from photos ph where ph.concert_id in (select id from p)) as photos,
           (select count(distinct cp.person_id)::int from concert_people cp join people pe on pe.id = cp.person_id
              where pe.owner_id = ${userId} and cp.concert_id in (select id from p)) as people,
           (select count(*)::int from (
              select 1 from (${allPast}) a group by lower(a.artist)
              having min(extract(year from a.starts_at at time zone ${tz}))::int = ${year ?? null}::int) f) as new_artists,
           (select count(*)::int from (${mine} and c.starts_at >= ${nowIso} and c.status in ('planned','attending') ${inYear}) u) as upcoming
    from p`);

  const perYear = await db.execute<{ year: number; count: number }>(sql`
    with p as (${allPast})
    select extract(year from starts_at at time zone ${tz})::int as year, count(*)::int as count
    from p group by 1 order by 1`);

  const years = await db.execute<{ year: number }>(sql`
    select distinct extract(year from c.starts_at at time zone ${tz})::int as year
    from concerts c join concert_members m on m.concert_id = c.id where m.user_id = ${userId} order by 1`);

  const byStatus = await db.execute<{ status: string; count: number }>(sql`
    with p as (${mine} ${inYear}) select status::text, count(*)::int as count from p group by 1`);

  const perMonth = await db.execute<{ month: number; count: number }>(sql`
    with p as (${past})
    select extract(month from starts_at at time zone ${tz})::int as month, count(*)::int as count from p group by 1`);

  const perWeekday = await db.execute<{ dow: number; count: number }>(sql`
    with p as (${past})
    select extract(isodow from starts_at at time zone ${tz})::int as dow, count(*)::int as count from p group by 1`);

  const [ratingAgg] = await db.execute<{ average: number | null; rated: number }>(sql`
    with p as (${past}) select round(avg(rating)::numeric, 2)::float as average, count(rating)::int as rated from p`);
  const ratingRows = await db.execute<{ rating: number; count: number }>(sql`
    with p as (${past}) select rating, count(*)::int as count from p where rating is not null group by 1`);

  const topRated = await db.execute<ConcertRow & { rating: number }>(sql`
    with p as (${past})
    select id, artist, venue, city, starts_at, rating from p where rating is not null
    order by rating desc, starts_at desc limit 5`);

  const topArtists = await db.execute<{ name: string; count: number }>(sql`
    with p as (${past})
    select min(artist) as name, count(*)::int as count from p
    group by lower(artist) order by count desc, name limit 10`);

  const topVenues = await db.execute<{ name: string; city: string; count: number }>(sql`
    with p as (${past})
    select min(venue) as name, min(city) as city, count(*)::int as count from p
    where venue <> '' group by lower(venue) order by count desc, name limit 10`);

  const topCities = await db.execute<{ name: string; country: string; count: number }>(sql`
    with p as (${past})
    select min(city) as name, min(country) as country, count(*)::int as count from p
    where city <> '' group by lower(city) order by count desc, name limit 10`);

  const topCountries = await db.execute<{ name: string; count: number }>(sql`
    with p as (${past})
    select min(country) as name, count(*)::int as count from p
    where country <> '' group by lower(country) order by count desc, name limit 10`);

  const topPeople = await db.execute<{ id: string; name: string; count: number }>(sql`
    with p as (${past})
    select pe.id, pe.name, count(*)::int as count from p
    join concert_people cp on cp.concert_id = p.id
    join people pe on pe.id = cp.person_id and pe.owner_id = ${userId}
    group by pe.id, pe.name order by count desc, pe.name limit 10`);

  const [first] = await db.execute<ConcertRow>(sql`
    with p as (${past}) select id, artist, venue, city, starts_at from p order by starts_at, id limit 1`);
  const [latest] = await db.execute<ConcertRow>(sql`
    with p as (${past}) select id, artist, venue, city, starts_at from p order by starts_at desc, id limit 1`);

  const [gap] = await db.execute<ConcertRow & { days: number; prev_id: string; prev_artist: string; prev_venue: string; prev_city: string; prev_starts_at: string }>(sql`
    with p as (${past}),
    o as (
      select id, artist, venue, city, starts_at,
        lag(id) over w as prev_id, lag(artist) over w as prev_artist, lag(venue) over w as prev_venue,
        lag(city) over w as prev_city, lag(starts_at) over w as prev_starts_at
      from p window w as (order by starts_at, id)
    )
    select *, floor(extract(epoch from starts_at - prev_starts_at) / 86400)::int as days
    from o where prev_id is not null order by starts_at - prev_starts_at desc, starts_at limit 1`);

  const [busiest] = await db.execute<{ month: string; count: number }>(sql`
    with p as (${past})
    select to_char(starts_at at time zone ${tz}, 'YYYY-MM') as month, count(*)::int as count
    from p group by 1 order by count desc, month limit 1`);

  const onThisDay = await db.execute<{ id: string; artist: string; venue: string; city: string; starts_at: string; photo_count: number }>(sql`
    with p as (${allPast})
    select p.id, p.artist, p.venue, p.city, p.starts_at,
      (select count(*)::int from photos ph where ph.concert_id = p.id) as photo_count
    from p
    where to_char(starts_at at time zone ${tz}, 'MM-DD') = to_char(${nowIso}::timestamptz at time zone ${tz}, 'MM-DD')
      and extract(year from starts_at at time zone ${tz}) < extract(year from ${nowIso}::timestamptz at time zone ${tz})
    order by starts_at desc`);

  const t = totals ?? { concerts: 0, artists: 0, venues: 0, cities: 0, countries: 0, photos: 0, people: 0, new_artists: 0, upcoming: 0 };
  const distribution = [1, 2, 3, 4, 5].map((n) => ratingRows.find((r) => r.rating === n)?.count ?? 0);

  return {
    year: year ?? null,
    years: years.map((r) => r.year),
    totals: {
      concerts: t.concerts,
      artists: t.artists,
      venues: t.venues,
      photos: t.photos,
      cities: t.cities,
      countries: t.countries,
      people: t.people,
      /** artists seen for the first time ever in `year`; null without a year */
      newArtists: year === undefined ? null : t.new_artists,
      /** planned or going concerts still to come (in `year`, if given) */
      upcoming: t.upcoming,
    },
    byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.count])) as Partial<Record<"planned" | "attending" | "attended" | "cancelled" | "skipped", number>>,
    perYear: [...perYear],
    /** January..December */
    perMonth: Array.from({ length: 12 }, (_, i) => perMonth.find((r) => r.month === i + 1)?.count ?? 0),
    /** Monday..Sunday */
    perWeekday: Array.from({ length: 7 }, (_, i) => perWeekday.find((r) => r.dow === i + 1)?.count ?? 0),
    ratings: { average: ratingAgg?.average ?? null, rated: ratingAgg?.rated ?? 0, distribution },
    topRated: topRated.map((r) => ({ ...ref(r)!, rating: r.rating })),
    topArtists: [...topArtists],
    topVenues: [...topVenues],
    topCities: [...topCities],
    topCountries: [...topCountries],
    topPeople: [...topPeople],
    first: ref(first),
    latest: ref(latest),
    longestGap: gap
      ? {
          days: gap.days,
          from: ref({ id: gap.prev_id, artist: gap.prev_artist, venue: gap.prev_venue, city: gap.prev_city, starts_at: gap.prev_starts_at })!,
          to: ref(gap)!,
        }
      : null,
    busiestMonth: busiest ?? null,
    onThisDay: onThisDay.map((r) => ({
      id: r.id,
      artist: r.artist,
      venue: r.venue,
      city: r.city,
      startsAt: new Date(r.starts_at).toISOString(),
      photoCount: r.photo_count,
    })),
  };
}

export type ConcertStats = Awaited<ReturnType<typeof concertStats>>;

export function validTimeZone(tz: string | undefined) {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function validYear(y: string | undefined) {
  const n = Number(y);
  return y && Number.isInteger(n) && n >= 1900 && n <= 2999 ? n : undefined;
}

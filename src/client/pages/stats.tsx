import { useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, qs } from "../lib/api";
import { STATUS_COLORS, STATUS_LABELS, type Status } from "../types";
import { Card, cx, Empty, PageTitle, Select, Spinner } from "../ui";

interface ConcertRef {
  id: string;
  artist: string;
  venue: string;
  city: string;
  startsAt: string;
}

export interface Stats {
  year: number | null;
  years: number[];
  totals: {
    concerts: number;
    artists: number;
    venues: number;
    photos: number;
    cities: number;
    countries: number;
    people: number;
    newArtists: number | null;
    upcoming: number;
  };
  byStatus: Partial<Record<Status, number>>;
  perYear: { year: number; count: number }[];
  perMonth: number[];
  perWeekday: number[];
  ratings: { average: number | null; rated: number; distribution: number[] };
  topRated: (ConcertRef & { rating: number })[];
  topArtists: { name: string; count: number }[];
  topVenues: { name: string; city: string; count: number }[];
  topCities: { name: string; country: string; count: number }[];
  topCountries: { name: string; count: number }[];
  topPeople: { id: string; name: string; count: number }[];
  first: ConcertRef | null;
  latest: ConcertRef | null;
  longestGap: { days: number; from: ConcertRef; to: ConcertRef } | null;
  busiestMonth: { month: string; count: number } | null;
  onThisDay: { id: string; artist: string; venue: string; city: string; startsAt: string; photoCount: number }[];
}

export function useStats(year: number | null) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return useQuery({
    queryKey: ["stats", tz, year],
    queryFn: () => api.get<Stats>(`/stats${qs({ tz, year: year ?? undefined })}`),
    placeholderData: keepPreviousData,
  });
}

const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString(undefined, { month: "short" }));
// 2024-01-01 is a Monday
const WEEKDAYS = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" }));
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const where = (c: { venue: string; city: string }) => [c.venue, c.city].filter(Boolean).join(", ");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Bars({ data, label, active, onPick }: { data: { key: string | number; label: string; count: number }[]; label: string; active?: string | number; onPick?: (key: string | number) => void }) {
  const max = Math.max(1, ...data.map((d) => d.count));
  return (
    <div className="flex h-40 items-end gap-1.5 overflow-x-auto" role="img" aria-label={`${label}: ${data.map((d) => `${d.label} ${d.count}`).join(", ")}`}>
      {data.map((d) => {
        const bar = (
          <>
            <span className="text-xs tabular-nums text-zinc-400">{d.count || ""}</span>
            <div
              className={cx("w-full rounded-t", active === undefined || active === d.key ? "bg-accent" : "bg-accent/35")}
              style={{ height: `${(d.count / max) * 100}%`, minHeight: d.count ? 4 : 1 }}
            />
            <span className={cx("text-xs", active === d.key ? "font-semibold text-zinc-100" : "text-zinc-500")}>{d.label}</span>
          </>
        );
        return onPick ? (
          <button key={d.key} type="button" onClick={() => onPick(d.key)} aria-hidden tabIndex={-1} className="flex h-full min-w-7 flex-1 flex-col items-center justify-end gap-1">
            {bar}
          </button>
        ) : (
          <div key={d.key} className="flex h-full min-w-7 flex-1 flex-col items-center justify-end gap-1">
            {bar}
          </div>
        );
      })}
    </div>
  );
}

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <Card className={className}>
      <h2 className="mb-3 font-semibold">{title}</h2>
      {children}
    </Card>
  );
}

function Top({ title, rows }: { title: string; rows: { key: string; label: string; count: number }[] }) {
  return (
    <Section title={title}>
      {rows.length ? (
        <ol className="space-y-1 text-sm">
          {rows.map((r, i) => (
            <li key={r.key} className="flex gap-2">
              <span className="w-5 text-right text-zinc-500">{i + 1}.</span>
              <span className="flex-1 truncate">{r.label}</span>
              <span className="tabular-nums text-zinc-400">{r.count}×</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-zinc-500">Nothing yet.</p>
      )}
    </Section>
  );
}

function Highlight({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  );
}

function ConcertLink({ c }: { c: ConcertRef }) {
  return (
    <Link to="/concerts/$id" params={{ id: c.id }} className="hover:text-accent">
      <span className="font-semibold">{c.artist}</span>
      <span className="block text-sm text-zinc-400">
        {day(c.startsAt)}
        {where(c) && ` · ${where(c)}`}
      </span>
    </Link>
  );
}

const Stars = ({ n }: { n: number }) => (
  <span aria-label={`${n} out of 5`} className="tracking-tight text-accent">
    {"★".repeat(n)}
    <span className="text-zinc-700">{"★".repeat(5 - n)}</span>
  </span>
);

export function StatsPage() {
  const [year, setYear] = useState<number | null>(null);
  const { data: st, isLoading, isFetching } = useStats(year);
  if (isLoading || !st) return <Spinner />;

  const t = st.totals;
  const statuses = (Object.keys(STATUS_LABELS) as Status[]).filter((s) => st.byStatus[s]);
  const statusTotal = statuses.reduce((n, s) => n + (st.byStatus[s] ?? 0), 0);
  const scope = year ? `in ${year}` : "so far";
  const tiles: [string, number | string, string?][] = [
    ["Concerts", t.concerts],
    ["Artists", t.artists, t.newArtists ? `${t.newArtists} new` : undefined],
    ["Venues", t.venues],
    ["Cities", t.cities, t.countries ? plural(t.countries, "country", "countries") : undefined],
    ["Photos", t.photos],
    ["People", t.people, "went along"],
    ["Upcoming", t.upcoming],
    ["Avg. rating", st.ratings.average ?? "–", st.ratings.rated ? `of ${plural(st.ratings.rated, "rated concert")}` : "nothing rated"],
  ];

  return (
    <div className={cx("space-y-6 transition-opacity", isFetching && "opacity-70")}>
      <PageTitle
        actions={
          <Select className="w-auto" value={year ?? ""} onChange={(e) => setYear(e.target.value ? Number(e.target.value) : null)} aria-label="Year">
            <option value="">All time</option>
            {[...st.years].reverse().map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        }
      >
        Stats
      </PageTitle>

      {t.concerts === 0 && t.upcoming === 0 ? (
        <Empty>{year ? `No concerts in ${year}.` : "Concerts you went to will show up here."}</Empty>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {tiles.map(([l, n, sub]) => (
              <Card key={l}>
                <p className="text-3xl font-bold tabular-nums">{n}</p>
                <p className="text-sm text-zinc-400">
                  {l}
                  {sub && <span className="text-zinc-500"> · {sub}</span>}
                </p>
              </Card>
            ))}
          </div>

          <Section title="Highlights">
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {st.first && (
                <Highlight label={year ? `First of ${year}` : "First concert"}>
                  <ConcertLink c={st.first} />
                </Highlight>
              )}
              {st.latest && st.latest.id !== st.first?.id && (
                <Highlight label={year ? `Last of ${year}` : "Most recent"}>
                  <ConcertLink c={st.latest} />
                </Highlight>
              )}
              {st.busiestMonth && st.busiestMonth.count > 1 && (
                <Highlight label="Busiest month">
                  <span className="font-semibold">
                    {new Date(`${st.busiestMonth.month}-01T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" })}
                  </span>
                  <span className="block text-sm text-zinc-400">{plural(st.busiestMonth.count, "concert")}</span>
                </Highlight>
              )}
              {st.longestGap && (
                <Highlight label="Longest wait">
                  <span className="font-semibold">{plural(st.longestGap.days, "day")}</span>
                  <span className="block text-sm text-zinc-400">
                    between{" "}
                    <Link to="/concerts/$id" params={{ id: st.longestGap.from.id }} className="hover:text-accent">
                      {st.longestGap.from.artist}
                    </Link>{" "}
                    and{" "}
                    <Link to="/concerts/$id" params={{ id: st.longestGap.to.id }} className="hover:text-accent">
                      {st.longestGap.to.artist}
                    </Link>
                  </span>
                </Highlight>
              )}
            </dl>
          </Section>

          {st.perYear.length > 0 && (
            <Section title="Concerts per year">
              <Bars
                label="Concerts per year"
                data={st.perYear.map((y) => ({ key: y.year, label: String(y.year), count: y.count }))}
                active={year ?? undefined}
                onPick={(y) => setYear(y === year ? null : Number(y))}
              />
              <p className="mt-2 text-xs text-zinc-500">Tap a year to zoom in.</p>
            </Section>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            <Section title={`By month ${scope}`}>
              <Bars label="Concerts by month" data={st.perMonth.map((count, i) => ({ key: i, label: MONTHS[i]!, count }))} />
            </Section>
            <Section title={`By weekday ${scope}`}>
              <Bars label="Concerts by weekday" data={st.perWeekday.map((count, i) => ({ key: i, label: WEEKDAYS[i]!, count }))} />
            </Section>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <Section title="Ratings">
              {st.ratings.rated ? (
                <>
                  <ul className="space-y-1.5 text-sm">
                    {[5, 4, 3, 2, 1].map((n) => {
                      const c = st.ratings.distribution[n - 1] ?? 0;
                      return (
                        <li key={n} className="flex items-center gap-3">
                          <Stars n={n} />
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-800">
                            <div className="h-full rounded-full bg-accent" style={{ width: `${(c / st.ratings.rated) * 100}%` }} />
                          </div>
                          <span className="w-6 text-right tabular-nums text-zinc-400">{c}</span>
                        </li>
                      );
                    })}
                  </ul>
                  {st.topRated.length > 0 && (
                    <>
                      <h3 className="mb-2 mt-4 text-sm font-semibold text-zinc-300">Best rated</h3>
                      <ol className="space-y-1 text-sm">
                        {st.topRated.map((c) => (
                          <li key={c.id} className="flex items-center gap-2">
                            <Link to="/concerts/$id" params={{ id: c.id }} className="flex-1 truncate hover:text-accent">
                              {c.artist}
                              <span className="text-zinc-500"> · {day(c.startsAt)}</span>
                            </Link>
                            <Stars n={c.rating} />
                          </li>
                        ))}
                      </ol>
                    </>
                  )}
                </>
              ) : (
                <p className="text-sm text-zinc-500">Rate concerts you went to and they'll show up here.</p>
              )}
            </Section>

            <Section title="Statuses">
              <div className="flex h-3 overflow-hidden rounded-full bg-zinc-800" role="img" aria-label={statuses.map((s) => `${STATUS_LABELS[s]}: ${st.byStatus[s]}`).join(", ")}>
                {statuses.map((s) => (
                  <div key={s} style={{ width: `${((st.byStatus[s] ?? 0) / statusTotal) * 100}%`, backgroundColor: STATUS_COLORS[s] }} />
                ))}
              </div>
              <ul className="mt-3 space-y-1 text-sm">
                {statuses.map((s) => (
                  <li key={s} className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: STATUS_COLORS[s] }} aria-hidden />
                    <span className="flex-1">{STATUS_LABELS[s]}</span>
                    <span className="tabular-nums text-zinc-400">{st.byStatus[s]}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-zinc-500">Every concert {year ? `in ${year}` : "you're on"}, including upcoming and cancelled ones.</p>
            </Section>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <Top title="Most seen artists" rows={st.topArtists.map((a) => ({ key: a.name, label: a.name, count: a.count }))} />
            <Top title="Venues" rows={st.topVenues.map((v) => ({ key: v.name, label: where({ venue: v.name, city: v.city }), count: v.count }))} />
            <Top title="Went with most" rows={st.topPeople.map((p) => ({ key: p.id, label: p.name, count: p.count }))} />
            <Top title="Cities" rows={st.topCities.map((c) => ({ key: c.name, label: [c.name, c.country].filter(Boolean).join(", "), count: c.count }))} />
            <Top title="Countries" rows={st.topCountries.map((c) => ({ key: c.name, label: c.name, count: c.count }))} />
          </div>
        </>
      )}
    </div>
  );
}

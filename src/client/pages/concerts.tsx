import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, qs } from "../lib/api";
import { STATUS_COLORS, STATUS_LABELS, type Concert, type Person } from "../types";
import { NewConcertButton } from "../components/concert-form";
import { COUNTRIES } from "../../shared/countries";
import { useRedirectToPreferredView, ViewToggle } from "../components/view-toggle";
import { Avatar, cx, Empty, Input, PageTitle, Select, Spinner } from "../ui";

const monthKey = (d: Date) => d.toLocaleDateString(undefined, { month: "long", year: "numeric" });

function useStored<T extends string>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    try {
      return (localStorage.getItem(key) as T) || initial;
    } catch {
      return initial;
    }
  });
  return [
    v,
    (next: T) => {
      setV(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        /* storage unavailable */
      }
    },
  ] as const;
}

interface Places {
  countries: { name: string; count: number }[];
  cities: { name: string; country: string; count: number }[];
  incomplete: number;
}

const known = new Set(COUNTRIES);
/** What's missing from a concert's location, for the "incomplete location" filter. Mirrors the server's check. */
export function missingPlace(c: Concert): string[] {
  const missing: string[] = [];
  if (!c.venue) missing.push("venue");
  if (!c.address) missing.push("address");
  if (!c.postalCode) missing.push("postal code");
  if (!c.city) missing.push("city");
  if (!c.country) missing.push("country");
  else if (!known.has(c.country)) missing.push(`unknown country “${c.country}”`);
  return missing;
}

export function ConcertRow({ c, showMissing = false }: { c: Concert; showMissing?: boolean }) {
  const missing = showMissing ? missingPlace(c) : [];
  const d = new Date(c.startsAt);
  return (
    <Link
      to="/concerts/$id"
      params={{ id: c.id }}
      className="flex items-center gap-4 rounded-lg px-3 py-3 hover:bg-zinc-900 focus-visible:bg-zinc-900"
    >
      <div className="w-12 shrink-0 text-center">
        <div className="text-xs uppercase text-accent">{d.toLocaleDateString(undefined, { weekday: "short" })}</div>
        <div className="text-xl font-bold leading-tight">{d.getDate()}</div>
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold">
          {c.artist}
          {c.title && <span className="font-normal text-zinc-400"> · {c.title}</span>}
        </div>
        <div className="truncate text-sm text-zinc-400">
          {[c.venue, c.city].filter(Boolean).join(", ")} ·{" "}
          {d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
          {missing.length > 0 && <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-300">Missing: {missing.join(", ")}</span>}
          {c.status !== "planned" && (
            <span
              className="ml-2 rounded px-1.5 py-0.5 text-xs"
              style={{ color: STATUS_COLORS[c.status], backgroundColor: `${STATUS_COLORS[c.status]}26` }}
            >
              {STATUS_LABELS[c.status]}
            </span>
          )}
        </div>
      </div>
      <div className="hidden -space-x-2 sm:flex">
        {c.members.slice(0, 4).map((m) => (
          <Avatar key={m.id} name={m.name} src={m.image} />
        ))}
        {c.people.slice(0, 3).map((p) => (
          <Avatar key={p.id} name={p.name} />
        ))}
      </div>
      {c.photoCount > 0 && <span className="shrink-0 text-sm text-zinc-400">📷 {c.photoCount}</span>}
    </Link>
  );
}

export function ConcertsPage() {
  useRedirectToPreferredView();
  const [tab, setTab] = useStored<"upcoming" | "past">("concerts.tab", "upcoming");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [year, setYear] = useState("");
  const [person, setPerson] = useState("");
  const [country, setCountry] = useState("");
  const [city, setCity] = useState("");
  const [incomplete, setIncomplete] = useState(false);
  const { data: people } = useQuery({ queryKey: ["people"], queryFn: () => api.get<Person[]>("/people") });
  const { data: places } = useQuery({ queryKey: ["concerts", "places"], queryFn: () => api.get<Places>("/concerts/places") });
  // Fixing locations is about every concert, so that filter covers upcoming and past together.
  const when = incomplete ? undefined : tab;
  const place = incomplete ? "incomplete" : undefined;
  const { data, isLoading } = useQuery({
    queryKey: ["concerts", { when, q, status, year, person, country, city, place }],
    queryFn: () => api.get<Concert[]>(`/concerts${qs({ when, q, status, year, person, country, city, place })}`),
  });
  const cities = (places?.cities ?? []).filter((c) => !country || c.country.toLowerCase() === country.toLowerCase());

  const groups = useMemo(() => {
    const m = new Map<string, Concert[]>();
    for (const c of data ?? []) {
      const k = monthKey(new Date(c.startsAt));
      m.set(k, [...(m.get(k) ?? []), c]);
    }
    return [...m.entries()];
  }, [data]);

  const thisYear = new Date().getFullYear();
  return (
    <div>
      <PageTitle
        actions={
          <>
            <ViewToggle current="list" />
            <NewConcertButton />
          </>
        }
      >
        Concerts
      </PageTitle>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg bg-zinc-900 p-1" role="tablist">
          {(["upcoming", "past"] as const).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={!incomplete && tab === t}
              onClick={() => {
                setTab(t);
                setIncomplete(false);
              }}
              className={cx("rounded-md px-3 py-1 text-sm capitalize", !incomplete && tab === t ? "bg-zinc-700 text-white" : "text-zinc-400")}
            >
              {t}
            </button>
          ))}
        </div>
        <Input className="min-w-48 flex-1 sm:max-w-xs" type="search" placeholder="Search artist, venue, address, city" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        <Select className="w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Any status</option>
          {Object.entries(STATUS_LABELS).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
        <Select className="w-auto" value={year} onChange={(e) => setYear(e.target.value)} aria-label="Year">
          <option value="">Any year</option>
          {Array.from({ length: 40 }, (_, i) => thisYear + 2 - i).map((y) => (
            <option key={y}>{y}</option>
          ))}
        </Select>
        {!!people?.length && (
          <Select className="w-auto" value={person} onChange={(e) => setPerson(e.target.value)} aria-label="Person">
            <option value="">Anyone</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        {!!places?.countries.length && (
          <Select
            className="w-auto"
            value={country}
            onChange={(e) => {
              setCountry(e.target.value);
              setCity("");
            }}
            aria-label="Country"
          >
            <option value="">Any country</option>
            {places.countries.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.count})
              </option>
            ))}
          </Select>
        )}
        {!!cities.length && (
          <Select className="w-auto" value={city} onChange={(e) => setCity(e.target.value)} aria-label="City">
            <option value="">Any city</option>
            {cities.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.count})
              </option>
            ))}
          </Select>
        )}
        {(!!places?.incomplete || incomplete) && (
          <button
            type="button"
            aria-pressed={incomplete}
            onClick={() => setIncomplete(!incomplete)}
            className={cx(
              "rounded-lg border px-3 py-2 text-sm",
              incomplete ? "border-amber-400 bg-amber-500/15 text-amber-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200",
            )}
          >
            Incomplete location ({places?.incomplete ?? 0})
          </button>
        )}
      </div>
      {incomplete && (
        <p className="mb-4 text-sm text-zinc-400">
          Upcoming and past concerts with a missing venue, address, postal code, city or country, or a country that isn't in the list. Open one and use Edit to fix it.
        </p>
      )}
      {isLoading ? (
        <Spinner />
      ) : !groups.length ? (
        <Empty>{incomplete ? "Every location is complete." : tab === "upcoming" ? "No upcoming concerts. Add the next one!" : "Nothing here yet."}</Empty>
      ) : (
        <div className="space-y-6">
          {groups.map(([month, list]) => (
            <section key={month}>
              <h2 className="mb-1 px-3 text-sm font-semibold uppercase tracking-wide text-zinc-500">{month}</h2>
              <div className="divide-y divide-zinc-900">
                {list.map((c) => (
                  <ConcertRow key={c.id} c={c} showMissing={incomplete} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

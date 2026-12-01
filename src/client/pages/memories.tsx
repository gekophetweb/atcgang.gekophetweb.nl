import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api";
import type { Concert } from "../types";
import { ConcertRow } from "./concerts";
import { useStats } from "./stats";
import { Empty, PageTitle, Spinner } from "../ui";

export function MemoriesPage() {
  const { data: st, isLoading } = useStats(null);
  const { data: past } = useQuery({ queryKey: ["concerts", { when: "past" }], queryFn: () => api.get<Concert[]>("/concerts?when=past") });
  const byYear = useMemo(() => {
    const m = new Map<number, Concert[]>();
    for (const c of past ?? []) {
      if (c.status === "cancelled" || c.status === "skipped") continue;
      const y = new Date(c.startsAt).getFullYear();
      m.set(y, [...(m.get(y) ?? []), c]);
    }
    return [...m.entries()].sort((a, b) => b[0] - a[0]);
  }, [past]);

  if (isLoading || !st) return <Spinner />;
  return (
    <div className="space-y-6">
      <PageTitle
        actions={
          <Link to="/stats" className="rounded-lg px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800">
            See your stats →
          </Link>
        }
      >
        Memories
      </PageTitle>

      {st.onThisDay.map((c) => {
        const years = new Date().getFullYear() - new Date(c.startsAt).getFullYear();
        return (
          <Link key={c.id} to="/concerts/$id" params={{ id: c.id }} className="block rounded-xl bg-gradient-to-r from-accent/30 to-transparent p-4 ring-1 ring-accent/40">
            <p className="text-xs uppercase tracking-wide text-accent">On this day · {years} {years === 1 ? "year" : "years"} ago</p>
            <p className="text-xl font-bold">{c.artist}</p>
            <p className="text-sm text-zinc-300">
              {[c.venue, c.city].filter(Boolean).join(", ")}
              {c.photoCount > 0 && ` · ${c.photoCount} photos`}
            </p>
          </Link>
        );
      })}

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Timeline</h2>
        {byYear.length ? (
          byYear.map(([year, list]) => (
            <div key={year}>
              <h3 className="sticky top-14 z-10 bg-zinc-950/90 px-3 py-1 text-2xl font-bold text-zinc-500 backdrop-blur">{year}</h3>
              <div className="divide-y divide-zinc-900">
                {list.map((c) => (
                  <ConcertRow key={c.id} c={c} />
                ))}
              </div>
            </div>
          ))
        ) : (
          <Empty>Concerts you went to will show up here.</Empty>
        )}
      </section>
    </div>
  );
}

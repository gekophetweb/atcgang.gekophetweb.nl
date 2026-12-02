import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api, qs } from "../lib/api";
import type { LabelT, Person, Photo } from "../types";
import { Lightbox, useTagMutation } from "./lightbox";
import { Uploader } from "./uploader";
import { Picker } from "./picker";
import { Button, Card, Chip, cx, Empty, ErrorText, Spinner } from "../ui";

/** Photos per request. Divisible by every grid column count (3–6) so full pages fill whole rows. */
const PAGE_SIZE = 120;

/** Photos matching `params`, fetched a page at a time. `loadMore` fetches the next page. */
export function usePhotos(params: Record<string, string | undefined>) {
  const q = useInfiniteQuery({
    queryKey: ["photos", params],
    queryFn: ({ pageParam }) => api.get<Photo[]>(`/photos${qs({ ...params, limit: String(PAGE_SIZE), offset: String(pageParam) })}`),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.length < PAGE_SIZE ? undefined : pages.length * PAGE_SIZE),
    // Poll while thumbnails are still being made.
    refetchInterval: (q) => (q.state.data?.pages.some((pg) => pg.some((p) => !p.thumbsReady)) ? 3000 : false),
  });
  const photos = useMemo(() => q.data?.pages.flat(), [q.data]);
  return {
    photos,
    isLoading: q.isLoading,
    error: q.error,
    hasMore: q.hasNextPage,
    loadingMore: q.isFetchingNextPage,
    loadMore: () => !q.isFetchingNextPage && q.fetchNextPage(),
  };
}

/** Loads the next page when it scrolls into view; the button is the fallback. */
export function LoadMore({ hasMore, loading, onLoad }: { hasMore: boolean; loading: boolean; onLoad: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMore || loading) return;
    // Re-created after every load, so it fires again when the sentinel is still on screen.
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && load.current(), { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading]);
  if (!hasMore) return null;
  return (
    <div ref={ref} className="flex justify-center py-4">
      {loading ? <Spinner /> : <Button variant="ghost" onClick={onLoad}>Load more photos</Button>}
    </div>
  );
}

type Tag = { id: string; name: string; color?: string };

/** Splits the tags on the selected photos into those on every photo and those on only some (with a count). */
function spread(lists: Tag[][]) {
  const seen = new Map<string, { tag: Tag; n: number }>();
  for (const list of lists) for (const t of list) seen.set(t.id, { tag: t, n: (seen.get(t.id)?.n ?? 0) + 1 });
  const all: Tag[] = [];
  const some: { tag: Tag; n: number }[] = [];
  for (const e of seen.values()) {
    if (e.n === lists.length) all.push(e.tag);
    else some.push(e);
  }
  const byName = (a: Tag, b: Tag) => a.name.localeCompare(b.name);
  return { all: all.sort(byName), some: some.sort((a, b) => byName(a.tag, b.tag)) };
}

function Partial({ items, total, onRemove }: { items: { tag: Tag; n: number }[]; total: number; onRemove: (t: Tag) => void }) {
  if (!items.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1">
      <span className="text-xs text-zinc-500">On some:</span>
      {items.map(({ tag, n }) => (
        <Chip key={tag.id} color={tag.color} onRemove={() => onRemove(tag)}>
          {tag.name} <span className="opacity-60">{n}/{total}</span>
        </Chip>
      ))}
    </div>
  );
}

function BulkBar({ photos, onDone }: { photos: Photo[]; onDone: () => void }) {
  const { data: labels = [] } = useQuery({ queryKey: ["labels"], queryFn: () => api.get<LabelT[]>("/labels") });
  const { data: people = [] } = useQuery({ queryKey: ["people"], queryFn: () => api.get<Person[]>("/people") });
  const tag = useTagMutation();
  const ids = photos.map((p) => p.id);
  const onLabels = spread(photos.map((p) => p.labels));
  // Only your own people can be added or removed; other people's tags stay as they are.
  const onPeople = spread(photos.map((p) => p.people.filter((x) => x.mine)));
  const removeLabel = (l: Tag) => tag.mutate({ photoIds: ids, removeLabels: [l.id] });
  const removePerson = (p: Tag) => tag.mutate({ photoIds: ids, removePeople: [p.id] });
  return (
    <Card className="sticky top-14 z-20 grid gap-3 md:grid-cols-[auto_1fr_1fr_auto] md:items-start">
      <p className="text-sm font-medium">{ids.length} selected</p>
      <div>
        <Picker
          label="Add label to selected"
          placeholder="Add label to all…"
          options={labels}
          selected={onLabels.all}
          onAdd={(l) => tag.mutate({ photoIds: ids, addLabels: [l.id ? { id: l.id } : { name: l.name }] })}
          onRemove={removeLabel}
        />
        <Partial items={onLabels.some} total={ids.length} onRemove={removeLabel} />
      </div>
      <div>
        <Picker
          label="Tag person on selected"
          placeholder="Tag person on all…"
          options={people}
          selected={onPeople.all}
          onAdd={(p) => tag.mutate({ photoIds: ids, addPeople: [p.id ? { id: p.id } : { name: p.name }] })}
          onRemove={removePerson}
        />
        <Partial items={onPeople.some} total={ids.length} onRemove={removePerson} />
      </div>
      <Button onClick={onDone}>Done</Button>
      {tag.isSuccess && <p className="text-xs text-green-400 md:col-span-4">Updated {ids.length} photos.</p>}
      <ErrorText error={tag.error} />
    </Card>
  );
}

export function PhotoGrid({ photos, selectable = true }: { photos: Photo[]; selectable?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const last = useRef<number | null>(null);
  const editable = photos.filter((p) => p.canEdit);

  /** Click toggles one photo; shift-click selects every editable photo between the last click and this one. */
  function toggle(i: number, shift: boolean) {
    const next = new Set(selected);
    if (shift && last.current !== null) {
      const [a, b] = [Math.min(last.current, i), Math.max(last.current, i)];
      for (const p of photos.slice(a, b + 1)) if (p.canEdit) next.add(p.id);
    } else {
      const id = photos[i]!.id;
      if (next.has(id)) next.delete(id);
      else next.add(id);
    }
    last.current = i;
    setSelected(next);
  }

  return (
    <div className="space-y-3">
      {selectable && editable.length > 1 && (
        <div className="flex gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              setSelecting(!selecting);
              setSelected(new Set());
              last.current = null;
            }}
          >
            {selecting ? "Cancel selection" : "Select photos to tag"}
          </Button>
          {selecting && (
            <Button variant="ghost" onClick={() => setSelected(new Set(editable.map((p) => p.id)))}>
              Select all
            </Button>
          )}
          {selecting && selected.size > 0 && (
            <Button variant="ghost" onClick={() => setSelected(new Set())}>
              Select none
            </Button>
          )}
          {selecting && <span className="self-center text-xs text-zinc-500">Shift-click to select a range</span>}
        </div>
      )}
      {selecting && selected.size > 0 && (
        <BulkBar
          photos={photos.filter((p) => selected.has(p.id))}
          onDone={() => {
            setSelecting(false);
            setSelected(new Set());
          }}
        />
      )}
      <ul className="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
        {photos.map((p, i) => (
          <li key={p.id} className="relative aspect-square">
            <button
              className={cx(
                "block h-full w-full overflow-hidden rounded-md bg-zinc-800 focus-visible:outline-2 focus-visible:outline-accent",
                selected.has(p.id) && "ring-4 ring-accent",
              )}
              onClick={(e) => (selecting ? p.canEdit && toggle(i, e.shiftKey) : setOpen(i))}
              aria-label={p.caption ?? `Photo ${i + 1}`}
              aria-pressed={selecting ? selected.has(p.id) : undefined}
            >
              {p.thumbsReady ? (
                <img src={`/photos/${p.id}/thumb`} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
              ) : (
                <span className="grid h-full w-full animate-pulse place-items-center text-xs text-zinc-500">Processing…</span>
              )}
            </button>
            {(p.labels.length > 0 || p.people.length > 0) && !selecting && (
              <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/60 px-1 text-[10px]">
                {p.people.length > 0 && `👤${p.people.length}`} {p.labels.length > 0 && `🏷${p.labels.length}`}
              </span>
            )}
          </li>
        ))}
      </ul>
      {open !== null && <Lightbox photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function ConcertPhotos({ concertId, canUpload }: { concertId: string; canUpload: boolean }) {
  const { photos, isLoading, error, hasMore, loadingMore, loadMore } = usePhotos({ concert: concertId });
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">
        Photos {photos?.length ? <span className="text-zinc-500">({photos.length}{hasMore ? "+" : ""})</span> : null}
      </h2>
      {canUpload && <Uploader concertId={concertId} />}
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorText error={error} />
      ) : photos?.length ? (
        <>
          <PhotoGrid photos={photos} />
          <LoadMore hasMore={hasMore} loading={loadingMore} onLoad={loadMore} />
        </>
      ) : (
        !canUpload && <Empty>No photos yet.</Empty>
      )}
    </section>
  );
}

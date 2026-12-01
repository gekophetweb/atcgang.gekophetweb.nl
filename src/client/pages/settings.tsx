import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { authClient, PROVIDER_LABELS } from "../lib/auth";
import { api, ApiError } from "../lib/api";
import { useMe } from "../layout";
import { Button, Card, ErrorText, Input, Label, PageTitle, Select } from "../ui";

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

function Profile() {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [name, setName] = useState(me?.name ?? "");
  const save = useMutation({
    mutationFn: async (patch: { name?: string; emailNotifications?: boolean }) => {
      const { error } = await authClient.updateUser(patch);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });
  if (!me) return null;
  return (
    <Card className="space-y-4">
      <h2 className="font-semibold">Profile</h2>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ name });
        }}
      >
        <div className="min-w-60 flex-1">
          <Label text="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required />
          </Label>
        </div>
        <Button variant="primary" disabled={save.isPending}>
          Save
        </Button>
      </form>
      <p className="text-sm text-zinc-400">Email: {me.email}</p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={me.emailNotifications}
          onChange={(e) => save.mutate({ emailNotifications: e.target.checked })}
        />
        Email me when someone tags me in photos (in-app notifications are always on)
      </label>
      <ErrorText error={save.error} />
    </Card>
  );
}

function SignInMethods() {
  const qc = useQueryClient();
  const { data: config } = useQuery({ queryKey: ["config"], queryFn: () => api.get<{ providers: string[] }>("/config") });
  const { data: accounts } = useQuery({
    queryKey: ["accounts"],
    queryFn: async () => {
      const { data, error } = await authClient.listAccounts();
      if (error) throw new Error(error.message);
      return data;
    },
  });
  const unlink = useMutation({
    mutationFn: async (a: { providerId: string; accountId: string }) => {
      const { error } = await authClient.unlinkAccount(a);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["accounts"] }),
  });
  const linked = new Set(accounts?.map((a) => a.providerId));
  return (
    <Card className="space-y-3">
      <h2 className="font-semibold">Sign-in methods</h2>
      <p className="text-sm text-zinc-400">
        You can always sign in with a code sent to your email. Link other accounts to sign in with them too – also
        when they use a different email address (like Apple's "Hide My Email").
      </p>
      <ul className="divide-y divide-zinc-800">
        {accounts?.map((a) => (
          <li key={a.id} className="flex items-center justify-between py-2 text-sm">
            <span>{a.providerId === "credential" ? "Email" : (PROVIDER_LABELS[a.providerId] ?? a.providerId)}</span>
            {accounts.length > 1 && (
              <Button variant="ghost" onClick={() => unlink.mutate({ providerId: a.providerId, accountId: a.accountId })}>
                Unlink
              </Button>
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        {config?.providers
          .filter((p) => !linked.has(p))
          .map((p) => (
            <Button key={p} onClick={() => authClient.linkSocial({ provider: p as "google", callbackURL: "/settings" })}>
              Link {PROVIDER_LABELS[p] ?? p}
            </Button>
          ))}
      </div>
      <ErrorText error={unlink.error} />
    </Card>
  );
}

interface GcalStatus {
  available: boolean;
  connection: null | {
    status: "pending" | "active" | "needs_reconnect" | "calendar_unavailable";
    calendarId: string | null;
    calendarName: string | null;
    lastSyncedAt: string | null;
    lastError: string | null;
    movingTo: { id: string; name: string } | null;
  };
}

/** The grant is gone or expired: only connecting again helps. */
const needsReconnect = (e: unknown) => e instanceof ApiError && e.status === 409 && e.message === "Reconnect Google Calendar";

const GCAL_MESSAGES: Record<string, string> = {
  connected: "Connected. Pick a calendar to sync with.",
  denied: "Google access was not granted.",
  error: "Connecting failed. Try again.",
};

function timeAgo(iso: string) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  const units: [string, number][] = [
    ["minute", 60],
    ["hour", 3600],
    ["day", 86400],
  ];
  let [unit, size] = units[0]!;
  for (const u of units) if (s >= u[1]) [unit, size] = u;
  const n = Math.floor(s / size);
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

function GoogleCalendar() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["gcal"], queryFn: () => api.get<GcalStatus>("/gcal") });
  const [flash, setFlash] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  // null until the user picks one; "" is the empty "Choose a calendar…" option.
  const [calendarId, setCalendarId] = useState<string | null>(null);

  // Google sends the user back with ?gcal=...; show the result once and clean the URL.
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get("gcal");
    if (result === null) return;
    setFlash(GCAL_MESSAGES[result] ?? null);
    url.searchParams.delete("gcal");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  const conn = data?.connection ?? null;
  const movingTo = conn?.movingTo ?? null;
  // An unfinished move can only be finished (or the connection dropped), so no picker then.
  const picking = !movingTo && (conn?.status === "pending" || conn?.status === "calendar_unavailable" || changing);
  const { data: calendars, error: calendarsError } = useQuery({
    queryKey: ["gcal-calendars"],
    queryFn: () => api.get<{ id: string; name: string; primary: boolean }[]>("/gcal/calendars"),
    enabled: picking,
    retry: false,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["gcal"] });
  const choose = useMutation({
    mutationFn: (id: string) => api.put("/gcal/calendar", { calendarId: id }),
    onSuccess: () => {
      setChanging(false);
      setCalendarId(null);
      setFlash(null);
      return refresh();
    },
    // A failed move leaves the connection pending with lastError; reload it so the message shows.
    onError: refresh,
  });
  const sync = useMutation({
    mutationFn: () => api.post("/gcal/sync"),
    onSuccess: () => setTimeout(refresh, 3000),
  });
  const disconnect = useMutation({
    mutationFn: () => api.del("/gcal"),
    onSuccess: () => {
      setChanging(false);
      return refresh();
    },
  });

  if (!data?.available) return null;
  const connect = () => {
    window.location.href = "/api/gcal/connect";
  };
  // Never preselect the primary calendar: one click would import someone's whole personal calendar.
  const preselected =
    calendars?.find((c) => c.id === conn?.calendarId)?.id ?? calendars?.find((c) => c.name.trim().toLowerCase() === "concerts")?.id ?? "";
  const selected = calendarId ?? preselected;
  const use = (id: string) => {
    const primary = calendars?.find((c) => c.id === id)?.primary;
    if (primary && !window.confirm("Every event in this calendar will become a concert in ATC Gang. Continue?")) return;
    choose.mutate(id);
  };
  const reconnect = conn?.status === "needs_reconnect" || needsReconnect(calendarsError) || needsReconnect(choose.error);

  return (
    <Card className="space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-semibold">Google Calendar</h2>
        <Link to="/settings/help" hash="google-calendar" className="text-sm text-accent hover:underline">
          How syncing works
        </Link>
      </div>
      {flash && <p className="text-sm text-zinc-300">{flash}</p>}
      {!conn ? (
        <>
          <p className="text-sm text-zinc-400">
            Keep your concerts in sync with a Google Calendar: new concerts show up there, and events you add there show up here.
          </p>
          <Button variant="primary" onClick={connect}>
            Connect Google Calendar
          </Button>
        </>
      ) : (
        <>
          {conn.status === "active" && !changing && (
            <>
              <p className="text-sm text-zinc-400">
                Syncing with <span className="text-zinc-200">{conn.calendarName}</span>
              </p>
              <p className="text-sm text-zinc-500">{conn.lastSyncedAt ? `Last synced ${timeAgo(conn.lastSyncedAt)}` : "Not synced yet"}</p>
            </>
          )}
          {conn.lastError && <p className="text-sm text-red-400" role="alert">{conn.lastError}</p>}
          {movingTo && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-zinc-300">Moving to {movingTo.name} didn't finish.</p>
              <Button variant="primary" disabled={choose.isPending} onClick={() => choose.mutate(movingTo.id)}>
                Finish moving
              </Button>
            </div>
          )}
          {picking && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (selected) use(selected);
              }}
            >
              <div className="min-w-60 flex-1">
                <Label text="Calendar">
                  <Select value={selected} onChange={(e) => setCalendarId(e.target.value)} disabled={!calendars}>
                    <option value="">Choose a calendar…</option>
                    {calendars?.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </Select>
                </Label>
              </div>
              <Button variant="primary" disabled={!selected || choose.isPending}>
                Use this calendar
              </Button>
              {changing && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setChanging(false);
                    setCalendarId(null);
                  }}
                >
                  Cancel
                </Button>
              )}
            </form>
          )}
          <div className="flex flex-wrap gap-2">
            {conn.status === "active" && !changing && (
              <>
                <Button disabled={sync.isPending} onClick={() => sync.mutate()}>
                  Sync now
                </Button>
                <Button onClick={() => setChanging(true)}>Change calendar</Button>
              </>
            )}
            {reconnect && (
              <Button variant="primary" onClick={connect}>
                Reconnect
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={disconnect.isPending}
              onClick={() => {
                if (window.confirm("Stop syncing? Events already in Google and concerts here stay as they are.")) disconnect.mutate();
              }}
            >
              Disconnect
            </Button>
          </div>
        </>
      )}
      <ErrorText error={calendarsError ?? choose.error ?? sync.error ?? disconnect.error} />
    </Card>
  );
}

function Storage() {
  const { data } = useQuery({ queryKey: ["usage"], queryFn: () => api.get<{ bytes: number; quota: number }>("/me/usage") });
  if (!data) return null;
  const pct = Math.min(100, (data.bytes / data.quota) * 100);
  return (
    <Card className="space-y-2">
      <h2 className="font-semibold">Storage</h2>
      <div className="h-2 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
      </div>
      <p className="text-sm text-zinc-400">
        {formatBytes(data.bytes)} of {formatBytes(data.quota)} used by photos you uploaded.
      </p>
    </Card>
  );
}

interface McpConnection {
  id: string;
  clientName: string;
  scopes: string[];
  createdAt: string;
}

function McpConnections() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["mcp-connections"], queryFn: () => api.get<McpConnection[]>("/mcp-connections") });
  const revoke = useMutation({
    mutationFn: (id: string) => api.del(`/mcp-connections/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-connections"] }),
  });
  return (
    <Card className="space-y-3">
      <h2 className="font-semibold">AI connections (MCP)</h2>
      <p className="text-sm text-zinc-400">
        Connect Claude or another MCP client to <code className="text-zinc-200">{window.location.origin}/mcp</code>. You sign in here and
        approve access; no API keys needed.
      </p>
      {data?.length ? (
        <ul className="divide-y divide-zinc-800">
          {data.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-2 py-2 text-sm">
              <span>
                {c.clientName} <span className="text-zinc-500">· since {new Date(c.createdAt).toLocaleDateString()}</span>
              </span>
              <Button variant="ghost" onClick={() => revoke.mutate(c.id)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-zinc-500">No connected clients.</p>
      )}
    </Card>
  );
}

function DangerZone() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState("");
  const del = useMutation({
    mutationFn: () => api.del("/me", { confirm: "DELETE" }),
    onSuccess: () => {
      qc.clear();
      navigate({ to: "/login" });
    },
  });
  return (
    <Card className="space-y-3">
      <h2 className="font-semibold">Your data</h2>
      <p className="text-sm text-zinc-400">Download everything: concerts, people, labels and tags as JSON plus your photos, in one zip.</p>
      <a href="/api/export" className="inline-block rounded-lg bg-zinc-800 px-3 py-2 text-sm hover:bg-zinc-700" download>
        Export all data
      </a>
      <hr className="border-zinc-800" />
      <p className="text-sm text-zinc-400">
        Delete your account: your photos and concerts are removed. Shared concerts you own pass to another member. Backups roll
        off within 14 days.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input className="max-w-48" placeholder='Type "DELETE"' value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        <Button variant="danger" disabled={confirm !== "DELETE" || del.isPending} onClick={() => del.mutate()}>
          Delete my account
        </Button>
      </div>
      <ErrorText error={del.error} />
    </Card>
  );
}

export function SettingsPage() {
  return (
    <div className="space-y-4">
      <PageTitle
        actions={
          <Link to="/settings/help" className="rounded-lg bg-zinc-800 px-3 py-2 text-sm hover:bg-zinc-700">
            How it works
          </Link>
        }
      >
        Settings
      </PageTitle>
      <Profile />
      <SignInMethods />
      <GoogleCalendar />
      <Storage />
      <McpConnections />
      <DangerZone />
    </div>
  );
}

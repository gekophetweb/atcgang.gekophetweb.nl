# Google Calendar Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each user can connect one Google calendar and keep it in two-way sync with their ATC Gang concerts (owned concerts two-way, accepted-invite concerts one-way app → Google).

**Architecture:** A small Google Calendar REST client behind an interface (`GoogleCalendarApi`, faked in tests). The app runs its own OAuth flow for calendar scopes, separate from better-auth sign-in so sign-in never asks for calendar access. It stores tokens encrypted in `gcal_connections`. One idempotent job, `gcal-sync` per user, pulls Google changes (sync token) and then reconciles the app state into Google, using per-user rows in `gcal_links`. Every app mutation just enqueues `gcal-sync` for the affected connected users (debounced by singleton key). A 15-minute cron enqueues it for everyone.

**Tech Stack:** TypeScript, Hono, drizzle-orm (Postgres, `casing: snake_case`, migrations via `pnpm db:generate`), pg-boss jobs, vitest with testcontainers Postgres, React + TanStack Query.

**Spec:** `docs/superpowers/specs/2026-11-30-google-calendar-sync-design.md`

## Global Constraints

- Scopes, exactly: `https://www.googleapis.com/auth/calendar.events` and `https://www.googleapis.com/auth/calendar.calendarlist.readonly`; `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`.
- OAuth redirect URI: `${BASE_URL}/api/gcal/callback`. Client id/secret come from the Google SSO settings (`deps.settings.sso.google`). The feature is available only when `ssoReady("google", settings.sso.google)`.
- Pull interval: cron `*/15 * * * *` (UTC). Push debounce: `startAfter = now + 5 s`, `singletonKey = "gcal:" + userId`.
- Default event length when `endsAt` is null: start + 3 h.
- `summary` = `artist`, or `` `${artist} – ${title}` `` (en dash with spaces) when `title` is set. This is the same format as the existing `/concerts/:id/ics` route.
- `location` = non-empty of `[venue, city, country]` joined with `", "`. `description` ↔ `notes`.
- Every event the app writes carries `extendedProperties.private.atcgangConcertId = concert.id` and `source = { title: "ATC Gang", url: `${BASE_URL}/concerts/${id}` }`.
- Never delete a concert, membership or photo because of a Google change. The only Google-driven status change is → `cancelled` for an **upcoming** owned concert whose event was deleted.
- Only touch the chosen calendar. Never touch events that aren't linked, except to read them.
- Tokens are stored encrypted with `encrypt`/`decrypt` from `src/server/settings.ts` (key = `config.BETTER_AUTH_SECRET`). Never return them from any API.
- Imports bypass `enforceNewAccountLimit` (insert directly, don't call `createConcert`).
- No new runtime dependencies: Google is called with `fetch`.

## Review Focus

1. **Our own writes coming back on the next pull:** an event the app just inserted or patched must not be imported as a new concert or applied back. It's matched by `etag` against the link, or by the `atcgangConcertId` private property. → Task 5, test `pull ignores events the app wrote`.
2. **Disconnect then reconnect the same calendar:** the events carry `atcgangConcertId`, so they must re-link to their concerts and not duplicate them. → Task 5, test `reconnect relinks by private property`.
3. **Time zones / all-day events:** an all-day event `2026-12-05` in `Europe/Amsterdam` must become `2026-12-04T23:00:00Z`. Same-day matching must use the calendar's time zone, not UTC (a 00:30 local concert). → Task 2 tests `zonedMidnight` and `localDate`.
4. **Non-concert entries in the calendar** (`eventType` `birthday`, `outOfOffice`, `focusTime`, `workingLocation`) must be ignored. → Task 5, test `pull skips non-default event types`.
5. **Revoked access mid-sync:** syncing stops, the status becomes `needs_reconnect`, exactly one notification is sent, and the job does not retry forever. → Task 7, test `revoked token marks needs_reconnect once`.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/server/gcal/google.ts` (new) | `GoogleCalendarApi` interface, types, error classes, `FetchGoogleCalendar` implementation |
| `src/server/gcal/mapping.ts` (new) | Pure functions: concert ↔ event body, location parsing, mapped-field hash, time-zone helpers, artist/day matching key |
| `src/server/gcal/connection.ts` (new) | OAuth start/callback, token storage + refresh, calendar list/choose/change, status, disconnect |
| `src/server/gcal/sync.ts` (new) | `syncUser`: pull then reconcile; failure handling |
| `src/server/gcal/service.ts` (new) | `createGcal(deps)`: glues connection + sync, `touchConcert`/`touchUsers`/`connectedMembers`, job registration |
| `src/server/routes/gcal.ts` (new) | `/api/gcal*` routes |
| `src/server/db/schema.ts` | `gcal_connections`, `gcal_links`, `gcal_status` enum |
| `drizzle/0003_*.sql` (generated) | migration |
| `src/server/lib/jobs.ts` | add `"gcal-sync"` and `"gcal-sync-all"` to `JobName` |
| `src/server/services.ts`, `src/server/app.ts`, `src/server/mcp/server.ts` | wire `gcal` into deps; `ServiceOverrides.google` |
| `src/server/routes/concerts.ts`, `src/server/routes/account.ts`, `src/server/domain/account.ts` | hooks; link transfer in `mergeConcert` |
| `src/client/pages/settings.tsx`, `src/client/pages/notifications.tsx` | Google Calendar card; `gcal_reconnect` notification text |
| `README.md` | Google Cloud setup for calendar sync |
| `tests/fakes/google-calendar.ts` (new) | `FakeGoogleCalendar` |
| `tests/gcal-*.test.ts` (new) | tests per task |

---

### Task 1: Google Calendar client and fake

**Files:**
- Create: `src/server/gcal/google.ts`
- Create: `tests/fakes/google-calendar.ts`
- Test: `tests/gcal-google.test.ts`

**Interfaces:**
- Produces (`src/server/gcal/google.ts`):
  ```ts
  export const GCAL_SCOPES = ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.calendarlist.readonly"];
  export interface GTokens { accessToken: string; refreshToken?: string; expiresAt: Date; scope: string }
  export interface GCalendar { id: string; summary: string; accessRole: "owner" | "writer" | "reader" | "freeBusyReader"; timeZone: string; primary?: boolean }
  export interface GEventTime { dateTime?: string; date?: string; timeZone?: string }
  export interface GEvent {
    id: string; etag: string; status: "confirmed" | "tentative" | "cancelled"; updated: string;
    summary?: string; location?: string; description?: string; start?: GEventTime; end?: GEventTime;
    eventType?: string; extendedProperties?: { private?: Record<string, string> };
  }
  export type GEventBody = Pick<GEvent, "summary" | "location" | "description" | "start" | "end" | "extendedProperties"> & { source?: { title: string; url: string } };
  export interface OAuthClient { clientId: string; clientSecret: string; redirectUri: string }
  export interface GoogleCalendarApi {
    authUrl(c: OAuthClient, state: string): string;
    exchangeCode(c: OAuthClient, code: string): Promise<GTokens>;
    refresh(c: OAuthClient, refreshToken: string): Promise<GTokens>;
    revoke(token: string): Promise<void>;
    listCalendars(token: string): Promise<GCalendar[]>;
    listEvents(token: string, calendarId: string, p: { syncToken?: string; pageToken?: string }): Promise<{ items: GEvent[]; nextPageToken?: string; nextSyncToken?: string }>;
    insertEvent(token: string, calendarId: string, body: GEventBody): Promise<GEvent>;
    patchEvent(token: string, calendarId: string, eventId: string, body: GEventBody): Promise<GEvent>;
    deleteEvent(token: string, calendarId: string, eventId: string): Promise<void>;
    moveEvent(token: string, calendarId: string, eventId: string, destinationId: string): Promise<GEvent>;
  }
  export class GoogleAuthError extends Error {}     // 401 after refresh, invalid_grant, insufficient scope (403 with reason insufficientPermissions)
  export class GoogleGoneError extends Error {}     // 410 on listEvents with syncToken
  export class GoogleNotFoundError extends Error {} // 404, or 410 on event endpoints
  export class FetchGoogleCalendar implements GoogleCalendarApi { constructor(fetchFn?: typeof fetch) }
  ```
- Produces (`tests/fakes/google-calendar.ts`): `class FakeGoogleCalendar implements GoogleCalendarApi` with test helpers:
  `addCalendar(c: Partial<GCalendar> & { id: string })`, `userAdds(calendarId, e: Partial<GEvent>): GEvent`, `userEdits(calendarId, eventId, patch: Partial<GEvent>): GEvent`, `userDeletes(calendarId, eventId)`, `events(calendarId): GEvent[]` (non-cancelled), `expireSyncTokens()`, `revokeAll()` (later calls throw `GoogleAuthError`), `removeCalendar(id)` (later calls for it throw `GoogleNotFoundError`), `calls: string[]` (method names, for asserting no writes).

- [ ] **Step 1: Write the failing tests** for `FetchGoogleCalendar` with an injected fake `fetch`:
  - `authUrl includes scopes, offline access and consent prompt`: the URL host is `accounts.google.com`, and `scope` equals `GCAL_SCOPES.join(" ")`, `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`, `state` round-trips.
  - `listEvents sends singleEvents and showDeleted, and syncToken when given`: assert the query has `singleEvents=true`, `showDeleted=true`, `maxResults=250`, `syncToken=abc`, and the path is `/calendar/v3/calendars/${encodeURIComponent(id)}/events`.
  - `maps 410 on listEvents to GoogleGoneError`, `maps 401 to GoogleAuthError`, `maps 404 on patchEvent to GoogleNotFoundError`, `refresh with invalid_grant throws GoogleAuthError`.
  - `deleteEvent swallows 404 and 410`.
  - `listCalendars follows nextPageToken`.
- [ ] **Step 2: Run** `pnpm test tests/gcal-google.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `FetchGoogleCalendar`.** Base URLs: `https://oauth2.googleapis.com/token`, `https://oauth2.googleapis.com/revoke`, `https://accounts.google.com/o/oauth2/v2/auth`, `https://www.googleapis.com/calendar/v3`. `expiresAt = now + expires_in s`. `listEvents` returns one page; callers loop over `nextPageToken`.
- [ ] **Step 4: Implement `FakeGoogleCalendar`.** Every change bumps a global version counter. Each event stores the version it last changed at, and gets a new `etag` and `updated = new Date().toISOString()`. `nextSyncToken = "v" + version`. `listEvents` with a syncToken returns events changed after that version, including `status: "cancelled"` ones. Without a syncToken it returns all events except cancelled ones. A token from before `expireSyncTokens()` throws `GoogleGoneError`. `exchangeCode` returns tokens with `scope = GCAL_SCOPES.join(" ")` and refresh token `"r-" + code`.
- [ ] **Step 5: Run** `pnpm test tests/gcal-google.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `git add src/server/gcal/google.ts tests/fakes/google-calendar.ts tests/gcal-google.test.ts && git commit -m "Google Calendar REST client and test fake"`

### Task 2: Mapping between concerts and events

**Files:**
- Create: `src/server/gcal/mapping.ts`
- Test: `tests/gcal-mapping.test.ts`

**Interfaces:**
- Consumes: `GEvent`, `GEventBody` (Task 1); `typeof concerts.$inferSelect` as `Concert`.
- Produces:
  ```ts
  export type MappedFields = Pick<Concert, "artist" | "title" | "venue" | "city" | "country" | "startsAt" | "endsAt" | "notes">;
  export function toEventBody(c: Concert, baseUrl: string, timeZone: string): GEventBody;
  export function fromEvent(e: GEvent, timeZone: string, current?: MappedFields): MappedFields;
  export function mappedHash(c: MappedFields): string;           // sha256 hex of the mapped fields, stable key order, dates as ISO
  export function parseLocation(loc: string): { venue: string; city: string; country: string };
  export function localDate(d: Date, timeZone: string): string;   // "YYYY-MM-DD"
  export function zonedMidnight(date: string, timeZone: string): Date;
  export function sameConcertKey(artist: string, startsAt: Date, timeZone: string): string; // `${artist.trim().toLowerCase()}|${localDate}`
  export function eventArtist(summary: string): string;          // part before " – ", trimmed; whole summary if none
  ```

- [ ] **Step 1: Write the failing tests:**
  - `toEventBody uses artist – title and joins location`: the concert `{artist:"Muse", title:"Will of the People", venue:"Ziggo Dome", city:"Amsterdam", country:""}` gives `summary "Muse – Will of the People"` and `location "Ziggo Dome, Amsterdam"`, `start {dateTime: startsAt.toISOString(), timeZone}`, `extendedProperties.private.atcgangConcertId === id`, and `source.url === baseUrl + "/concerts/" + id`.
  - `toEventBody defaults end to start + 3 h` when `endsAt` is null.
  - `fromEvent for a new concert takes the whole summary as artist`: `summary "Muse – Live"` with no `current` gives `artist "Muse – Live"`, `title null`.
  - `fromEvent keeps artist and updates title when summary still starts with artist`: `current.artist "Muse"`, `summary "Muse – Encore"` gives `artist "Muse"`, `title "Encore"`. With `summary "Coldplay"` it gives `artist "Coldplay"`, `title null`.
  - `parseLocation`: `"Ziggo Dome, De Passage 100, 1101 AX Amsterdam, Netherlands"` → `{venue:"Ziggo Dome", city:"Amsterdam", country:"Netherlands"}`; `"Paradiso, Amsterdam"` → `{venue:"Paradiso", city:"Amsterdam", country:""}`; `"Paradiso"` → venue only; `""` → all empty.
  - `fromEvent all-day`: `start.date "2026-12-05"` in `Europe/Amsterdam` gives `startsAt 2026-12-04T23:00:00.000Z` and `endsAt null`.
  - `zonedMidnight` handles DST: `"2026-07-01"` in `Europe/Amsterdam` → `2026-06-30T22:00:00.000Z`.
  - `localDate` uses the zone: `2026-12-04T23:30:00Z` in `Europe/Amsterdam` → `"2026-12-05"`.
  - `mappedHash` changes when notes change and stays the same when only `rating` differs (pass the full concert; only mapped fields count).
- [ ] **Step 2: Run** `pnpm test tests/gcal-mapping.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `Intl.DateTimeFormat` (no new dependency). City in `parseLocation`: with ≥3 parts, country = last part and city = second-to-last part with a leading postcode removed (`/^\d{4,5}(\s?[A-Z]{2})?\s+/`). With 2 parts, city = the second part, postcode removed in the same way.
- [ ] **Step 4: Run** `pnpm test tests/gcal-mapping.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Concert ↔ Google event mapping"` (with the two files).

### Task 3: Connection — schema, OAuth flow, calendars, disconnect

**Files:**
- Modify: `src/server/db/schema.ts` (append), generate `drizzle/0003_*.sql` with `pnpm db:generate`
- Create: `src/server/gcal/connection.ts`, `src/server/gcal/service.ts`, `src/server/routes/gcal.ts`
- Modify: `src/server/lib/jobs.ts` (`JobName` += `"gcal-sync" | "gcal-sync-all"`), `src/server/services.ts` (`ServiceOverrides.google?: GoogleCalendarApi`; default `new FetchGoogleCalendar()`; `const gcal = createGcal(...)`, pass it to `createApp`, return it), `src/server/app.ts` (`AppDeps.gcal: Gcal`; `app.route("/api", gcalRoutes(deps))`)
- Test: `tests/gcal-connect.test.ts`

**Interfaces:**
- Schema:
  ```ts
  export const gcalStatus = pgEnum("gcal_status", ["pending", "active", "needs_reconnect", "calendar_unavailable"]);
  export const gcalConnections = pgTable("gcal_connections", {
    userId: text().primaryKey().references(() => users.id, { onDelete: "cascade" }),
    accessToken: text().notNull(), refreshToken: text().notNull(),   // encrypted
    accessTokenExpiresAt: ts().notNull(), scope: text().notNull(),
    calendarId: text(), calendarName: text(), timeZone: text(), syncToken: text(),
    status: gcalStatus().notNull().default("pending"),
    lastSyncedAt: ts(), lastError: text(), reconnectNotifiedAt: ts(),
    createdAt: created(), updatedAt: updated(),
  });
  export const gcalLinks = pgTable("gcal_links", {
    id: uuid().primaryKey().defaultRandom(),
    userId: text().notNull().references(() => users.id, { onDelete: "cascade" }),
    concertId: uuid().references(() => concerts.id, { onDelete: "set null" }), // null = concert gone → orphan, event to delete
    eventId: text().notNull(), etag: text().notNull().default(""),
    appHash: text().notNull().default(""),       // "" forces a push on the next reconcile
    removedByUser: boolean().notNull().default(false),
    createdAt: created(), updatedAt: updated(),
  }, (t) => [uniqueIndex().on(t.userId, t.eventId), uniqueIndex().on(t.userId, t.concertId)]);
  ```
- `src/server/gcal/connection.ts`:
  ```ts
  export interface GcalDeps { db: Db; config: Config; settings: SettingsStore; google: GoogleCalendarApi; jobs: Jobs }
  export type Connection = typeof gcalConnections.$inferSelect;
  export interface GcalStatusView { available: boolean; connection: null | { status: "pending" | "active" | "needs_reconnect" | "calendar_unavailable"; calendarId: string | null; calendarName: string | null; lastSyncedAt: string | null; lastError: string | null } }
  export function oauthClient(d: GcalDeps): OAuthClient | null;      // null when Google SSO not ready
  export async function statusView(d: GcalDeps, userId: string): Promise<GcalStatusView>;
  export async function completeOAuth(d: GcalDeps, userId: string, code: string): Promise<void>; // upsert; keeps calendarId/syncToken on reconnect and sets status active if calendarId is set, else pending; keeps old refreshToken when Google omits one; throws GoogleAuthError when scope lacks calendar.events
  export async function accessToken(d: GcalDeps, userId: string): Promise<string>;               // refreshes when < 60 s left; GoogleAuthError on invalid_grant
  export async function writableCalendars(d: GcalDeps, userId: string): Promise<{ id: string; name: string; primary: boolean }[]>; // accessRole owner|writer
  export async function chooseCalendar(d: GcalDeps, userId: string, calendarId: string): Promise<void>; // see Task 7 for the change-calendar move; here: set id/name/timeZone, syncToken null, status active
  export async function disconnect(d: GcalDeps, userId: string): Promise<void>; // best-effort revoke, delete links + connection; never touches events
  ```
- `src/server/gcal/service.ts`: `export function createGcal(d: GcalDeps): Gcal` and `export type Gcal = { deps: GcalDeps; touchUsers(ids: string[]): Promise<void>; connectedMembers(concertId: string): Promise<string[]>; touchConcert(concertId: string): Promise<void> }`. `touchUsers` enqueues `gcal-sync {userId}` with the debounce from Global Constraints, only for users whose connection is `active`. Task 4 adds the job handlers.
- Routes (`src/server/routes/gcal.ts`, all behind the existing `/api/*` auth):
  - `GET /gcal` → `GcalStatusView`
  - `GET /gcal/connect` → 400 `{error:"Google sign-in is not configured"}` when `oauthClient` is null. Otherwise it sets the signed cookie `gcal_state` (`setSignedCookie`, secret `BETTER_AUTH_SECRET`, httpOnly, sameSite Lax, path `/api/gcal`, maxAge 600) holding a random 32-byte hex state, then 302s to `google.authUrl`.
  - `GET /gcal/callback?code&state&error` → checks the cookie state (mismatch → 302 `/settings?gcal=error`). `error` → 302 `/settings?gcal=denied`. Otherwise `completeOAuth`, then 302 `/settings?gcal=connected` (or `?gcal=error` on `GoogleAuthError`). Clears the cookie.
  - `GET /gcal/calendars` → `writableCalendars`
  - `PUT /gcal/calendar` `{calendarId: string}` → 400 unless it's in `writableCalendars`; `chooseCalendar`; `touchUsers([me])`; returns `GcalStatusView`
  - `POST /gcal/sync` → `touchUsers([me])`, 202
  - `DELETE /gcal` → `disconnect`, 204

- [ ] **Step 1: Write the failing tests** (`testServices({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" }, { google: fake })`, signed in with `signIn`):
  - `status says unavailable without Google SSO` (services without the Google env): `available false`.
  - `connect redirects to Google with state cookie`: `GET /api/gcal/connect` → 302 with `location` starting `https://accounts.google.com/`, and `set-cookie` contains `gcal_state`.
  - `callback with wrong state does not connect`: → 302 `/settings?gcal=error`, status `connection null`.
  - `callback stores encrypted tokens and is pending`: after connect + callback with the cookie and the matching state, the status is `pending`. The raw `gcal_connections.refresh_token` row value is not `"r-<code>"`, and `decrypt(secret, value) === "r-<code>"`.
  - `denied consent redirects with denied`.
  - `calendars lists only writable ones` (the fake has owner, writer and reader calendars → 2 returned).
  - `choosing a calendar activates the connection and enqueues sync`: status `active`, `calendarName` set, and `s.jobs.queue` has one `gcal-sync` for the user.
  - `choosing a read-only calendar is rejected` → 400.
  - `disconnect removes connection and links but not events`: insert a link row, add an event to the fake → after `DELETE /api/gcal`, there are no rows and `fake.events(cal)` is unchanged.
  - `reconnect keeps chosen calendar`: connect, choose, connect again → status `active`, same `calendarId`.
- [ ] **Step 2: Run** `pnpm test tests/gcal-connect.test.ts`. Expected: FAIL.
- [ ] **Step 3: Add the schema and run** `pnpm db:generate`. Expected: a new `drizzle/0003_*.sql` creating both tables and the enum. Check it by reading the SQL.
- [ ] **Step 4: Implement** `connection.ts`, `service.ts` (the touch functions only), `routes/gcal.ts`, and the wiring in `jobs.ts`, `services.ts` and `app.ts`.
- [ ] **Step 5: Run** `pnpm test tests/gcal-connect.test.ts && pnpm typecheck`. Expected: PASS, no type errors.
- [ ] **Step 6: Commit** `git commit -m "Google Calendar connection: OAuth, calendar choice, disconnect"`

### Task 4: Reconcile — app → Google

**Files:**
- Create: `src/server/gcal/sync.ts`
- Modify: `src/server/gcal/service.ts` (register `gcal-sync` → `syncUser`, `gcal-sync-all` → enqueue `touchUsers` for all active connections, `jobs.schedule("gcal-sync-all", "*/15 * * * *")`)
- Test: `tests/gcal-push.test.ts`

**Interfaces:**
- Consumes: `accessToken` (Task 3); `toEventBody`, `mappedHash`, `sameConcertKey` (Task 2).
- Produces: `export async function syncUser(d: GcalDeps, userId: string, now?: Date): Promise<void>` (this task: reconcile only; Task 5 adds a `pull` call before it), and `export async function reconcile(d: GcalDeps, conn: Connection, token: string): Promise<void>`.

Reconcile rules (spec "Which concerts go to Google" and "Duplicate after accepting an invite"):
- In scope for U: concerts U is a member of whose status is not `cancelled`/`skipped`, **minus** invited concerts (U not owner) that have an owned twin: a concert U owns with the same `sameConcertKey` (in the connection's `timeZone`) and a link that isn't `removedByUser`.
- Concert in scope, no link → `insertEvent`, insert link `{eventId, etag, appHash: mappedHash(c)}`.
- In scope, link with `removedByUser` → do nothing.
- In scope, `mappedHash(c) !== link.appHash` → `patchEvent`. On `GoogleNotFoundError`, insert a new event and update the link's `eventId`. Store the new `etag` and `appHash`.
- Link not `removedByUser` whose `concertId` is null or not in scope → `deleteEvent`, delete the link. A `removedByUser` link whose concert is null or out of scope → delete the link only.

- [ ] **Step 1: Write the failing tests** (connected + active user with the fake calendar `cal` in `Europe/Amsterdam`; run with `await s.jobs.drain(Date.now() + 10_000)` or a direct `syncUser`):
  - `pushes owned concerts`: create 2 concerts via the API → after sync, `fake.events(cal)` has 2 with the right summaries and `atcgangConcertId`s.
  - `pushes accepted invite concerts`: B owns a concert and invites A, A accepts → A's calendar has it.
  - `edits are pushed once`: PATCH notes → the event description is updated; a second sync makes no `patchEvent` call (`fake.calls`).
  - `rating-only edit does not patch`: PATCH rating → no `patchEvent` call.
  - `cancelled and skipped are removed and come back`: status `cancelled` → the event is gone; back to `planned` → a new event exists.
  - `leaving an invited concert removes it from my calendar`.
  - `deleted concert's event is deleted`: DELETE the concert (link becomes an orphan) → the event is gone and there are no link rows left.
  - `invited twin is not pushed`: A owns "Muse" on 2026-12-05 (linked). B's "muse" the same local day is accepted by A → A's calendar still has exactly 1 Muse event.
  - `patch on vanished event recreates it`: delete the event inside the fake behind the app's back, edit the concert → a new event exists and the link points to it.
- [ ] **Step 2: Run** `pnpm test tests/gcal-push.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `reconcile` and `syncUser` (load connection; return unless `status === "active"` and `calendarId` is set; get the token; reconcile; on success set `lastSyncedAt = now`, `lastError = null`). Add the job registration in `service.ts`. Error handling comes in Task 7, so let errors throw for now.
- [ ] **Step 4: Run** `pnpm test tests/gcal-push.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Google Calendar sync: push app concerts to the chosen calendar"`

### Task 5: Pull — Google → app, matching and conflicts

**Files:**
- Modify: `src/server/gcal/sync.ts` (add `pull`, call it before `reconcile` in `syncUser`)
- Test: `tests/gcal-pull.test.ts`

**Interfaces:**
- Produces: `export async function pull(d: GcalDeps, conn: Connection, token: string, now: Date): Promise<void>`. It loops pages with the stored `syncToken` (none → full read). On `GoogleGoneError` it clears `syncToken` and does a full read. At the end it saves `nextSyncToken`.

Per event (spec "Google → app"):
- Skip when `eventType` is set and isn't `"default"`.
- **Has link, `status === "cancelled"`:** concert null or U no longer a member → delete the link. U owner and `startsAt > now` → set the concert's status to `cancelled` and delete the link. U owner and past → `removedByUser = true`. U invited → `removedByUser = true`.
- **Has link, not cancelled:** `removedByUser` → ignore. `ev.etag === link.etag` → ignore (our own write). U invited → set `link.appHash = ""` so reconcile rewrites the event with the app version. U owner → `appDirty = mappedHash(concert) !== link.appHash`. If `appDirty && concert.updatedAt > new Date(ev.updated)`, set `appHash = ""` (app wins). Otherwise update the concert with `fromEvent(ev, tz, concert)`, then set the link's `etag = ev.etag` and `appHash = mappedHash(updated)`.
- **No link, cancelled:** ignore.
- **No link, live:** candidate = the concert from `extendedProperties.private.atcgangConcertId` if U is a member and it's unlinked for U. Otherwise unlinked concerts U is a member of with `sameConcertKey(c.artist, c.startsAt, tz) === sameConcertKey(eventArtist(ev.summary ?? ""), fromEvent(ev, tz).startsAt, tz)`, preferring ones where U is not the owner. Candidate found → insert link `{eventId, etag: ev.etag}` with `appHash = mappedHash(c)` when owned (no writes either way), or `""` when invited (the app version takes over the event). No candidate → insert the concert (`ownerId = U`, fields from `fromEvent`, `status = startsAt < now ? "attended" : "planned"`), the owner membership row and the link, in one transaction, without calling `createConcert`.

- [ ] **Step 1: Write the failing tests:**
  - `imports a new event as an owned concert`: `fake.userAdds(cal, {summary:"Muse", location:"Ziggo Dome, Amsterdam", start:{dateTime:"2026-12-05T19:00:00Z"}})` → sync → `GET /api/concerts` has Muse with venue "Ziggo Dome", status `planned`, myRole `owner`.
  - `first sync imports past events as attended`.
  - `import ignores the new-account daily limit`: 30 events in a brand-new account → 30 concerts.
  - `pull ignores events the app wrote`: create a concert in the app, sync twice → still 1 concert, 1 event, and the second sync makes no `insertEvent`/`patchEvent` call.
  - `pull skips non-default event types`: a `birthday` event → no concert.
  - `matches an existing owned concert instead of duplicating`: the app has "Muse" 2026-12-05 21:00 local, Google has "muse" that day at 20:00 → 1 concert, 1 event, link created, the concert's startsAt is unchanged.
  - `prefers an invited concert when matching`: A owns nothing, A accepted B's "Muse" 2026-12-05 before connecting, Google has "Muse" that day → no new concert. The single event is rewritten with B's concert data.
  - `reconnect relinks by private property`: connect, sync, disconnect, reconnect, choose the same calendar, sync → the concert count and event count are unchanged.
  - `Google edit updates the concert`: `userEdits(... {location:"Paradiso, Amsterdam"})` → venue "Paradiso".
  - `newest wins: app edit after Google edit keeps the app`: Google edits the summary at T1, the app edits notes at T2 > T1 before sync → after sync the app's artist and notes stay, and Google's event shows the app data.
  - `newest wins: Google edit after app edit wins`: the reverse order → the concert takes the Google values.
  - `Google edit on invited concert is overwritten`.
  - `deleting an upcoming owned event cancels the concert` and it is not recreated.
  - `deleting a past owned event leaves the concert alone`: status stays `attended`, photos stay, no new event after another sync.
  - `deleting an invited concert's event stops syncing it for me only`: the concert and membership are unchanged, and B's calendar (if connected) still has it.
  - `expired sync token falls back to full read without duplicates`: `fake.expireSyncTokens()` → sync → the counts are unchanged.
  - `recurring events become one concert per instance` (the fake returns two instance events with ids `x_1` and `x_2`).
- [ ] **Step 2: Run** `pnpm test tests/gcal-pull.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `pull`.** Concert updates from pull go through `db.update(concerts)` (no role check: U is the owner).
- [ ] **Step 4: Run** `pnpm test tests/gcal-pull.test.ts tests/gcal-push.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Google Calendar sync: import and update concerts from Google"`

### Task 6: Hooks — every app change triggers a sync

**Files:**
- Modify: `src/server/routes/concerts.ts` (after create/patch/delete, member remove, invite accept), `src/server/routes/account.ts` (merge), `src/server/mcp/server.ts` (`McpDeps.gcal`; create/update/delete tools), `src/server/mcp/route.ts` (pass `gcal`), `src/server/domain/account.ts` (`mergeConcert` link transfer)
- Test: `tests/gcal-hooks.test.ts`

**Interfaces:**
- Consumes: `Gcal.touchConcert`, `Gcal.touchUsers`, `Gcal.connectedMembers` (Task 3).
- Create/patch: `await deps.gcal.touchConcert(id)` after the write. Delete: `const ids = await deps.gcal.connectedMembers(id)` **before** `deleteConcert`, then `touchUsers(ids)`. Member removal: `touchConcert(id)` plus `touchUsers([removedUserId])`. Accept invite: `touchUsers([me.id])`. Merge: `connectedMembers` of the source and the target before the merge, then `touchUsers` of the union.
- Account deletion (`account-deletion` job) needs no hook: deleted concerts leave orphan links that the 15-minute sweep cleans up.
- `mergeConcert` change, inside its transaction before the source is deleted: for each `gcal_links` row of the source whose user has no link for the target, run `update gcal_links set concert_id = target, app_hash = ''`. The remaining source links become orphans through `set null` and are deleted at the next reconcile.

- [ ] **Step 1: Write the failing tests:**
  - `REST create enqueues a debounced sync for connected members only`: a connected owner plus an unconnected invited member → exactly one `gcal-sync` with `key "gcal:<ownerId>"` and `runAt ≥ now + 5000`.
  - `two quick edits enqueue one job`.
  - `MCP create_concert triggers sync` (via the existing MCP test helper in `tests/mcp.test.ts`).
  - `merge keeps my Google event on the target`: A owns X (linked, event E). B's Y the same day was accepted by A. Merge X into Y → after sync, A's calendar has exactly E, now showing Y's data, with no extra events.
  - `deleting a shared concert removes it from every connected member's calendar`.
- [ ] **Step 2: Run** `pnpm test tests/gcal-hooks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the hooks and the `mergeConcert` change.**
- [ ] **Step 4: Run** `pnpm test`. Expected: the whole suite passes, existing tests included.
- [ ] **Step 5: Commit** `git commit -m "Trigger Google Calendar sync on concert changes"`

### Task 7: Change calendar and failure handling

**Files:**
- Modify: `src/server/gcal/connection.ts` (`chooseCalendar` move), `src/server/gcal/sync.ts` (error handling)
- Test: `tests/gcal-failures.test.ts`

**Interfaces:**
- `chooseCalendar` when a different `calendarId` was already set and the old calendar is reachable: for each link that isn't `removedByUser`, `moveEvent(old → new)`, then store the new `etag`. A `GoogleNotFoundError` deletes the link. `removedByUser` links are deleted. Then set the new calendar, `syncToken = null`, status `active`.
- `syncUser` error handling:
  - `GoogleAuthError` → `status = "needs_reconnect"`, `lastError = "Google access was revoked. Reconnect to keep syncing."`. If `reconnectNotifiedAt` is null, insert a notification `{type:"gcal_reconnect", payload:{}}` and set `reconnectNotifiedAt = now`. Return without throwing (no retry).
  - `GoogleNotFoundError` from `listEvents` → `status = "calendar_unavailable"`, `lastError = "The chosen calendar is gone or no longer writable. Pick another calendar."`, notified the same way, return.
  - Anything else → `lastError = String(err.message).slice(0, 500)` and rethrow (pg-boss retries 3× with backoff).
  - `completeOAuth` resets `reconnectNotifiedAt` to null. `chooseCalendar` resets it too.

- [ ] **Step 1: Write the failing tests:**
  - `change calendar moves linked events`: 2 linked events in `cal1` → choose `cal2` → `fake.events(cal2)` has those 2 ids, `cal1` is empty except for events that weren't linked, and after sync there are no duplicates.
  - `change calendar imports what the new calendar already has`, using duplicate matching.
  - `revoked token marks needs_reconnect once`: `fake.revokeAll()` → sync twice → status `needs_reconnect`, exactly one `gcal_reconnect` notification, and no exception from the second sync.
  - `removed calendar marks calendar_unavailable`.
  - `transient error is recorded and rethrown`: the fake throws `new Error("boom")` once → `syncUser` rejects, `lastError "boom"`. The next sync succeeds and clears `lastError`.
  - `reconnecting clears needs_reconnect`.
- [ ] **Step 2: Run** `pnpm test tests/gcal-failures.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test tests/gcal-failures.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Google Calendar: change calendar, reconnect and error states"`

### Task 8: Settings card, notification text, README

**Files:**
- Modify: `src/client/pages/settings.tsx` (new `GoogleCalendar()` card rendered after `SignInMethods`), `src/client/pages/notifications.tsx` (`case "gcal_reconnect": return "Google Calendar sync stopped. Reconnect it in Settings."`, linking to `/settings`), `README.md` (new section under the SSO guides)

**Behaviour of the card** (only when `GET /api/gcal` gives `available: true`):
- No connection: a one-line explanation and a **Connect Google Calendar** button (`window.location.href = "/api/gcal/connect"`).
- `pending`: a calendar `<select>` from `GET /api/gcal/calendars` with **Use this calendar** (`PUT /api/gcal/calendar`).
- `active`: "Syncing with **{calendarName}**", "Last synced {relative time}" (or "Not synced yet"), `lastError` in the error style when set, and the buttons **Sync now**, **Change calendar** (shows the select) and **Disconnect** (confirm: "Stop syncing? Events already in Google and concerts here stay as they are.").
- `needs_reconnect` / `calendar_unavailable`: `lastError` plus **Reconnect** or **Change calendar**.
- On load with `?gcal=connected|denied|error`, show a one-line message ("Connected. Pick a calendar to sync with." / "Google access was not granted." / "Connecting failed. Try again.") and remove the param from the URL.

**README section "Google Calendar sync"**, in the existing Google Cloud project used for sign-in:
1. APIs & Services → Library → enable **Google Calendar API**.
2. OAuth consent screen → Data access → add the scopes `.../auth/calendar.events` and `.../auth/calendar.calendarlist.readonly`.
3. Credentials → the existing OAuth client → Authorized redirect URIs → add `https://<your domain>/api/gcal/callback`.
4. OAuth consent screen → Audience → Publishing status **In production** (Testing mode drops the connection after 7 days). When connecting, Google shows "Google hasn't verified this app". Choose Advanced → Go to ATC Gang.
5. In the app: Settings → Google Calendar → Connect, then pick the calendar.

- [ ] **Step 1: Implement the card and notification text**, following the existing `Card`/`Button`/`ErrorText` components and the TanStack Query patterns in `settings.tsx`.
- [ ] **Step 2: Write the README section.**
- [ ] **Step 3: Run** `pnpm typecheck && pnpm lint && pnpm test`. Expected: all pass.
- [ ] **Step 4: Manual check** with `pnpm dev` and the Google test client configured: connect, pick a calendar, add a concert, see it in Google within seconds, add an event in Google, press **Sync now**, see it in the app.
- [ ] **Step 5: Commit** `git commit -m "Settings: Google Calendar sync card; README setup steps"`

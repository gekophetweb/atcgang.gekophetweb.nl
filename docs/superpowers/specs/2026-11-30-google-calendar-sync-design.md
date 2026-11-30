# Google Calendar sync — design

Date: 2026-11-30 · Status: draft, awaiting approval

Calls made by Claude (not the user), open to correction: Settings layout and Disconnect leaving everything in place; first sync imports past events; end time defaults to start + 3 h; cancelled/skipped concerts are removed from Google; Change calendar moves linked events; scopes and 15-minute pull interval.

## Intent

The user keeps their concerts in a private Google Calendar named "Concerts" and also in ATC Gang. Today they enter each concert twice. They want the two to stay in step on their own:

- events added or changed in their Google "Concerts" calendar show up in ATC Gang;
- concerts they add or change in ATC Gang show up in that Google calendar, including concerts friends invited them to and they accepted.

Success: after connecting once, the user never enters a concert twice, and neither side fills up with duplicates.

## Goals

1. A user connects their Google account once from Settings and picks one of their Google calendars to sync with.
2. **Google → app:** new, changed and deleted events in that calendar are reflected in the app within ~15 minutes.
3. **App → Google:** concerts the user owns, and concerts they are a member of through an accepted invite, are written to that calendar within seconds of a change (retried in the background if Google is unreachable).
4. No duplicates: each concert ↔ event pair is linked once and stays linked.
5. Per user. Every member can connect their own calendar; nothing is shared between users' connections.

## Non-goals

- Other providers (Outlook, Apple/iCloud, CalDAV).
- A shared group calendar managed by an admin.
- Syncing rating, status (beyond cancelled, see below), people, setlist, ticket info or photos to Google.
- Google push notifications (webhooks). Polling is enough at this scale and needs no public callback.
- Getting the OAuth app verified by Google. The user accepts the one-time "unverified app" warning.

## Anti-goals (a failure even if it "works")

- An app concert or its photos is ever deleted because of something that happened in Google.
- Duplicate concerts in the app or duplicate events in Google, including on the first sync of an existing calendar.
- Touching any Google calendar other than the chosen one, or events in it that are neither linked to a concert nor newly created there.
- A sync loop where one side's write triggers the other forever.
- The connection silently dying (e.g. revoked token) with no sign in the UI.

## Constraints and what exists today

- Auth is better-auth (`^1.7`) with Google as an admin-configured social provider (`src/server/auth.ts`; credentials live in DB settings, `src/server/settings.ts`). better-auth's `accounts` table already stores `accessToken`, `refreshToken`, `scope` and expiries per linked provider.
- Concerts have one owner and are visible only to members (`concertMembers`, roles owner/editor/viewer; `src/server/access.ts`). Accepting an invite adds a membership row (`acceptInvite` in `src/server/domain/concerts.ts`). A member can leave, the owner can remove members, and concerts can be merged (`mergeConcert` in `src/server/domain/account.ts`).
- Concert writes come from both the REST routes (`src/server/routes/concerts.ts`) and the MCP server (`src/server/mcp/server.ts`), both going through `src/server/domain/concerts.ts`. Hooks for sync belong in the domain layer so both paths trigger them.
- Background jobs run on pg-boss (`src/server/lib/jobs.ts`, `JobName` union, `schedule()` with cron in UTC; registered in `src/server/services.ts`). Tests use a manual queue.
- `createConcert` enforces a daily limit for new accounts (`enforceNewAccountLimit`). Imports from Google must not count against it.
- The production server sits behind a Cloudflare Tunnel with no inbound ports. Outbound HTTPS to Google works.
- Settings page: `src/client/pages/settings.tsx`.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Google Calendar API with OAuth. The user grants calendar permission through the existing Google sign-in; the app reads changes incrementally and writes events directly. | Two-way and fast, lands in the user's own calendar. Needs a sensitive scope, so a one-time "unverified app" warning, and the Google OAuth app must be **In production** (Testing mode expires refresh tokens after 7 days). |
| B | Read the calendar's secret iCal URL, and publish an ICS feed of the user's concerts that they subscribe to in Google. | No OAuth. But app → Google lands in a separate read-only calendar, and Google refreshes subscriptions only every 12–24 h. |
| C | Read-only iCal import. | Simplest, but doesn't write to Google, which the user asked for. |

The user picked A.

## Decided behaviour

### Connecting

- Settings has a **Google Calendar** section: **Connect Google Calendar** → Google consent (scopes below) → a picker listing the user's writable calendars → the user chooses one ("Concerts").
- Works for users who signed up with email-OTP or another provider too: connecting links a Google account to their existing user.
- The section shows the chosen calendar, last successful sync, and any error, with **Change calendar**, **Sync now** and **Disconnect**.
- **Change calendar** *(builder-check call)*: linked events are moved to the new calendar with Google's move operation (only events the sync links, nothing else in the old calendar is touched), the sync token is reset, and the new calendar is then read like a first sync, with the same duplicate matching.
- **Disconnect** stops syncing and forgets the links. It leaves events in Google and concerts in the app exactly as they are.
- Scopes: `https://www.googleapis.com/auth/calendar.events` (read/write events) and `https://www.googleapis.com/auth/calendar.calendarlist.readonly` (list calendars for the picker). Offline access so a refresh token is issued.

### Which concerts go to Google

For a connected user U, a concert is in scope when U is a member of it **and** either U owns it, or U joined it by accepting an invite. In practice that is every concert U is a member of. Two kinds:

- **Owned** (U is owner): two-way.
- **Invited** (U is editor/viewer): one-way, app → Google. The app's version always wins.

A concert whose status is `cancelled` or `skipped` is not in Google: its event is deleted, and it is recreated if the status goes back to `planned`/`attending`/`attended`.

### Google → app (pull)

Runs every 15 minutes for each connection, plus on **Sync now** and right after connecting. Uses incremental sync (sync token), falling back to a full read when Google invalidates the token.

- **New event, not linked:** first try to match an unlinked concert U is a member of with the same artist (case-insensitive) on the same local date (same rule `acceptInvite` uses for duplicates). Prefer a concert U was invited to over one U owns. If found, link the event to it: an invited concert takes over the event and is one-way from then on. Otherwise create a concert owned by U and link it. Imports skip the new-account daily limit.
- **Changed event, linked to an owned concert:** update the mapped fields if Google's change is newer than the app's last change to the concert (newest wins). Otherwise push the app version.
- **Changed event, linked to an invited concert:** overwrite the event with the app's version.
- **Deleted event, owned concert, upcoming** (starts after now): set the concert's status to `cancelled` (for every member, as the owner's cancellation) and drop the link. The concert, its people and photos stay.
- **Deleted event, owned concert, past:** leave the concert as it is (status unchanged, stats unaffected) and mark the link "removed by user" so the event is not recreated.
- **Deleted event, invited concert:** stop syncing that concert for U (remember it as "removed by user" so it is not recreated). The concert and membership are untouched.
- **Events the app wrote itself** are recognised by their link (and a private extended property holding the concert id), so they are never imported as new concerts.
- First sync imports the whole calendar, past events included.

### App → Google (push)

Triggered by any change that affects a concert's presence or mapped fields for a connected member:

- create, update or delete a concert;
- status change into or out of `cancelled`/`skipped`;
- accepting an invite (add), leaving or being removed (delete event for that user), the concert being deleted (delete event for every connected member);
- merging concert X into Y: for each connected user, if X had a linked event and Y has none, the link moves to Y (the existing event is kept and rewritten with Y's data); otherwise X's event is deleted. Y gets pushed.

**Duplicate after accepting an invite:** if U accepts an invite while U owns a concert with the same artist on the same day (`acceptInvite` returns `duplicateOf`), the invited concert is not pushed for U as long as that owned duplicate exists and is linked. The app offers the merge as it does today; merging moves U's event to the shared concert (rule above). This keeps Google at one event either way.

Push is a background job per (user, concert), debounced, retried with back-off. A brand-new connection pushes all in-scope concerts that aren't linked after the first pull, so concerts that exist only in the app reach Google.

### Field mapping

| ATC Gang | Google event |
|---|---|
| `artist`, `title` | `summary`: `artist`, or `artist – title` when there is a title. Pull: the whole summary becomes `artist` for new concerts; for linked concerts, a summary that still starts with `artist – ` updates `title` only. |
| `venue`, `city`, `country` | `location`: the non-empty parts joined with `, `. Pull: first part → `venue`; best effort for `city`/`country` from the remaining parts. |
| `startsAt`, `endsAt` | `start`, `end` (timed, in the calendar's time zone). No `endsAt` → end = start + 3 h. All-day events on pull → start at 00:00 local of that day, no `endsAt`. |
| `notes` | `description` |

Not synced: rating, people, setlist, ticket info, photos, members, status (except cancelled/skipped presence above).

### When both sides changed

Owned concerts: newest change wins, comparing Google's event `updated` with the app's `concerts.updatedAt`, applied to the mapped fields only. Invited concerts: app always wins.

### Failure handling

- Token revoked or scope removed: the connection is marked **needs reconnect**, syncing stops, and Settings shows it with a **Reconnect** button. The user also gets an in-app notification once.
- Chosen calendar deleted or no longer writable: same as above, with **Change calendar**.
- Transient Google errors / rate limits: retry with back-off; Settings shows the last error until a sync succeeds.

### Setup (README)

Add a section: in the existing Google Cloud project used for sign-in, enable the **Google Calendar API**, add the two scopes to the OAuth consent screen, and make sure publishing status is **In production**.

## Left to the builder

- Data model. Expected shape: a per-user connection (calendar id/name, sync token, last sync, status, last error) and a per-user link table (user, concert, Google event id, last synced etag/updated, kind owned/invited, removed-by-user flag) with uniqueness on (user, concert) and (user, event id). The link must be per user, because one invited concert is in several users' calendars.
- Whether to use better-auth's linked `accounts` row and its token refresh, or keep calendar tokens separately (encrypted like the SSO secrets in `settings.ts`). Note better-auth's account-linking rules when the Google email differs from the user's email; connecting must work in that case.
- Google client: plain `fetch` against the REST API or the official library. Put it behind an interface so tests use a fake.
- Exact debounce, retry and back-off values. New `JobName`s (e.g. `gcal-pull`, `gcal-push`) and the cron for the 15-minute pull.
- How to wire domain hooks (pass `jobs` into the domain functions like `photos.ts` does, or a small sync service).
- Recurring events: expand into instances; each instance is its own concert.
- Settings UI layout, following the existing settings page.
- Tests: pull (new / match-existing / change / delete / invalid sync token), push (owned, invited, cancelled, leave, merge, delete), conflict rule, loop prevention, needs-reconnect.

import {
  GCAL_SCOPES,
  GoogleAuthError,
  GoogleGoneError,
  GoogleNotFoundError,
  type GCalendar,
  type GEvent,
  type GEventBody,
  type GoogleCalendarApi,
  type GTokens,
  type OAuthClient,
} from "../../src/server/gcal/google.js";

interface Stored {
  event: GEvent;
  /** Global version this event last changed at. */
  version: number;
}

/**
 * In-memory Google Calendar. Every change bumps a global version; an event remembers the version it
 * last changed at and gets a fresh etag, so "etag unchanged" means "unchanged since our last write".
 */
export class FakeGoogleCalendar implements GoogleCalendarApi {
  /** Names of the API methods called so far, for asserting that nothing was written. */
  calls: string[] = [];

  private calendars = new Map<string, GCalendar>();
  private store = new Map<string, Map<string, Stored>>();
  private version = 0;
  private minValidToken = 0;
  private revoked = false;
  private seq = 0;
  private failures = new Map<string, Error[]>();

  // ---- test helpers ----

  addCalendar(c: Partial<GCalendar> & { id: string }): GCalendar {
    const cal: GCalendar = { summary: c.id, accessRole: "owner", timeZone: "UTC", ...c };
    this.calendars.set(c.id, cal);
    if (!this.store.has(c.id)) this.store.set(c.id, new Map());
    return cal;
  }

  removeCalendar(id: string): void {
    this.calendars.delete(id);
    this.store.delete(id);
  }

  userAdds(calendarId: string, e: Partial<GEvent>): GEvent {
    const events = this.eventsOf(calendarId);
    const id = e.id ?? this.newId();
    const event: GEvent = { status: "confirmed", ...e, id, etag: "", updated: "" };
    return this.write(events, event, e.updated);
  }

  userEdits(calendarId: string, eventId: string, patch: Partial<GEvent>): GEvent {
    const events = this.eventsOf(calendarId);
    const current = events.get(eventId);
    if (!current) throw new GoogleNotFoundError(`no event ${eventId}`);
    return this.write(events, { ...current.event, ...patch, id: eventId }, patch.updated);
  }

  userDeletes(calendarId: string, eventId: string): void {
    const events = this.eventsOf(calendarId);
    const current = events.get(eventId);
    if (!current) throw new GoogleNotFoundError(`no event ${eventId}`);
    this.write(events, { ...current.event, status: "cancelled" });
  }

  /** Non-cancelled events of a calendar. */
  events(calendarId: string): GEvent[] {
    return [...this.eventsOf(calendarId).values()].map((s) => s.event).filter((e) => e.status !== "cancelled");
  }

  /** Every sync token handed out so far becomes invalid (410 Gone). */
  expireSyncTokens(): void {
    this.version++;
    this.minValidToken = this.version;
  }

  /** All later calls (except authUrl and revoke) throw GoogleAuthError. */
  revokeAll(): void {
    this.revoked = true;
  }

  /** Undoes revokeAll. */
  restoreAccess(): void {
    this.revoked = false;
  }

  /** The next call to `method` throws `err`, once. */
  failNext(method: string, err: Error): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), err]);
  }

  // ---- GoogleCalendarApi ----

  authUrl(c: OAuthClient, state: string): string {
    this.enter("authUrl", false);
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.searchParams.set("client_id", c.clientId);
    u.searchParams.set("redirect_uri", c.redirectUri);
    u.searchParams.set("scope", GCAL_SCOPES.join(" "));
    u.searchParams.set("state", state);
    return u.toString();
  }

  async exchangeCode(_c: OAuthClient, code: string): Promise<GTokens> {
    this.enter("exchangeCode");
    return this.tokens("r-" + code);
  }

  async refresh(_c: OAuthClient, _refreshToken: string): Promise<GTokens> {
    this.enter("refresh");
    return this.tokens(undefined);
  }

  async revoke(_token: string): Promise<void> {
    this.enter("revoke", false);
  }

  async listCalendars(_token: string): Promise<GCalendar[]> {
    this.enter("listCalendars");
    return [...this.calendars.values()];
  }

  async listEvents(
    _token: string,
    calendarId: string,
    p: { syncToken?: string; pageToken?: string },
  ): Promise<{ items: GEvent[]; nextPageToken?: string; nextSyncToken?: string }> {
    this.enter("listEvents");
    const events = this.eventsOf(calendarId);
    let items: GEvent[];
    if (p.syncToken) {
      const since = Number(p.syncToken.slice(1));
      if (!/^v\d+$/.test(p.syncToken) || since < this.minValidToken) throw new GoogleGoneError("sync token expired");
      items = [...events.values()].filter((s) => s.version > since).map((s) => s.event);
    } else {
      // Like Google with showDeleted=true, a full read also returns the tombstones of deleted events.
      items = [...events.values()].map((s) => s.event);
    }
    return { items: items.map(clone), nextSyncToken: "v" + this.version };
  }

  async insertEvent(_token: string, calendarId: string, body: GEventBody): Promise<GEvent> {
    this.enter("insertEvent");
    const events = this.eventsOf(calendarId);
    return this.write(events, { status: "confirmed", ...clone(body), id: this.newId(), etag: "", updated: "" });
  }

  async patchEvent(_token: string, calendarId: string, eventId: string, body: GEventBody): Promise<GEvent> {
    this.enter("patchEvent");
    const events = this.eventsOf(calendarId);
    const current = events.get(eventId);
    if (!current || current.event.status === "cancelled") throw new GoogleNotFoundError(`no event ${eventId}`);
    const merged: GEvent = { ...current.event, ...clone(body) };
    if (body.extendedProperties?.private) {
      merged.extendedProperties = {
        ...current.event.extendedProperties,
        private: { ...current.event.extendedProperties?.private, ...body.extendedProperties.private },
      };
    }
    return this.write(events, merged);
  }

  async deleteEvent(_token: string, calendarId: string, eventId: string): Promise<void> {
    this.enter("deleteEvent");
    const events = this.eventsOf(calendarId);
    const current = events.get(eventId);
    if (!current || current.event.status === "cancelled") return;
    this.write(events, { ...current.event, status: "cancelled" });
  }

  async moveEvent(_token: string, calendarId: string, eventId: string, destinationId: string): Promise<GEvent> {
    this.enter("moveEvent");
    const from = this.eventsOf(calendarId);
    const to = this.eventsOf(destinationId);
    const current = from.get(eventId);
    if (!current || current.event.status === "cancelled") throw new GoogleNotFoundError(`no event ${eventId}`);
    this.write(from, { ...current.event, status: "cancelled" });
    return this.write(to, { ...current.event });
  }

  // ---- internals ----

  private enter(method: string, auth = true): void {
    this.calls.push(method);
    const queued = this.failures.get(method);
    if (queued?.length) throw queued.shift()!;
    if (auth && this.revoked) throw new GoogleAuthError("token revoked");
  }

  private eventsOf(calendarId: string): Map<string, Stored> {
    const events = this.store.get(calendarId);
    if (!events || !this.calendars.has(calendarId)) throw new GoogleNotFoundError(`no calendar ${calendarId}`);
    return events;
  }

  private write(events: Map<string, Stored>, event: GEvent, updated?: string): GEvent {
    const version = ++this.version;
    const stored: GEvent = { ...event, etag: `"${version}"`, updated: updated ?? new Date().toISOString() };
    events.set(stored.id, { event: stored, version });
    return clone(stored);
  }

  private newId(): string {
    return `fake${++this.seq}`;
  }

  private tokens(refreshToken: string | undefined): GTokens {
    return {
      accessToken: `a-${++this.seq}`,
      refreshToken,
      expiresAt: new Date(Date.now() + 3600_000),
      scope: GCAL_SCOPES.join(" "),
    };
  }
}

const clone = <T>(v: T): T => structuredClone(v);

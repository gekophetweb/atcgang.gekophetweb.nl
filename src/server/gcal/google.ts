export const GCAL_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];

export interface GTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date;
  scope: string;
}
export interface GCalendar {
  id: string;
  summary: string;
  accessRole: "owner" | "writer" | "reader" | "freeBusyReader";
  timeZone: string;
  primary?: boolean;
}
export interface GEventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}
export interface GEvent {
  id: string;
  etag: string;
  status: "confirmed" | "tentative" | "cancelled";
  updated: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: GEventTime;
  end?: GEventTime;
  eventType?: string;
  extendedProperties?: { private?: Record<string, string> };
}
export type GEventBody = Pick<
  GEvent,
  "summary" | "location" | "description" | "start" | "end" | "extendedProperties"
> & { source?: { title: string; url: string } };
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface GoogleCalendarApi {
  authUrl(c: OAuthClient, state: string): string;
  exchangeCode(c: OAuthClient, code: string): Promise<GTokens>;
  refresh(c: OAuthClient, refreshToken: string): Promise<GTokens>;
  revoke(token: string): Promise<void>;
  listCalendars(token: string): Promise<GCalendar[]>;
  listEvents(
    token: string,
    calendarId: string,
    p: { syncToken?: string; pageToken?: string },
  ): Promise<{ items: GEvent[]; nextPageToken?: string; nextSyncToken?: string }>;
  insertEvent(token: string, calendarId: string, body: GEventBody): Promise<GEvent>;
  patchEvent(token: string, calendarId: string, eventId: string, body: GEventBody): Promise<GEvent>;
  deleteEvent(token: string, calendarId: string, eventId: string): Promise<void>;
  moveEvent(token: string, calendarId: string, eventId: string, destinationId: string): Promise<GEvent>;
}

/**
 * A failure Google reported; its message is fit to show the user. `status` is the HTTP status, when there is one;
 * `reasons` are Google's error reasons (e.g. "forbidden", "rateLimitExceeded"), since a 403 can mean either.
 */
export class GoogleError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly reasons: string[] = [],
  ) {
    super(message);
  }
}
/** 401 after refresh, invalid_grant, insufficient scope (403 with reason insufficientPermissions). */
export class GoogleAuthError extends GoogleError {}
/** 410 on listEvents (with a sync token or a page of one): the token expired, do a full resync. */
export class GoogleGoneError extends GoogleError {}
/** 404, or 410 on event endpoints. */
export class GoogleNotFoundError extends GoogleError {}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const API = "https://www.googleapis.com/calendar/v3";

interface GoogleErrorBody {
  error?: string | { message?: string; errors?: { reason?: string }[] };
  error_description?: string;
}

type Kind = "plain" | "list";

const calPath = (calendarId: string) => `${API}/calendars/${encodeURIComponent(calendarId)}`;
const eventPath = (calendarId: string, eventId: string) =>
  `${calPath(calendarId)}/events/${encodeURIComponent(eventId)}`;

export class FetchGoogleCalendar implements GoogleCalendarApi {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  authUrl(c: OAuthClient, state: string): string {
    const u = new URL(AUTH_URL);
    u.search = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: c.redirectUri,
      response_type: "code",
      scope: GCAL_SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
    }).toString();
    return u.toString();
  }

  exchangeCode(c: OAuthClient, code: string): Promise<GTokens> {
    return this.tokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: c.clientId,
      client_secret: c.clientSecret,
      redirect_uri: c.redirectUri,
    });
  }

  refresh(c: OAuthClient, refreshToken: string): Promise<GTokens> {
    return this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: c.clientId,
      client_secret: c.clientSecret,
    });
  }

  async revoke(token: string): Promise<void> {
    const res = await this.fetchFn(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
    // An already revoked or unknown token answers 400: nothing left to revoke.
    if (!res.ok && res.status !== 400) throw await this.failure(res, "plain");
  }

  async listCalendars(token: string): Promise<GCalendar[]> {
    const out: GCalendar[] = [];
    let pageToken: string | undefined;
    do {
      const u = new URL(`${API}/users/me/calendarList`);
      if (pageToken) u.searchParams.set("pageToken", pageToken);
      const data = await this.call<{ items?: GCalendar[]; nextPageToken?: string }>(token, "GET", u);
      out.push(...(data.items ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  async listEvents(token: string, calendarId: string, p: { syncToken?: string; pageToken?: string }) {
    const u = new URL(`${calPath(calendarId)}/events`);
    u.searchParams.set("singleEvents", "true");
    u.searchParams.set("showDeleted", "true");
    u.searchParams.set("maxResults", "250");
    if (p.syncToken) u.searchParams.set("syncToken", p.syncToken);
    if (p.pageToken) u.searchParams.set("pageToken", p.pageToken);
    const data = await this.call<{ items?: GEvent[]; nextPageToken?: string; nextSyncToken?: string }>(
      token,
      "GET",
      u,
      undefined,
      "list",
    );
    return { items: data.items ?? [], nextPageToken: data.nextPageToken, nextSyncToken: data.nextSyncToken };
  }

  insertEvent(token: string, calendarId: string, body: GEventBody): Promise<GEvent> {
    return this.call(token, "POST", new URL(`${calPath(calendarId)}/events`), body);
  }

  patchEvent(token: string, calendarId: string, eventId: string, body: GEventBody): Promise<GEvent> {
    return this.call(token, "PATCH", new URL(eventPath(calendarId, eventId)), body);
  }

  async deleteEvent(token: string, calendarId: string, eventId: string): Promise<void> {
    try {
      await this.call(token, "DELETE", new URL(eventPath(calendarId, eventId)));
    } catch (e) {
      if (!(e instanceof GoogleNotFoundError)) throw e;
    }
  }

  moveEvent(token: string, calendarId: string, eventId: string, destinationId: string): Promise<GEvent> {
    const u = new URL(`${eventPath(calendarId, eventId)}/move`);
    u.searchParams.set("destination", destinationId);
    return this.call(token, "POST", u);
  }

  private async tokenRequest(form: Record<string, string>): Promise<GTokens> {
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok) throw await this.failure(res, "plain");
    const d = (await res.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
      scope: string;
    };
    return {
      accessToken: d.access_token,
      refreshToken: d.refresh_token,
      expiresAt: new Date(Date.now() + d.expires_in * 1000),
      scope: d.scope,
    };
  }

  private async call<T>(token: string, method: string, url: URL, body?: unknown, kind: Kind = "plain"): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw await this.failure(res, kind);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async failure(res: Response, kind: Kind): Promise<Error> {
    let data: GoogleErrorBody = {};
    try {
      data = (await res.json()) as GoogleErrorBody;
    } catch {
      // non-JSON error body
    }
    const e = data.error;
    const code = typeof e === "string" ? e : undefined;
    const message =
      (typeof e === "object" ? e?.message : data.error_description) ?? code ?? res.statusText ?? "request failed";
    const reasons = typeof e === "object" ? (e?.errors ?? []).map((x) => x.reason).filter((r): r is string => !!r) : [];
    const text = `Google ${res.status}: ${message}`;
    if (res.status === 401 || code === "invalid_grant") return new GoogleAuthError(text, res.status, reasons);
    if (res.status === 403 && reasons.includes("insufficientPermissions")) return new GoogleAuthError(text, res.status, reasons);
    if (res.status === 410 && kind === "list") return new GoogleGoneError(text, res.status, reasons);
    if (res.status === 404 || res.status === 410) return new GoogleNotFoundError(text, res.status, reasons);
    return new GoogleError(text, res.status, reasons);
  }
}

import { describe, expect, it } from "vitest";
import { FakeGoogleCalendar } from "./fakes/google-calendar.js";
import {
  FetchGoogleCalendar,
  GCAL_SCOPES,
  GoogleAuthError,
  GoogleError,
  GoogleGoneError,
  GoogleNotFoundError,
  type OAuthClient,
} from "../src/server/gcal/google.js";

const client: OAuthClient = { clientId: "cid", clientSecret: "sec", redirectUri: "https://x.test/cb" };

type Call = { url: URL; init?: RequestInit };
const stub = (...responses: Array<Response | (() => Response)>) => {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), init });
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    return typeof next === "function" ? next() : next.clone();
  }) as typeof fetch;
  return { calls, api: new FetchGoogleCalendar(fetchFn) };
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (status: number, reason?: string) =>
  json({ error: { code: status, message: "boom", errors: reason ? [{ reason }] : [] } }, status);

describe("FetchGoogleCalendar", () => {
  it("authUrl includes scopes, offline access and consent prompt", () => {
    const { api } = stub(json({}));
    const url = new URL(api.authUrl(client, "st ate/1"));
    expect(url.host).toBe("accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(GCAL_SCOPES.join(" "));
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("state")).toBe("st ate/1");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe(client.redirectUri);
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("exchangeCode posts the code and computes expiresAt", async () => {
    const { api, calls } = stub(json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: "s1 s2" }));
    const before = Date.now();
    const t = await api.exchangeCode(client, "code1");
    expect(calls[0]!.url.href).toBe("https://oauth2.googleapis.com/token");
    const body = new URLSearchParams(String(calls[0]!.init!.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code1");
    expect(t).toMatchObject({ accessToken: "a", refreshToken: "r", scope: "s1 s2" });
    expect(t.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3600_000);
  });

  it("refresh returns no refresh token when Google omits it", async () => {
    const { api } = stub(json({ access_token: "a2", expires_in: 60, scope: "s" }));
    const t = await api.refresh(client, "r1");
    expect(t.accessToken).toBe("a2");
    expect(t.refreshToken).toBeUndefined();
  });

  it("refresh with invalid_grant throws GoogleAuthError", async () => {
    const { api } = stub(json({ error: "invalid_grant" }, 400));
    await expect(api.refresh(client, "r1")).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it("listEvents sends singleEvents and showDeleted, and syncToken when given", async () => {
    const { api, calls } = stub(json({ items: [{ id: "e1" }], nextSyncToken: "n" }));
    const res = await api.listEvents("tok", "a@b.c/x", { syncToken: "abc" });
    const u = calls[0]!.url;
    expect(u.pathname).toBe(`/calendar/v3/calendars/${encodeURIComponent("a@b.c/x")}/events`);
    expect(u.searchParams.get("singleEvents")).toBe("true");
    expect(u.searchParams.get("showDeleted")).toBe("true");
    expect(u.searchParams.get("maxResults")).toBe("250");
    expect(u.searchParams.get("syncToken")).toBe("abc");
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(res.items).toHaveLength(1);
    expect(res.nextSyncToken).toBe("n");
  });

  it("listEvents omits syncToken when not given", async () => {
    const { api, calls } = stub(json({ items: [] }));
    await api.listEvents("tok", "c", {});
    expect(calls[0]!.url.searchParams.has("syncToken")).toBe(false);
  });

  it("maps 410 on listEvents to GoogleGoneError", async () => {
    const { api } = stub(err(410));
    await expect(api.listEvents("t", "c", { syncToken: "old" })).rejects.toBeInstanceOf(GoogleGoneError);
  });

  it("maps 410 on a listEvents page without a syncToken to GoogleGoneError", async () => {
    const { api } = stub(err(410));
    await expect(api.listEvents("t", "c", { pageToken: "p2" })).rejects.toBeInstanceOf(GoogleGoneError);
  });

  it("maps 401 to GoogleAuthError", async () => {
    const { api } = stub(err(401));
    await expect(api.listCalendars("t")).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it("maps 403 insufficientPermissions to GoogleAuthError", async () => {
    const { api } = stub(err(403, "insufficientPermissions"));
    await expect(api.listCalendars("t")).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it("maps any other failure to a GoogleError with the status", async () => {
    const { api } = stub(err(403, "forbidden"));
    const e = await api.insertEvent("t", "c", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GoogleError);
    expect(e).not.toBeInstanceOf(GoogleAuthError);
    expect(e).toMatchObject({ status: 403, message: "Google 403: boom", reasons: ["forbidden"] });
  });

  it("maps 404 on patchEvent to GoogleNotFoundError", async () => {
    const { api } = stub(err(404));
    await expect(api.patchEvent("t", "c", "e", {})).rejects.toBeInstanceOf(GoogleNotFoundError);
  });

  it("maps 410 on an event endpoint to GoogleNotFoundError", async () => {
    const { api } = stub(err(410));
    await expect(api.moveEvent("t", "c", "e", "d")).rejects.toBeInstanceOf(GoogleNotFoundError);
  });

  it("deleteEvent swallows 404 and 410", async () => {
    const a = stub(err(404));
    await expect(a.api.deleteEvent("t", "c", "e")).resolves.toBeUndefined();
    expect(a.calls[0]!.init!.method).toBe("DELETE");
    const b = stub(err(410));
    await expect(b.api.deleteEvent("t", "c", "e")).resolves.toBeUndefined();
  });

  it("listCalendars follows nextPageToken", async () => {
    const { api, calls } = stub(
      json({ items: [{ id: "1" }], nextPageToken: "p2" }),
      json({ items: [{ id: "2" }] }),
    );
    const res = await api.listCalendars("t");
    expect(res.map((c) => c.id)).toEqual(["1", "2"]);
    expect(calls[1]!.url.searchParams.get("pageToken")).toBe("p2");
  });

  it("insertEvent, patchEvent and moveEvent use the right verbs and urls", async () => {
    const { api, calls } = stub(json({ id: "e" }));
    await api.insertEvent("t", "c", { summary: "S" });
    await api.patchEvent("t", "c", "e/1", { summary: "S2" });
    await api.moveEvent("t", "c", "e", "dest");
    expect(calls.map((c) => c.init!.method)).toEqual(["POST", "PATCH", "POST"]);
    expect(calls[0]!.url.pathname).toBe("/calendar/v3/calendars/c/events");
    expect(calls[1]!.url.pathname).toBe(`/calendar/v3/calendars/c/events/${encodeURIComponent("e/1")}`);
    expect(calls[2]!.url.pathname).toBe("/calendar/v3/calendars/c/events/e/move");
    expect(calls[2]!.url.searchParams.get("destination")).toBe("dest");
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ summary: "S" });
  });

  it("revoke posts the token", async () => {
    const { api, calls } = stub(new Response("{}", { status: 200 }));
    await api.revoke("tok");
    expect(calls[0]!.url.href).toBe("https://oauth2.googleapis.com/revoke");
    expect(new URLSearchParams(String(calls[0]!.init!.body)).get("token")).toBe("tok");
  });
});

describe("FakeGoogleCalendar", () => {
  const setup = () => {
    const f = new FakeGoogleCalendar();
    f.addCalendar({ id: "c" });
    return f;
  };

  it("gives every change a new etag and serves changes after a syncToken, including deletions", async () => {
    const f = setup();
    const a = f.userAdds("c", { summary: "A" });
    const first = await f.listEvents("t", "c", {});
    expect(first.items.map((e) => e.id)).toEqual([a.id]);

    const edited = f.userEdits("c", a.id, { summary: "A2" });
    expect(edited.etag).not.toBe(a.etag);
    const b = f.userAdds("c", { summary: "B" });
    f.userDeletes("c", a.id);

    const delta = await f.listEvents("t", "c", { syncToken: first.nextSyncToken });
    expect(delta.items.map((e) => [e.id, e.status])).toEqual([
      [a.id, "cancelled"],
      [b.id, "confirmed"],
    ]);
    expect(f.events("c").map((e) => e.id)).toEqual([b.id]);
    // A full read returns tombstones too, as Google does with showDeleted=true.
    expect((await f.listEvents("t", "c", {})).items.map((e) => [e.id, e.status])).toEqual([
      [a.id, "cancelled"],
      [b.id, "confirmed"],
    ]);
    const again = await f.listEvents("t", "c", { syncToken: delta.nextSyncToken });
    expect(again.items).toEqual([]);
  });

  it("honours an explicit updated, and patches merge private properties", async () => {
    const f = setup();
    const e = f.userAdds("c", { updated: "2020-01-01T00:00:00.000Z", extendedProperties: { private: { a: "1" } } });
    expect(e.updated).toBe("2020-01-01T00:00:00.000Z");
    const p = await f.patchEvent("t", "c", e.id, { extendedProperties: { private: { b: "2" } } });
    expect(p.extendedProperties?.private).toEqual({ a: "1", b: "2" });
    expect(p.etag).not.toBe(e.etag);
  });

  it("expireSyncTokens makes old tokens Gone but new ones work", async () => {
    const f = setup();
    const { nextSyncToken } = await f.listEvents("t", "c", {});
    f.expireSyncTokens();
    await expect(f.listEvents("t", "c", { syncToken: nextSyncToken })).rejects.toBeInstanceOf(GoogleGoneError);
    const fresh = await f.listEvents("t", "c", {});
    await expect(f.listEvents("t", "c", { syncToken: fresh.nextSyncToken })).resolves.toMatchObject({ items: [] });
  });

  it("revokeAll, removeCalendar and failNext throw the expected errors", async () => {
    const f = setup();
    f.addCalendar({ id: "gone" });
    f.removeCalendar("gone");
    await expect(f.listEvents("t", "gone", {})).rejects.toBeInstanceOf(GoogleNotFoundError);

    f.failNext("insertEvent", new Error("flaky"));
    await expect(f.insertEvent("t", "c", {})).rejects.toThrow("flaky");
    await expect(f.insertEvent("t", "c", {})).resolves.toMatchObject({ status: "confirmed" });

    f.revokeAll();
    await expect(f.listCalendars("t")).rejects.toBeInstanceOf(GoogleAuthError);
    expect(f.calls).toContain("listCalendars");
  });

  it("exchangeCode returns scopes and a code-derived refresh token; moveEvent and deleteEvent work", async () => {
    const f = setup();
    f.addCalendar({ id: "d" });
    const t = await f.exchangeCode(client, "xyz");
    expect(t).toMatchObject({ refreshToken: "r-xyz", scope: GCAL_SCOPES.join(" ") });

    const e = await f.insertEvent("t", "c", { summary: "M" });
    const moved = await f.moveEvent("t", "c", e.id, "d");
    expect(f.events("c")).toEqual([]);
    expect(f.events("d").map((x) => x.summary)).toEqual(["M"]);
    expect(moved.etag).not.toBe(e.etag);
    await f.deleteEvent("t", "d", e.id);
    await f.deleteEvent("t", "d", "missing");
    expect(f.events("d")).toEqual([]);
  });
});

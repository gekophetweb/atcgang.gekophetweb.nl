import { expect } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import type { TestServices } from "./helpers.js";

export const BASE = "http://localhost:3000";
const REDIRECT = "http://127.0.0.1:33418/callback";

export async function getAccessToken(svc: TestServices, cookie: string) {
  const reg = await svc.app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP Client",
      application_type: "native",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(reg.status, await reg.clone().text()).toBeLessThan(300);
  const client = await reg.json();

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const authz = await svc.app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { cookie } });
  expect([302, 303]).toContain(authz.status);
  let location = authz.headers.get("location")!;
  expect(location).toContain("/consent");

  const consentQuery = new URL(location, BASE).search.slice(1);
  const consent = await svc.app.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
  });
  expect(consent.status, await consent.clone().text()).toBe(200);
  location = (await consent.json()).url;
  const code = new URL(location).searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tok = await svc.app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }).toString(),
  });
  expect(tok.status, await tok.clone().text()).toBe(200);
  return (await tok.json()).access_token as string;
}

let rpcId = 0;
export async function rpc(svc: TestServices, token: string, method: string, params: unknown = {}) {
  const res = await svc.app.request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  const data = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return { status: res.status, data };
}

export const callTool = async (svc: TestServices, token: string, name: string, args: unknown) => {
  const { data } = await rpc(svc, token, "tools/call", { name, arguments: args });
  return data.result as { isError?: boolean; content: { text: string }[] };
};


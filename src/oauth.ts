// Small stateless OAuth server. Clients (Claude, ChatGPT) log in here, and we
// pass the login on to Google. Every code and token we issue is an encrypted
// JWT holding the Google token, so there is no database.
import { createHash } from "node:crypto";
import { EncryptJWT, decodeJwt, jwtDecrypt } from "jose";

const READ_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.nutrition.readonly",
  "https://www.googleapis.com/auth/googlehealth.mindfulness.readonly",
  "https://www.googleapis.com/auth/googlehealth.location.readonly",
];
const WRITE_SCOPES = ["https://www.googleapis.com/auth/googlehealth.nutrition.writeonly"];

/** READ_ONLY=true in the environment removes every tool that changes data. */
export const readOnlyMode = () => /^(1|true|yes)$/i.test(process.env.READ_ONLY?.trim() ?? "");
const scopes = () => [...READ_SCOPES, ...(readOnlyMode() ? [] : WRITE_SCOPES)].join(" ");

type Kind = "client" | "state" | "code" | "access" | "refresh";
type Claims = Record<string, unknown>;

export function env(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export function baseUrl(req: Request): string {
  const u = new URL(req.url);
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? u.host;
  const proto = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https";
  return `${proto}://${host}`;
}

const key = () => createHash("sha256").update(env("AUTH_SECRET")).digest();

function seal(kind: Kind, claims: Claims, ttlSeconds?: number): Promise<string> {
  const jwt = new EncryptJWT(claims).setProtectedHeader({ alg: "dir", enc: "A256GCM" }).setAudience(kind).setIssuedAt();
  if (ttlSeconds) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds);
  return jwt.encrypt(key());
}

async function open(kind: Kind, value: string | null): Promise<Claims | null> {
  if (!value) return null;
  try {
    return (await jwtDecrypt(value, key(), { audience: kind })).payload;
  } catch {
    return null;
  }
}

// Only known chat clients, or a program on your own machine, may receive a login.
function redirectAllowed(uri: unknown): uri is string {
  if (typeof uri !== "string" || !URL.canParse(uri)) return false;
  const u = new URL(uri);
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === "http:") return ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.origin === "https://claude.ai" || u.origin === "https://claude.com") return u.pathname === "/api/mcp/auth_callback";
  if (u.origin === "https://chatgpt.com")
    return u.pathname.startsWith("/connector/oauth/") || u.pathname === "/connector_platform_oauth_redirect";
  return (process.env.EXTRA_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).includes(uri);
}

// Local clients may use a different port on each login (RFC 8252).
function sameRedirect(a: string, b: string): boolean {
  if (a === b) return true;
  const [x, y] = [new URL(a), new URL(b)];
  return x.protocol === "http:" && y.protocol === "http:" && x.hostname === y.hostname && x.pathname === y.pathname;
}

function emailAllowed(email: unknown): email is string {
  const list = env("ALLOWED_EMAIL").toLowerCase().split(",").map((s) => s.trim());
  return typeof email === "string" && list.includes(email.toLowerCase());
}

const oauthError = (error: string, description: string, status = 400) =>
  Response.json({ error, error_description: description }, { status, headers: { "cache-control": "no-store" } });

const page = (message: string, status: number) =>
  new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

export function resourceMetadata(req: Request): Response {
  const base = baseUrl(req);
  return Response.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
}

export function authServerMetadata(req: Request): Response {
  const base = baseUrl(req);
  return Response.json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["offline_access"],
    authorization_response_iss_parameter_supported: true,
  });
}

export async function register(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null);
  const uris: unknown = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(redirectAllowed))
    return oauthError("invalid_redirect_uri", "Only Claude, ChatGPT and localhost redirect URIs are allowed.");
  return Response.json(
    {
      client_id: await seal("client", { uris }),
      client_name: typeof body.client_name === "string" ? body.client_name : "MCP client",
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
}

export async function authorize(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const base = baseUrl(req);
  const client = await open("client", q.get("client_id"));
  const redirect = q.get("redirect_uri");
  if (!client || !redirectAllowed(redirect) || !(client.uris as string[]).some((u) => sameRedirect(u, redirect)))
    return page("Unknown client or redirect address. Remove the connector and add it again.", 400);
  if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge"))
    return page("This server needs the authorization code flow with PKCE (S256).", 400);
  const resource = q.get("resource");
  if (resource && ![base, `${base}/`, `${base}/mcp`].includes(resource)) return page("Wrong resource.", 400);

  const state = await seal(
    "state",
    { redirect, clientState: q.get("state"), challenge: q.get("code_challenge"), clientId: hash(q.get("client_id")!) },
    600,
  );
  const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  google.search = new URLSearchParams({
    client_id: env("GOOGLE_CLIENT_ID"),
    redirect_uri: `${base}/callback`,
    response_type: "code",
    scope: scopes(),
    access_type: "offline", // needed for a refresh token
    prompt: "consent",
    state,
  }).toString();
  return Response.redirect(google.toString(), 302);
}

export async function callback(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const base = baseUrl(req);
  const state = await open("state", q.get("state"));
  if (!state) return page("This login has expired. Start again from your chat app.", 400);

  const back = new URL(state.redirect as string);
  if (state.clientState) back.searchParams.set("state", state.clientState as string);
  back.searchParams.set("iss", base);
  if (!q.get("code")) {
    back.searchParams.set("error", "access_denied");
    return Response.redirect(back.toString(), 302);
  }

  const g = await googleToken({ grant_type: "authorization_code", code: q.get("code")!, redirect_uri: `${base}/callback` });
  if (!g.ok || !g.data.id_token || !g.data.refresh_token)
    return page("Google did not complete the login. Check the client ID, secret and redirect URI, then try again.", 502);
  // Came straight from Google over TLS, so the signature needs no second check.
  const id = decodeJwt(g.data.id_token);
  if (id.email_verified !== true || !emailAllowed(id.email)) return page("This Google account is not allowed to use this server.", 403);

  back.searchParams.set(
    "code",
    await seal(
      "code",
      { google: g.data.refresh_token, email: id.email, redirect: state.redirect, challenge: state.challenge, clientId: state.clientId },
      120,
    ),
  );
  return Response.redirect(back.toString(), 302);
}

export async function token(req: Request): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  const clientId = hash(form.get("client_id") ?? "");
  let grant: Claims | null;
  if (form.get("grant_type") === "authorization_code") {
    grant = await open("code", form.get("code"));
    const verifier = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (!grant || grant.challenge !== verifier || grant.redirect !== form.get("redirect_uri") || grant.clientId !== clientId)
      return oauthError("invalid_grant", "The code is invalid or expired.");
  } else if (form.get("grant_type") === "refresh_token") {
    grant = await open("refresh", form.get("refresh_token"));
    if (!grant || grant.clientId !== clientId) return oauthError("invalid_grant", "The refresh token is invalid.");
  } else {
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }
  if (!emailAllowed(grant.email)) return oauthError("invalid_grant", "This account is no longer allowed.");

  const g = await googleToken({ grant_type: "refresh_token", refresh_token: grant.google as string });
  if (!g.ok || !g.data.access_token)
    return g.data.error === "invalid_grant"
      ? oauthError("invalid_grant", "Google access expired or was revoked. Reconnect.")
      : oauthError("temporarily_unavailable", "Google could not refresh the token.", 503);

  const ttl = Math.max(60, (g.data.expires_in ?? 3600) - 60);
  const email = grant.email;
  return Response.json(
    {
      access_token: await seal("access", { google: g.data.access_token, email, base: baseUrl(req) }, ttl),
      token_type: "Bearer",
      expires_in: ttl,
      refresh_token: await seal("refresh", { google: g.data.refresh_token ?? grant.google, email, clientId }),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/** Returns the Google access token for a valid request, or null. */
export async function authenticate(req: Request): Promise<string | null> {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
  const t = await open("access", bearer);
  return t && t.base === baseUrl(req) && emailAllowed(t.email) ? (t.google as string) : null;
}

const hash = (s: string) => createHash("sha256").update(s).digest("base64url");

type GoogleToken = { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; error?: string };

async function googleToken(params: Record<string, string>): Promise<{ ok: boolean; data: GoogleToken }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), ...params }),
    signal: AbortSignal.timeout(8000),
  });
  const data = (await res.json().catch(() => ({}))) as GoogleToken;
  if (!res.ok) console.error("Google token error", res.status, data.error);
  return { ok: res.ok, data };
}

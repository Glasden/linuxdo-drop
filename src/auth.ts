import { getAuthConfig, isAdminUserId, isHttpAllowed, type WorkerConfigInput } from "./config";
import { HttpError, empty, isLocalHost, isObject, positiveInteger } from "./http";
import type { Env, UserRow } from "./types";

const AUTHORIZE_URL = "https://connect.linux.do/oauth2/authorize";
const TOKEN_URL = "https://connect.linux.do/oauth2/token";
const USERINFO_URL = "https://connect.linux.do/api/user";
const OAUTH_SCOPE: string = "";
const OAUTH_COOKIE = "cdk_oauth";
const SESSION_COOKIE = "cdk_session";
const OAUTH_AGE = 600;
const COOKIE_BYTE_LIMIT = 4096;
const SESSION_AGE = 7 * 24 * 60 * 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

function base64url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64url(value: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (ch) =>
    ch.charCodeAt(0)
  );
  if (base64url(bytes) !== value) throw new Error("Invalid base64url encoding");
  return bytes;
}

function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );
}

async function signedValue(secret: string | undefined, payload: object): Promise<string> {
  if (!secret) throw new HttpError(500, "server_error", "登录服务暂时不可用。");
  const encoded = base64url(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), encoder.encode(encoded));
  return encoded + "." + base64url(new Uint8Array(signature));
}

async function verifiedValue(
  request: Request,
  name: string,
  secret: string | undefined,
): Promise<Record<string, unknown> | null> {
  const prefix = name + "=";
  const entry = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  if (!entry || !secret) return null;
  const parts = entry.slice(prefix.length).split(".");
  if (parts.length !== 2 || !parts[0] || parts[1].length !== 43) return null;
  try {
    const [encoded, signature] = parts;
    if (!await crypto.subtle.verify(
      "HMAC", await signingKey(secret), decodeBase64url(signature), encoder.encode(encoded),
    )) return null;
    const payload: unknown = JSON.parse(decoder.decode(decodeBase64url(encoded)));
    if (!isObject(payload) || typeof payload.exp !== "number" ||
        !Number.isSafeInteger(payload.exp) || payload.exp <= Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function cookie(
  env: WorkerConfigInput,
  url: URL,
  name: string,
  value: string,
  path: string,
  maxAge: number,
): string {
  const omitSecure = isLocalHost(url.hostname) || (isHttpAllowed(env) && url.protocol === "http:");
  const secure = omitSecure ? "" : "; Secure";
  return name + "=" + value + "; HttpOnly; SameSite=Lax; Path=" + path + "; Max-Age=" + maxAge + secure;
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

function safeRedirect(path: string | null): string {
  if (!path?.startsWith("/") || path.startsWith("//") || /[\\\p{Cc}\p{Cs}]/u.test(path)) {
    return "/";
  }
  return path.replace(/[^\x21-\x7e]/gu, (character) => encodeURIComponent(character));
}

function constantTimeState(expected: string, supplied: string): boolean {
  // State always has a public, fixed length. Compare all expected characters.
  let different = expected.length ^ supplied.length;
  for (let i = 0; i < expected.length; i++) {
    different |= expected.charCodeAt(i) ^ (supplied.charCodeAt(i) | 0);
  }
  return different === 0;
}

async function sessionCookie(env: Env, url: URL, uid: number): Promise<string> {
  const { sessionSecret } = getAuthConfig(env);
  const value = await signedValue(sessionSecret, { uid, exp: Date.now() + SESSION_AGE * 1000 });
  return cookie(env, url, SESSION_COOKIE, value, "/", SESSION_AGE);
}

export async function currentUser(request: Request, env: Env): Promise<UserRow | null> {
  const { sessionSecret } = getAuthConfig(env);
  const payload = await verifiedValue(request, SESSION_COOKIE, sessionSecret);
  const uid = positiveInteger(payload?.uid);
  if (uid === null) return null;
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(uid).first<UserRow>();
}

export function isAdmin(user: UserRow, configured: WorkerConfigInput | string | undefined): boolean {
  return isAdminUserId(user.id, configured);
}

export function requireUser(user: UserRow | null): UserRow {
  if (!user) throw new HttpError(401, "login_required", "请先登录。");
  return user;
}

export function userResponse(user: UserRow, env: Env) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    avatar_url: user.avatar_url,
    trust_level: user.trust_level,
    active: user.active === 1,
    silenced: user.silenced === 1,
    is_admin: isAdmin(user, env),
  };
}

async function storeUser(db: D1Database, user: UserRow): Promise<void> {
  await db.prepare(`
    INSERT INTO users (id, username, name, avatar_url, trust_level, active, silenced)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT (id) DO UPDATE SET username = excluded.username, name = excluded.name,
      avatar_url = excluded.avatar_url, trust_level = excluded.trust_level,
      active = excluded.active, silenced = excluded.silenced
  `).bind(
    user.id, user.username, user.name, user.avatar_url, user.trust_level, user.active, user.silenced,
  ).run();
}

export async function login(url: URL, env: Env): Promise<Response> {
  const { clientId, sessionSecret } = getAuthConfig(env);
  if (!clientId) {
    throw new HttpError(500, "server_error", "登录服务暂时不可用。");
  }
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  const exp = Date.now() + OAUTH_AGE * 1000;
  const oauthCookie = async (target: string) => {
    const value = await signedValue(sessionSecret, { state, verifier, redirect: target, exp });
    return cookie(env, url, OAUTH_COOKIE, value, "/auth", OAUTH_AGE);
  };
  const header = await oauthCookie(safeRedirect(url.searchParams.get("redirect")));

  const authorize = new URL(AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: url.origin + "/auth/callback",
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  }).toString();
  if (OAUTH_SCOPE) authorize.searchParams.set("scope", OAUTH_SCOPE);
  // The signed cookie and attributes are ASCII, so length is its byte size.
  return redirect(authorize.href, [header.length <= COOKIE_BYTE_LIMIT ? header : await oauthCookie("/")]);
}

async function exchangeToken(
  env: Env,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<string> {
  const { clientId, clientSecret } = getAuthConfig(env);
  if (!clientId || !clientSecret) throw new Error("OAuth bindings missing");
  const credentials = base64(encoder.encode(clientId + ":" + clientSecret));
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: "Basic " + credentials,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error("OAuth token request failed");
  const data: unknown = await response.json();
  if (!isObject(data) || typeof data.access_token !== "string" || !data.access_token.trim()) {
    throw new Error("Invalid OAuth token response");
  }
  return data.access_token;
}

function avatarUrl(profile: Record<string, unknown>): string | null {
  for (const candidate of [profile.avatar_url, profile.avatar_template]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const url = new URL(candidate.replaceAll("{size}", "96"), "https://linux.do/");
      if (url.protocol === "https:" || url.protocol === "http:") return url.href;
    } catch {
      continue;
    }
  }
  return null;
}

async function getProfile(token: string): Promise<UserRow> {
  const response = await fetch(USERINFO_URL, {
    redirect: "manual",
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
  });
  if (!response.ok) throw new Error("OAuth userinfo request failed");
  const profile: unknown = await response.json();
  if (!isObject(profile)) throw new Error("Invalid OAuth userinfo response");
  const id = positiveInteger(profile.id ?? profile.sub);
  const username = profile.username;
  const trust = profile.trust_level ?? 0;
  if (id === null || typeof username !== "string" || !username.trim() ||
      typeof trust !== "number" || !Number.isInteger(trust) || trust < 0 || trust > 4 ||
      (profile.active !== undefined && typeof profile.active !== "boolean") ||
      (profile.silenced !== undefined && typeof profile.silenced !== "boolean")) {
    throw new Error("Invalid OAuth userinfo fields");
  }
  return {
    id,
    username,
    name: typeof profile.name === "string" && profile.name.trim() ? profile.name : username,
    avatar_url: avatarUrl(profile),
    trust_level: trust,
    active: profile.active === false ? 0 : 1,
    silenced: profile.silenced === true ? 1 : 0,
  };
}

export async function callback(request: Request, url: URL, env: Env): Promise<Response> {
  const cleared = cookie(env, url, OAUTH_COOKIE, "", "/auth", 0);
  const failed = (code: "denied" | "state_mismatch" | "token_failed" | "userinfo_failed") =>
    redirect("/?login_error=" + code, [cleared]);

  if (url.searchParams.has("error")) return failed("denied");
  const oauth = await verifiedValue(request, OAUTH_COOKIE, getAuthConfig(env).sessionSecret);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!oauth || !state || typeof oauth.state !== "string" ||
      !constantTimeState(oauth.state, state) || typeof oauth.verifier !== "string") {
    return failed("state_mismatch");
  }
  if (!code) return failed("token_failed");

  let token: string;
  try {
    token = await exchangeToken(env, code, url.origin + "/auth/callback", oauth.verifier);
  } catch {
    return failed("token_failed");
  }

  try {
    const user = await getProfile(token);
    const session = await sessionCookie(env, url, user.id);
    await storeUser(env.DB, user);
    const target = safeRedirect(typeof oauth.redirect === "string" ? oauth.redirect : null);
    return redirect(target, [session, cleared]);
  } catch {
    return failed("userinfo_failed");
  }
}

export async function devLogin(url: URL, env: Env): Promise<Response> {
  const id = positiveInteger(url.searchParams.get("uid") ?? "1");
  const username = url.searchParams.get("username") ?? "alice";
  const trust = url.searchParams.get("trust_level") ?? "2";
  if (id === null || !username.trim() || !/^[0-4]$/.test(trust)) {
    throw new HttpError(400, "invalid_input", "请检查 uid、username 和 trust_level 参数。");
  }
  const session = await sessionCookie(env, url, id);
  await storeUser(env.DB, {
    id, username, name: username, avatar_url: null, trust_level: Number(trust), active: 1, silenced: 0,
  });
  return redirect(safeRedirect(url.searchParams.get("redirect")), [session]);
}

export function logout(url: URL, env: WorkerConfigInput = {}): Response {
  const response = empty();
  response.headers.append("Set-Cookie", cookie(env, url, SESSION_COOKIE, "", "/", 0));
  response.headers.append("Set-Cookie", cookie(env, url, OAUTH_COOKIE, "", "/auth", 0));
  return response;
}

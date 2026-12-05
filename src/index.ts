import * as admin from "./admin";
import { callback, currentUser, devLogin, isAdmin, login, logout, requireUser, userResponse } from "./auth";
import {
  campaignDetail, claimPrize, listCampaigns, myClaims, releaseClaimHold, renderCampaignCard,
  renderCampaignCardPreview, retryClaimPayout,
} from "./campaigns";
import { getLdcConfig, getSiteConfig, isDevLoginEnabled, isHttpAllowed, serializeSiteConfig } from "./config";
import {
  HttpError, checkOrigin, errorResponse, isLocalHost, json, methodNotAllowed, notFound,
  positiveInteger, requestBody,
} from "./http";
import { settleExpiredLdcCampaigns } from "./ldc";
import type { Env } from "./types";

type Action = (body: unknown) => Response | Promise<Response>;
type Actions = Record<string, Action>;
const MUTATIONS = new Set(["POST", "PATCH", "DELETE"]);
const CARD_HEADERS = {
  "Content-Type": "image/svg+xml; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; sandbox",
  "X-Content-Type-Options": "nosniff",
};
const CARD_CACHE_TTL_MS = 20_000;
const CARD_CACHE_MAX_ENTRIES = 200;
const memoryCardCache = new Map<string, { svg: string; expiresAt: number }>();

function defaultCache(): Cache | null {
  if (typeof caches !== "undefined" && caches && typeof caches.default === "object" && caches.default !== null) {
    return caches.default;
  }
  return null;
}

function getMemoryCard(key: string, now: number): string | null {
  const entry = memoryCardCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    memoryCardCache.delete(key);
    return null;
  }
  return entry.svg;
}

function setMemoryCard(key: string, svg: string, now: number): void {
  if (memoryCardCache.has(key)) memoryCardCache.delete(key);
  if (memoryCardCache.size >= CARD_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of memoryCardCache) {
      if (entry.expiresAt <= now) memoryCardCache.delete(entryKey);
    }
    while (memoryCardCache.size >= CARD_CACHE_MAX_ENTRIES) {
      const oldest = memoryCardCache.keys().next().value;
      if (oldest === undefined) break;
      memoryCardCache.delete(oldest);
    }
  }
  memoryCardCache.set(key, { svg, expiresAt: now + CARD_CACHE_TTL_MS });
}

async function dispatch(method: string, actions: Actions, before?: () => Promise<unknown>) {
  if (!Object.hasOwn(actions, method)) return methodNotAllowed(Object.keys(actions));
  return actions[method](await before?.());
}

function segment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw notFound();
  }
}

function resourceId(value: string): number {
  const id = positiveInteger(segment(value));
  if (id === null) throw notFound();
  return id;
}

function adminRoute(request: Request, env: Env, path: string) {
  const authorizeAndReadBody = async () => {
    const user = requireUser(await currentUser(request, env));
    if (!isAdmin(user, env)) {
      throw new HttpError(403, "forbidden", "你没有管理员权限。");
    }
    return MUTATIONS.has(request.method) ? requestBody(request) : undefined;
  };
  const db = env.DB;
  const dispatchAdmin = (actions: Actions) => dispatch(request.method, actions, authorizeAndReadBody);

  const claimMatch = /^\/api\/admin\/claims\/([^/]+)\/(retry-payout|resolve)$/.exec(path);
  if (claimMatch) {
    const claimId = () => resourceId(claimMatch[1]);
    if (claimMatch[2] === "retry-payout") {
      return dispatchAdmin({ POST: (body) => admin.retryAdminClaimPayout(env, claimId(), body) });
    }
    return dispatchAdmin({ POST: (body) => admin.resolveAdminClaim(db, claimId(), body) });
  }

  if (path === "/api/admin/campaigns") {
    return dispatchAdmin({
      GET: () => admin.listAdminCampaigns(env),
      POST: (body) => admin.createCampaign(env, body),
    });
  }

  const match = /^\/api\/admin\/campaigns\/([^/]+)(?:\/(prizes|cdks|claims|close|card\.svg)(?:\/([^/]+))?)?$/.exec(path);
  if (!match) throw notFound();
  const [, campaign, collection, item] = match;
  const id = () => resourceId(campaign);
  if (!collection) {
    return dispatchAdmin({
      GET: () => admin.getAdminCampaign(env, id()),
      PATCH: (body) => admin.updateCampaign(env, id(), body),
      DELETE: () => admin.deleteCampaign(db, id()),
    });
  }
  if (collection === "close") {
    if (item) throw notFound();
    return dispatchAdmin({ POST: () => admin.closeCampaign(env, id()) });
  }
  if (collection === "card.svg") {
    if (item) throw notFound();
    return dispatchAdmin({
      GET: async () => new Response(
        await renderCampaignCardPreview(
          db, id(), getSiteConfig(env).cardBrand, getLdcConfig(env).holdGraceMinutes,
        ),
        { headers: { ...CARD_HEADERS, "Cache-Control": "no-store" } },
      ),
    });
  }
  if (collection === "prizes") {
    return dispatchAdmin(item ? { DELETE: () => admin.deletePrize(db, id(), resourceId(item)) } : {
      GET: () => admin.listPrizes(db, id()),
      POST: (body) => admin.addPrizes(db, id(), body),
    });
  }
  if (collection === "cdks") {
    return dispatchAdmin(item ? { DELETE: () => admin.deleteCdk(db, id(), resourceId(item)) } : {
      GET: () => admin.listCdks(db, id()),
      POST: (body) => admin.addCdks(db, id(), body),
    });
  }
  if (item) throw notFound();
  return dispatchAdmin({ GET: () => admin.listAdminClaims(db, id()) });
}

async function apiRoute(request: Request, env: Env, path: string, body: unknown): Promise<Response> {
  if (path === "/api/me") {
    return dispatch(request.method, {
      GET: async () => {
        const user = await currentUser(request, env);
        return json({
          user: user ? userResponse(user, env) : null,
          site: serializeSiteConfig(getSiteConfig(env)),
        });
      },
    });
  }
  if (path === "/api/config") {
    return dispatch(request.method, {
      GET: () => json({ site: serializeSiteConfig(getSiteConfig(env)) }),
    });
  }
  if (path === "/api/my/claims") {
    return dispatch(request.method, { GET: () => myClaims(request, env) });
  }
  if (path === "/api/campaigns") {
    return dispatch(request.method, { GET: () => listCampaigns(env) });
  }

  const match = /^\/api\/campaigns\/([^/]+)(?:\/(claim|retry-payout|release))?$/.exec(path);
  if (!match) throw notFound();
  const slug = () => segment(match[1]);
  if (match[2] === "claim") {
    return dispatch(request.method, { POST: () => claimPrize(request, env, slug(), body) });
  }
  if (match[2] === "retry-payout") {
    return dispatch(request.method, { POST: () => retryClaimPayout(request, env, slug(), body) });
  }
  if (match[2] === "release") {
    return dispatch(request.method, { POST: () => releaseClaimHold(request, env, slug(), body) });
  }
  return dispatch(request.method, { GET: () => campaignDetail(request, env, slug()) });
}

function cardRoute(method: string, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const match = /^\/card\/([^/]+)\.svg$/.exec(url.pathname);
  if (!match) throw notFound();

  const respond = async () => {
    const slug = segment(match[1]);
    const cardBrand = getSiteConfig(env).cardBrand;
    const defaultHoldMinutes = getLdcConfig(env).holdGraceMinutes;
    const cacheKey = url.origin + url.pathname;
    const cache = defaultCache();
    if (cache) {
      const key = new Request(cacheKey);
      let response = await cache.match(key);
      if (!response) {
        response = new Response(await renderCampaignCard(env.DB, slug, cardBrand, defaultHoldMinutes), {
          headers: { ...CARD_HEADERS, "Cache-Control": "public, max-age=20" },
        });
        ctx.waitUntil(cache.put(key, response.clone()));
      }
      return method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
    }

    const now = Date.now();
    const memKey = cacheKey + "\0" + cardBrand;
    let svg = getMemoryCard(memKey, now);
    if (svg === null) {
      svg = await renderCampaignCard(env.DB, slug, cardBrand, defaultHoldMinutes);
      setMemoryCard(memKey, svg, now);
    }
    const headers = { ...CARD_HEADERS, "Cache-Control": "public, max-age=20" };
    return method === "HEAD" ? new Response(null, { status: 200, headers }) : new Response(svg, { headers });
  };
  return dispatch(method, { GET: respond, HEAD: respond });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol === "http:" && !isLocalHost(url.hostname) && !isHttpAllowed(env)) {
      url.protocol = "https:";
      return Response.redirect(url.href, 301);
    }

    try {
      const path = url.pathname;
      if (path.startsWith("/card/")) return await cardRoute(request.method, url, env, ctx);
      const isApi = path === "/api" || path.startsWith("/api/");
      const isApiMutation = isApi && MUTATIONS.has(request.method);
      const isLogout = path === "/auth/logout" && request.method === "POST";
      if (isApiMutation || isLogout) checkOrigin(request, url);
      if (path.startsWith("/api/admin/")) return await adminRoute(request, env, path);
      if (isApi) {
        const body = isApiMutation ? await requestBody(request) : undefined;
        return await apiRoute(request, env, path, body);
      }

      switch (path) {
        case "/auth/login":
          return await dispatch(request.method, { GET: () => login(url, env) });
        case "/auth/callback":
          return await dispatch(request.method, { GET: () => callback(request, url, env) });
        case "/auth/dev-login":
          if (!isDevLoginEnabled(env) || !isLocalHost(url.hostname)) throw notFound();
          return await dispatch(request.method, { GET: () => devLogin(url, env) });
        case "/auth/logout":
          return await dispatch(request.method, { POST: () => logout(url, env) }, () => requestBody(request));
        default:
          return await env.ASSETS.fetch(request);
      }
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      console.error("Worker request failed", request.method, url.pathname);
      return errorResponse(new HttpError(500, "server_error", "服务暂时不可用，请稍后再试。"));
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await settleExpiredLdcCampaigns(env.DB, Date.now());
  },
} satisfies ExportedHandler<Env>;

import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderCard } from "../src/card";
import worker from "../src/index";
import { distributeLdc, formatLdcCents, generateLdcSlots } from "../src/ldc";
import type { Env as WorkerEnv, PublicClaim, PublicLdcClaim } from "../src/types";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

const origin = "http://localhost:8787";
const defaultSite = {
  name: "LINUX DO Drop",
  subtitle: "每一颗都是一份福利",
  footer: "LINUX DO 网友福利站",
  card_brand: "LINUX DO · DROP",
};
const bindings: WorkerEnv = {
  DB: env.DB,
  ASSETS: env.ASSETS,
  ADMIN_USER_IDS: "bad,  1 , 2e0, 0, -2, 2.5",
  DEV_LOGIN: "1",
  SESSION_SECRET: "fixture-signing-key",
  LINUXDO_CLIENT_ID: "fixture-client",
  LINUXDO_CLIENT_SECRET: "fixture-client-key",
  LDC_CLIENT_ID: "fixture-ldc-client",
  LDC_CLIENT_SECRET: "fixture-ldc-secret",
};

interface RequestOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: HeadersInit;
  base?: string;
  overrides?: Partial<WorkerEnv>;
}

async function fetchWorker(request: Request, workerEnv = bindings): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function send(path: string, options: RequestOptions = {}): Promise<Response> {
  const url = new URL(path, options.base ?? origin);
  const headers = new Headers(options.headers);
  if (options.method && !headers.has("Origin")) headers.set("Origin", url.origin);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  if (options.cookie) headers.set("Cookie", options.cookie);
  return fetchWorker(new Request(url, {
    method: options.method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  }), { ...bindings, ...options.overrides });
}

function setCookie(response: Response, name: string): string {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(name + "="));
  expect(header).toBeDefined();
  return header!;
}

async function loginAs(id: number, trust = 2, username = "user" + id): Promise<string> {
  const response = await send(
    "/auth/dev-login?uid=" + id + "&username=" + encodeURIComponent(username) + "&trust_level=" + trust,
  );
  expect(response.status).toBe(302);
  return setCookie(response, "cdk_session").split(";")[0];
}

async function expectError(response: Response, status: number, code: string) {
  const data = await response.json<{ error: { code: string; message: string }; retry_after?: number }>();
  expect(response.status, JSON.stringify(data)).toBe(status);
  expect(data.error).toEqual({ code, message: expect.stringMatching(/[\p{Script=Han}]/u) });
  expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  return data;
}

const adminPath = "/api/admin/campaigns";

function admin(
  cookie: string, suffix = "", method?: string, body?: unknown, overrides?: Partial<WorkerEnv>,
) {
  return send(adminPath + suffix, { cookie, method, body, overrides });
}

async function create(
  cookie: string, data: Record<string, unknown> = {}, contents: string[] = [],
): Promise<{ id: number; slug: string }> {
  const response = await admin(cookie, "", "POST", {
    slug: "riddle-test", title: "谜题", type: "riddle", question: "谜面？", answers: ["答案 A"],
    published: true, ...data,
  });
  const payload = await response.json<{ campaign: { id: number; slug: string } }>();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  const campaign = payload.campaign;
  if (contents.length) {
    const response = await admin(cookie, "/" + campaign.id + "/prizes", "POST", { contents });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ added: contents.length });
  }
  return campaign;
}

function claim(
  slug: string, cookie: string | undefined, body: unknown, ip?: string, overrides?: Partial<WorkerEnv>,
) {
  return send("/api/campaigns/" + slug + "/claim", {
    cookie, method: "POST", body, headers: ip ? { "CF-Connecting-IP": ip } : undefined, overrides,
  });
}

function beforeClaimWrite(change: () => Promise<void>): D1Database {
  return new Proxy(env.DB, {
    get(db, property, receiver) {
      if (property === "prepare") {
        return (sql: string) => {
          const statement = db.prepare(sql);
          if (!sql.includes("INSERT INTO claims")) return statement;
          return {
            bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              return {
                async first() {
                  await change();
                  return bound.first();
                },
              };
            },
          };
        };
      }
      const value = Reflect.get(db, property, receiver);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}

interface ClaimResponse {
  prize: PublicClaim;
  already: boolean;
}

async function countClaims(campaignId: number) {
  return env.DB.prepare("SELECT COUNT(*) AS n FROM claims WHERE campaign_id = ?")
    .bind(campaignId).first<number>("n");
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    "claims", "attempts", "prizes", "cdks", "ldc_slots", "ldc_hold_releases", "campaigns", "users",
  ].map((table) => env.DB.prepare("DELETE FROM " + table)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("公开活动与领取", () => {
  it("规范化答案，拒绝错答，并按用户返回原奖品、不同奖品和售罄", async () => {
    const [owner, first, second, third] = await Promise.all([1, 2, 3, 4].map((id) => loginAs(id)));
    const { slug } = await create(owner, { answers: ["Hello 世界", "其他答案"] }, ["one", "two"]);
    await expectError(await claim(slug, first, { answer: "错误" }), 400, "wrong_answer");
    await expectError(await claim(slug, first, { answer: " ★　！" }), 400, "invalid_input");

    const initial = await claim(slug, first, { answer: "ＨｅＬＬＯ， 世\u0085界 ✨" });
    expect(initial.status).toBe(200);
    const firstClaim = await initial.json<ClaimResponse>();
    expect(firstClaim).toEqual({
      prize: { id: expect.any(Number), reward_type: "prize", content: "one", claimed_at: expect.any(Number) },
      already: false,
    });

    const repeated = await claim(slug, first, {});
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({ ...firstClaim, already: true });

    const next = await claim(slug, second, { answer: "其他答案" });
    expect(next.status).toBe(200);
    expect((await next.json<ClaimResponse>()).prize.content).toBe("two");
    await expectError(await claim(slug, third, { answer: "hello世界" }), 410, "sold_out");

    const catalog = await send("/api/campaigns");
    expect(await catalog.json()).toMatchObject({ campaigns: [{ slug, total: 2, remaining: 0, status: "active" }] });
    const details = await send("/api/campaigns/" + slug, { cookie: first });
    expect(await details.json()).toMatchObject({ my_claim: firstClaim.prize });
    const history = await send("/api/my/claims", { cookie: first });
    expect(await history.json()).toEqual({
      claims: [{ campaign_slug: slug, campaign_title: "谜题", ...firstClaim.prize }],
    });
  });

  it("多人同时领取时恰好发完有限库存，奖品各不相同", async () => {
    const owner = await loginAs(1);
    const users = await Promise.all(Array.from({ length: 12 }, (_, i) => loginAs(i + 2)));
    const inventory = ["prize-a", "prize-b", "prize-c", "prize-d"];
    const { id, slug } = await create(owner, {}, inventory);
    const responses = await Promise.all(users.map((cookie) => claim(slug, cookie, { answer: "答案A" })));
    const successes = responses.filter((response) => response.status === 200);
    const failures = responses.filter((response) => response.status !== 200);
    expect(successes).toHaveLength(inventory.length);
    expect(failures).toHaveLength(users.length - inventory.length);
    const bodies = await Promise.all(successes.map((response) => response.json<ClaimResponse>()));
    expect(bodies.map(({ prize }) => prize.content).sort()).toEqual(inventory);
    expect(bodies.every(({ already }) => !already)).toBe(true);
    for (const response of failures) await expectError(response, 410, "sold_out");
    expect(await countClaims(id)).toBe(inventory.length);
  });

  it("同一用户并发 10 次只产生一条记录", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const { id, slug } = await create(owner, {}, ["only-1", "only-2"]);
    const responses = await Promise.all(Array.from({ length: 10 }, () => claim(slug, user, { answer: "答案a" })));
    expect(responses.map(({ status }) => status)).toEqual(Array(10).fill(200));
    const results = await Promise.all(responses.map((response) => response.json<ClaimResponse>()));
    expect(results.filter(({ already }) => !already)).toHaveLength(1);
    expect(new Set(results.map(({ prize }) => JSON.stringify(prize))).size).toBe(1);
    expect(await countClaims(id)).toBe(1);
  });

  it("规范化 CDK，验证使用状态，重复领取时保留新 CDK", async () => {
    const [owner, first, second] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    const { id, slug } = await create(owner, { type: "cdk" }, ["first", "second"]);
    const issued = await admin(owner, "/" + id + "/cdks", "POST", { count: 2 });
    expect(issued.status).toBe(201);
    const { codes } = await issued.json<{ codes: string[] }>();
    expect(new Set(codes).size).toBe(2);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    const [a, b] = codes;
    // A fixture that always contains the ambiguous Crockford digits.
    await env.DB.prepare("UPDATE cdks SET code = ? WHERE campaign_id = ? AND code = ?")
      .bind("0101ABCDEFGHJKMN", id, a.replaceAll("-", "")).run();

    await expectError(await claim(slug, second, { code: "乱码" }), 400, "invalid_code");
    const initial = await claim(slug, first, { code: " oIoL  abcd\tefgh jkmn " }, "203.0.113.1");
    expect(initial.status).toBe(200);
    const firstClaim = await initial.json<ClaimResponse>();
    expect(firstClaim.already).toBe(false);
    await expectError(await claim(slug, second, { code: "0101-ABCD-EFGH-JKMN" }), 409, "code_used");

    const repeated = await claim(slug, first, { code: b });
    expect(await repeated.json()).toEqual({ ...firstClaim, already: true });
    const listings = await admin(owner, "/" + id + "/cdks");
    expect(await listings.json()).toMatchObject({ cdks: [
      { code: "0101-ABCD-EFGH-JKMN", used: true, used_by: { id: 2, username: "user2" } },
      { code: b, used: false, used_at: null, used_by: null },
    ] });
    const next = await claim(slug, second, { code: b.toLowerCase().replaceAll("-", "") });
    expect(next.status).toBe(200);
    expect(await countClaims(id)).toBe(2);
  });

  it("同一 CDK 并发只发一份，售罄不会消耗其他 CDK", async () => {
    const [owner, a, b] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    const { id, slug } = await create(owner, { type: "cdk" }, ["only"]);
    const issued = await admin(owner, "/" + id + "/cdks", "POST", { count: 2 });
    const { codes } = await issued.json<{ codes: string[] }>();
    const responses = await Promise.all([a, b].map((cookie) => claim(slug, cookie, { code: codes[0] })));
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    await expectError(responses.find(({ status }) => status === 409)!, 409, "code_used");
    const loser = responses[0].status === 409 ? a : b;
    await expectError(await claim(slug, loser, { code: codes[1] }), 410, "sold_out");
    const listing = await admin(owner, "/" + id + "/cdks");
    expect(await listing.json()).toMatchObject({ cdks: [{ used: true }, { used: false }] });
    expect(await countClaims(id)).toBe(1);
  });

  it.each([
    { patch: () => ({ published: false }), status: 404, code: "not_found" },
    { patch: () => ({ starts_at: Date.now() + 60_000 }), status: 403, code: "not_started" },
    { patch: () => ({ ends_at: Date.now() - 60_000 }), status: 403, code: "ended" },
  ])("领取写入前活动关闭时保留随后导入的奖品（$code）", async ({ patch, status, code }) => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const { id, slug } = await create(owner);
    const db = beforeClaimWrite(async () => {
      expect((await admin(owner, "/" + id, "PATCH", patch())).status).toBe(200);
      const imported = await admin(owner, "/" + id + "/prizes", "POST", { contents: ["late-prize"] });
      expect(imported.status).toBe(201);
    });

    await expectError(await claim(slug, user, { answer: "答案A" }, undefined, { DB: db }), status, code);
    expect(await countClaims(id)).toBe(0);
    const detail = await admin(owner, "/" + id);
    expect(await detail.json()).toMatchObject({
      campaign: { stats: { prizes_total: 1, prizes_claimed: 0 } },
    });
  });

  it("校验后删除的 CDK 返回 invalid_code 并记一次失败", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const { id, slug } = await create(owner, { type: "cdk" }, ["available"]);
    const path = "/" + id + "/cdks";
    const issued = await admin(owner, path, "POST", { count: 1 });
    const { codes: [code] } = await issued.json<{ codes: string[] }>();
    const { cdks: [{ id: cdkId }] } = await (await admin(owner, path)).json<{ cdks: { id: number }[] }>();
    const db = beforeClaimWrite(async () => {
      expect((await admin(owner, path + "/" + cdkId, "DELETE")).status).toBe(204);
    });
    const ip = "203.0.113.19";
    await expectError(await claim(slug, user, { code }, ip, { DB: db }), 400, "invalid_code");
    expect(await countClaims(id)).toBe(0);
    const attempts = await env.DB.prepare("SELECT user_id, ip FROM attempts WHERE campaign_id = ?")
      .bind(id).all();
    expect(attempts.results).toEqual([{ user_id: 2, ip }]);
  });

  it("先检查活动和登录状态，再检查时间和账号条件", async () => {
    const [owner, low, silenced, inactive] = await Promise.all([
      loginAs(1), loginAs(2, 1), loginAs(3), loginAs(4),
    ]);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET silenced = 1 WHERE id = 3"),
      env.DB.prepare("UPDATE users SET active = 0 WHERE id = 4"),
    ]);
    const { slug } = await create(owner, { min_trust_level: 3 }, ["one"]);
    await expectError(await claim("missing", undefined, {}), 404, "not_found");
    await expectError(await claim(slug, undefined, {}), 401, "login_required");
    const trust = await expectError(await claim(slug, low, {}), 403, "trust_level_too_low");
    expect(trust.error.message).toContain("3");
    await expectError(await claim(slug, silenced, {}), 403, "account_restricted");
    await expectError(await claim(slug, inactive, {}), 403, "account_restricted");

    await create(owner, { slug: "future", starts_at: Date.now() + 60_000 });
    const detail = await send("/api/campaigns/future");
    expect(await detail.json()).toMatchObject({ campaign: { status: "upcoming", question: null } });
    await expectError(await claim("future", silenced, {}), 403, "not_started");

    const expired = await create(owner, { slug: "past" }, ["old-prize"]);
    const won = await claim("past", owner, { answer: "答案A" });
    const { prize } = await won.json<ClaimResponse>();
    expect(won.status).toBe(200);
    await admin(owner, "/" + expired.id, "PATCH", { ends_at: Date.now() - 1 });
    await expectError(await claim("past", silenced, {}), 403, "ended");
    const repeated = await claim("past", owner, {});
    expect(await repeated.json()).toEqual({ prize, already: true });
    const past = await send("/api/campaigns/past", { cookie: owner });
    expect(await past.json()).toMatchObject({ campaign: { status: "ended" }, my_claim: prize });
  });

  it("限制用户活动失败次数和跨活动 IP 失败次数，并清理过期记录", async () => {
    const [owner, user, other] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    const { id, slug } = await create(owner, {}, ["one"]);
    const next = await create(owner, { slug: "other-riddle" }, ["two"]);
    await env.DB.prepare("INSERT INTO attempts (campaign_id, user_id, created_at) VALUES (?, 2, ?)")
      .bind(id, Date.now() - 25 * 60 * 60 * 1000).run();
    for (let i = 0; i < 10; i++) {
      await expectError(await claim(slug, user, { answer: "wrong" }), 400, "wrong_answer");
    }
    const userLimited = await claim(slug, user, {});
    const rate = await expectError(userLimited, 429, "rate_limited");
    expect(rate.retry_after).toBeGreaterThan(0);
    expect(rate.retry_after).toBeLessThanOrEqual(600);
    expect(userLimited.headers.get("Retry-After")).toBe(String(rate.retry_after));
    const failures = await env.DB.prepare("SELECT COUNT(*) AS n FROM attempts").first<number>("n");
    expect(failures).toBe(10);

    const ip = "203.0.113.23";
    const now = Date.now();
    await env.DB.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 29)
      INSERT INTO attempts (campaign_id, user_id, ip, created_at) SELECT ?, 2, ?, ? FROM seq
    `).bind(id, ip, now - 1000).run();
    await expectError(await claim(slug, other, { answer: "wrong" }, ip), 400, "wrong_answer");
    const ipLimited = await claim(next.slug, other, { answer: "答案A" }, ip);
    await expectError(ipLimited, 429, "rate_limited");
    expect((await claim(next.slug, other, { answer: "答案A" })).status).toBe(200);
  });

  it("公开 JSON 只给出契约字段，未发布不可见，未列出的已发布活动可直达", async () => {
    const owner = await loginAs(1);
    await create(owner, { answers: ["never-expose-answer"] }, ["never-expose-prize"]);
    const cdk = await create(owner, { slug: "cdk-hidden", type: "cdk", listed: false }, ["other-private-prize"]);
    const created = await admin(owner, "/" + cdk.id + "/cdks", "POST", { count: 1 });
    const { codes } = await created.json<{ codes: string[] }>();
    await create(owner, { slug: "draft", published: false });

    const list = await send("/api/campaigns");
    const rawList = await list.text();
    expect(JSON.parse(rawList)).toEqual({ campaigns: [{
      slug: "riddle-test", title: "谜题", type: "riddle", reward_type: "prize", style: "pool", status: "active",
      min_trust_level: 0, starts_at: null, ends_at: null, closed_at: null, total: 1, remaining: 1,
      created_at: expect.any(Number), ldc: null,
    }] });
    const detail = await send("/api/campaigns/riddle-test", { cookie: owner });
    const rawDetail = await detail.text();
    expect(JSON.parse(rawDetail)).toMatchObject({ campaign: { question: "谜面？" }, my_claim: null });
    const hidden = await send("/api/campaigns/cdk-hidden");
    const rawCdk = await hidden.text();
    expect(JSON.parse(rawCdk)).toMatchObject({ campaign: { slug: "cdk-hidden", question: null }, my_claim: null });
    for (const raw of [rawList, rawDetail, rawCdk]) {
      for (const sensitive of ["answers", "never-expose-answer", "never-expose-prize",
        "other-private-prize", codes[0], codes[0].replaceAll("-", "")]) {
        expect(raw).not.toContain(sensitive);
      }
    }
    await expectError(await send("/api/campaigns/draft"), 404, "not_found");
    await expectError(await send("/api/my/claims"), 401, "login_required");
  });
});

describe("论坛卡片", () => {
  it("匿名请求可以查看已发布的卡片，HEAD 返回相同响应头且没有正文", async () => {
    const owner = await loginAs(1);
    const { slug } = await create(owner, { slug: "card-headers", title: '标题<script>&"', listed: false });
    const path = "/card/" + slug + ".svg";
    const headers = {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=20",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; sandbox",
      "X-Content-Type-Options": "nosniff",
    };

    const head = await send(path, { method: "HEAD", headers: { Origin: "https://linux.do" } });
    const response = await send(path);
    for (const res of [head, response]) {
      expect(res.status).toBe(200);
      for (const [name, value] of Object.entries(headers)) expect(res.headers.get(name)).toBe(value);
    }
    expect(head.body).toBeNull();
    const svg = await response.text();
    expect(svg).toMatch(/^<svg\b/);
    expect(svg).not.toContain("<script");
  });

  it("查询串不能绕过缓存，清除缓存后卡片反映领取后的库存", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const title = "论坛卡片库存";
    const { slug } = await create(owner, { slug: "card-stock", title }, ["first", "second"]);
    const path = "/card/" + slug + ".svg";
    const key = new Request(origin + path);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const card = { slug, title, type: "riddle", status: "active", total: 2, starts_at: null, ends_at: null } as const;

    const initial = await send(path + "?view=1");
    const initialSvg = await initial.text();
    expect(initialSvg).toBe(renderCard({ ...card, remaining: 2 }, now));
    expect((await claim(slug, user, { answer: "答案 A" })).status).toBe(200);
    expect(await (await send(path + "?view=2")).text()).toBe(initialSvg);

    expect(await caches.default.delete(key)).toBe(true);
    const refreshed = await send(path);
    expect(refreshed.status).toBe(200);
    const refreshedSvg = await refreshed.text();
    expect(refreshedSvg).toBe(renderCard({ ...card, remaining: 1 }, now));
    expect(refreshedSvg).not.toBe(initialSvg);
  });

  it("后台预览：管理员能看草稿的卡片，不走缓存；未登录、非管理员看不到，草稿仍不对外", async () => {
    const [owner, other] = await Promise.all([loginAs(1), loginAs(2)]);
    const title = "草稿卡片";
    const { id, slug } = await create(owner, { slug: "card-preview", title, published: false }, ["a", "b"]);
    const path = "/api/admin/campaigns/" + id + "/card.svg";
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);

    const response = await send(path, { cookie: owner });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; sandbox");
    expect(await response.text()).toBe(renderCard(
      { slug, title, type: "riddle", status: "active", total: 2, remaining: 2, starts_at: null, ends_at: null }, now));

    await expectError(await send(path), 401, "login_required");
    await expectError(await send(path, { cookie: other }), 403, "forbidden");
    await expectError(await send("/api/admin/campaigns/999999/card.svg", { cookie: owner }), 404, "not_found");
    await expectError(await send(path + "/x", { cookie: owner }), 404, "not_found");
    await expectError(await send("/card/" + slug + ".svg"), 404, "not_found");
  });

  it("草稿、未知活动和无法解码的 slug 返回 404，POST 返回 405", async () => {
    const owner = await loginAs(1);
    const { slug } = await create(owner, { slug: "card-draft", published: false });
    const path = "/card/" + slug + ".svg";
    for (const invalid of [path, "/card/card-missing.svg", "/card/%FF.svg"]) {
      await expectError(await send(invalid), 404, "not_found");
      expect(await caches.default.match(origin + invalid)).toBeUndefined();
    }
    const post = await send(path, { method: "POST", headers: { Origin: "https://linux.do" } });
    await expectError(post, 405, "method_not_allowed");
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
  });
});

describe("管理接口", () => {
  it("拒绝未登录、非管理员和空名单下所有用户", async () => {
    const [owner, other] = await Promise.all([loginAs(1), loginAs(2)]);
    await expectError(await send(adminPath), 401, "login_required");
    await expectError(await admin(other), 403, "forbidden");
    await expectError(await send(adminPath, { cookie: owner, overrides: { ADMIN_USER_IDS: "" } }), 403, "forbidden");
    expect(await (await send("/api/me", { cookie: owner })).json()).toMatchObject({ user: { id: 1, is_admin: true } });
  });

  it("管理接口先鉴权，再校验同源请求的 JSON", async () => {
    const [owner, other] = await Promise.all([loginAs(1), loginAs(2)]);
    const { id } = await create(owner);
    for (const [path, method] of [
      [adminPath, "POST"], [adminPath + "/" + id, "PATCH"], [adminPath + "/" + id, "DELETE"],
    ]) {
      const submit = (cookie?: string) => {
        const headers = new Headers({ Origin: origin, "Content-Type": "application/json" });
        if (cookie) headers.set("Cookie", cookie);
        return fetchWorker(new Request(origin + path, { method, headers, body: "{" }));
      };
      await expectError(await submit(), 401, "login_required");
      await expectError(await submit(other), 403, "forbidden");
      await expectError(await submit(owner), 400, "invalid_json");
    }
  });

  it("活动展示样式默认是 pool，可创建和修改 gacha，两类接口都返回样式", async () => {
    const owner = await loginAs(1);
    const body = {
      title: "样式活动", description: "活动说明", type: "riddle", question: "谜面？", answers: ["答案 A"],
      min_trust_level: 2, published: true,
    };
    const poolResponse = await admin(owner, "", "POST", { ...body, slug: "style-pool" });
    const gachaResponse = await admin(owner, "", "POST", { ...body, slug: "style-gacha", style: "gacha" });
    expect(poolResponse.status).toBe(201);
    expect(gachaResponse.status).toBe(201);
    const { campaign: pool } = await poolResponse.json<{ campaign: { id: number } }>();
    const { campaign: gacha } = await gachaResponse.json<{ campaign: { id: number } }>();
    const poolStyle = { slug: "style-pool", style: "pool" };
    const gachaStyle = { slug: "style-gacha", style: "gacha" };
    expect(pool).toMatchObject(poolStyle);
    expect(gacha).toMatchObject(gachaStyle);

    for (const response of [await admin(owner), await send("/api/campaigns")]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ campaigns: [gachaStyle, poolStyle] });
    }
    for (const [id, expected] of [[pool.id, poolStyle], [gacha.id, gachaStyle]] as const) {
      const managed = await admin(owner, "/" + id);
      const detail = await send("/api/campaigns/" + expected.slug);
      expect(managed.status).toBe(200);
      expect(detail.status).toBe(200);
      expect(await managed.json()).toMatchObject({ campaign: expected });
      expect(await detail.json()).toMatchObject({ campaign: expected });
    }

    const gachaPath = "/" + gacha.id;
    for (const style of ["wheel", 1, null]) {
      for (const response of [
        await admin(owner, "", "POST", { ...body, style }),
        await admin(owner, gachaPath, "PATCH", { style }),
      ]) {
        const { error } = await expectError(response, 400, "invalid_input");
        expect(error.message).toBe("style：请选择 pool 或 gacha。");
      }
    }
    expect(await (await admin(owner, gachaPath)).json()).toEqual({
      campaign: gacha,
      ldc_configured: true,
      default_ldc_hold_minutes: 10,
    });

    const changed = await admin(owner, gachaPath, "PATCH", { style: "pool" });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      campaign: { ...gacha, style: "pool", updated_at: expect.any(Number) },
      ldc_configured: true,
      default_ldc_hold_minutes: 10,
    });
    const detail = await send("/api/campaigns/" + gachaStyle.slug);
    expect(await detail.json()).toMatchObject({ campaign: { ...gachaStyle, style: "pool" } });
  });

  it("校验更新与 slug 冲突，管理列表反映领取，删除活动清空关联行", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    await expectError(await admin(owner, "", "POST", {
      title: "坏谜题", type: "riddle", question: "?", answers: ["？！"],
    }), 400, "invalid_input");
    const first = await create(owner, { slug: "first", starts_at: Date.now() - 1000 });
    const second = await create(owner, { slug: "", type: "cdk" }, ["prize-1", "prize-2"]);
    expect(second.slug).toMatch(/^[a-z0-9]{8}$/);
    await expectError(await admin(owner, "", "POST", {
      title: "重复", slug: "first", type: "cdk",
    }), 409, "slug_taken");
    await expectError(await admin(owner, "/" + second.id, "PATCH", { slug: "first" }), 409, "slug_taken");
    await expectError(await admin(owner, "/" + first.id, "PATCH", { ends_at: 1 }), 400, "invalid_input");
    await expectError(await admin(owner, "/" + first.id, "PATCH", { type: "cdk" }), 400, "type_immutable");
    await expectError(await admin(owner, "/" + first.id + "/cdks", "POST", { count: 1 }), 400, "wrong_type");
    const patches = await Promise.all([
      admin(owner, "/" + second.id, "PATCH", { description: "描述" }),
      admin(owner, "/" + second.id, "PATCH", { title: "新标题" }),
    ]);
    expect(patches.map(({ status }) => status)).toEqual([200, 200]);

    const gen = await admin(owner, "/" + second.id + "/cdks", "POST", { count: 2 });
    const { codes } = await gen.json<{ codes: string[] }>();
    await expectError(await claim(second.slug, user, { code: "invalid" }), 400, "invalid_code");
    const response = await claim(second.slug, user, { code: codes[0] }, "203.0.113.4");
    expect(response.status).toBe(200);
    const detail = await admin(owner, "/" + second.id);
    expect(await detail.json()).toMatchObject({
      campaign: { title: "新标题", description: "描述",
        stats: { prizes_total: 2, prizes_claimed: 1, cdks_total: 2, cdks_used: 1, claims: 1 } },
    });
    const claimed = await admin(owner, "/" + second.id + "/claims");
    expect(await claimed.json()).toMatchObject({
      claims: [{ user: { id: 2, username: "user2", name: "user2", trust_level: 2 },
        prize_content: "prize-1", cdk_code: codes[0], ip: "203.0.113.4" }],
    });

    const prizesPath = "/" + second.id + "/prizes";
    const { prizes } = await (await admin(owner, prizesPath)).json<{ prizes: { id: number; claimed: boolean }[] }>();
    expect(prizes.map(({ claimed }) => claimed)).toEqual([true, false]);
    await expectError(await admin(owner, prizesPath + "/" + prizes[0].id, "DELETE"), 409, "prize_claimed");
    expect((await admin(owner, prizesPath + "/" + prizes[1].id, "DELETE")).status).toBe(204);

    const cdksPath = "/" + second.id + "/cdks";
    const { cdks } = await (await admin(owner, cdksPath)).json<{ cdks: { id: number }[] }>();
    await expectError(await admin(owner, cdksPath + "/" + cdks[0].id, "DELETE"), 409, "code_used");
    expect((await admin(owner, cdksPath + "/" + cdks[1].id, "DELETE")).status).toBe(204);

    const list = await admin(owner);
    expect(await list.json()).toMatchObject({ campaigns: [{ id: second.id }, { id: first.id }] });
    expect((await admin(owner, "/" + second.id, "DELETE")).status).toBe(204);
    await expectError(await admin(owner, "/" + second.id), 404, "not_found");
    for (const table of ["prizes", "cdks", "claims", "attempts"]) {
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE campaign_id = ?")
        .bind(second.id).first<number>("n");
      expect(count).toBe(0);
    }
  });

  it("支持大批量导入和重复奖品，超限时整批拒绝", async () => {
    const owner = await loginAs(1);
    const { id } = await create(owner, { type: "cdk" });
    const path = "/" + id + "/prizes";
    const large = "奖".repeat(2000);
    const imported = await admin(owner, path, "POST", {
      contents: [" same ", "same", " ", ...Array(997).fill(large)],
    });
    expect(imported.status).toBe(201);
    expect(await imported.json()).toEqual({ added: 999 });
    await expectError(await admin(owner, path, "POST", { contents: Array(1001).fill("too many") }), 400, "invalid_input");
    await expectError(await admin(owner, path, "POST", { contents: ["valid", large + "长"] }), 400, "invalid_input");
    const entries = await env.DB.prepare("SELECT content FROM prizes WHERE campaign_id = ? ORDER BY id LIMIT 3")
      .bind(id).all<{ content: string }>();
    expect(entries.results.map(({ content }) => content)).toEqual(["same", "same", large]);
    const totals = await admin(owner, "/" + id);
    expect(await totals.json()).toMatchObject({ campaign: { stats: { prizes_total: 999 } } });

    const generated = await admin(owner, "/" + id + "/cdks", "POST", { count: 1000 });
    expect(generated.status).toBe(201);
    const { codes } = await generated.json<{ codes: string[] }>();
    expect(codes).toHaveLength(1000);
    expect(new Set(codes).size).toBe(1000);
  });
});

describe("登录与请求边界", () => {
  async function nativeOAuth(target: string, code = "fixture-native") {
    const start = await send("/auth/login?redirect=" + encodeURIComponent(target));
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state");
    const header = setCookie(start, "cdk_oauth");
    const response = await send("/auth/callback?code=" + code + "&state=" + state, {
      cookie: header.split(";")[0],
    });
    return { header, response };
  }

  it("按 Wrangler 兼容日期用原生 fetch 换 token 并获取用户资料", async () => {
    const { response } = await nativeOAuth("/campaigns");
    expect(response.headers.get("Location")).toBe("/campaigns");
    const cookie = setCookie(response, "cdk_session").split(";")[0];
    expect(await (await send("/api/me", { cookie })).json()).toMatchObject({
      user: { id: 7, username: "native-user" },
    });
  });

  it("OAuth 原生 fetch 拒绝跟随 token 重定向", async () => {
    const { response } = await nativeOAuth("/campaigns", "fixture-redirect");
    expect(response.headers.get("Location")).toBe("/?login_error=token_failed");
    expect(response.headers.getSetCookie().some((value) => value.startsWith("cdk_session="))).toBe(false);
  });

  it.each([
    { target: "/" + "a".repeat(3009), fallback: true },
    { target: "/" + "汉".repeat(450), fallback: true },
    { target: "/" + "a".repeat(2000), fallback: false },
  ])("OAuth 跳转长度受 Cookie 实际字节限制（回退 $fallback）", async ({ target, fallback }) => {
    const { header, response } = await nativeOAuth(target);
    expect(new TextEncoder().encode(header).length).toBeLessThanOrEqual(4096);
    expect(response.headers.get("Location")).toBe(fallback ? "/" : target);
    expect(setCookie(response, "cdk_session")).toBeDefined();
  });

  it("OAuth 使用 Basic、PKCE S256 和 Bearer，兼容用户字段并写入 D1", async () => {
    const site = "https://cdk.example";
    const target = "/campaigns/riddle-test?from=forum#award";
    const start = await send("/auth/login?redirect=" + encodeURIComponent(target), { base: site });
    expect(start.status).toBe(302);
    const auth = new URL(start.headers.get("Location")!);
    expect(auth.origin + auth.pathname).toBe("https://connect.linux.do/oauth2/authorize");
    expect(Object.fromEntries(auth.searchParams)).toEqual({
      response_type: "code",
      client_id: "fixture-client",
      redirect_uri: site + "/auth/callback",
      state: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
    });
    const oauth = setCookie(start, "cdk_oauth");
    expect(oauth).toMatch(/; HttpOnly; SameSite=Lax; Path=\/auth; Max-Age=600; Secure$/);

    const upstream = vi.fn(async (address: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (address === "https://connect.linux.do/oauth2/token") {
        expect(init.method).toBe("POST");
        expect(headers.get("Authorization")).toBe("Basic " + btoa("fixture-client:fixture-client-key"));
        expect(headers.get("Accept")).toBe("application/json");
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        const form = init.body as URLSearchParams;
        expect(Object.fromEntries(form)).toEqual({
          grant_type: "authorization_code",
          code: "fixture-code",
          redirect_uri: site + "/auth/callback",
          code_verifier: expect.stringMatching(/^[\w-]{43}$/),
        });
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier")!));
        const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
          .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        expect(challenge).toBe(auth.searchParams.get("code_challenge"));
        return Response.json({ access_token: "fixture-access" });
      }
      expect(address).toBe("https://connect.linux.do/api/user");
      expect(init.method ?? "GET").toBe("GET");
      expect(headers.get("Authorization")).toBe("Bearer fixture-access");
      return Response.json({
        sub: "1", username: "alice", name: "Alice",
        avatar_template: "/user_avatar/linux.do/alice/{size}/1_2.png",
      });
    });
    vi.stubGlobal("fetch", upstream);

    await loginAs(1, 4);
    const response = await send("/auth/callback?code=fixture-code&state=" + auth.searchParams.get("state"), {
      base: site, cookie: oauth.split(";")[0],
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(target);
    expect(setCookie(response, "cdk_oauth")).toContain("Max-Age=0");
    const session = setCookie(response, "cdk_session");
    expect(session).toMatch(/; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800; Secure$/);
    const me = await send("/api/me", { base: site, cookie: session.split(";")[0] });
    expect(await me.json()).toEqual({
      user: {
        id: 1, username: "alice", name: "Alice", avatar_url: "https://linux.do/user_avatar/linux.do/alice/96/1_2.png",
        trust_level: 0, active: true, silenced: false, is_admin: true,
      },
      site: defaultSite,
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("OAuth 错误按阶段跳转，state 不匹配不发外部请求", async () => {
    const login = await send("/auth/login");
    const state = new URL(login.headers.get("Location")!).searchParams.get("state");
    const cookie = setCookie(login, "cdk_oauth").split(";")[0];
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: "fixture-token" }))
      .mockResolvedValueOnce(Response.json({ id: "bad" }));
    vi.stubGlobal("fetch", upstream);

    const paths = [
      ["/auth/callback?error=access_denied", "denied"],
      ["/auth/callback?code=example&state=wrong", "state_mismatch"],
      ["/auth/callback?code=example&state=" + state, "token_failed"],
      ["/auth/callback?code=example&state=" + state, "userinfo_failed"],
    ];
    for (const [path, code] of paths) {
      const response = await send(path, { cookie });
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/?login_error=" + code);
      expect(response.headers.getSetCookie()).toHaveLength(1);
      expect(setCookie(response, "cdk_oauth")).toContain("Max-Age=0");
    }
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM users").first<number>("n")).toBe(0);
  });

  it.each(["//evil.com", "https://evil.com", "/\\evil.com", "/path\\more", "/path\u0001"])(
    "OAuth 和开发登录拒绝跳转目标 %j",
    async (target) => {
      const query = "?redirect=" + encodeURIComponent(target);
      const login = await send("/auth/login" + query);
      const state = new URL(login.headers.get("Location")!).searchParams.get("state");
      const cookie = setCookie(login, "cdk_oauth").split(";")[0];
      const upstream = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ access_token: "fixture-token" }))
        .mockResolvedValueOnce(Response.json({ id: 5, username: "user5", avatar_url: "/avatar.png", trust_level: 1 }));
      vi.stubGlobal("fetch", upstream);
      const oauth = await send("/auth/callback?code=example&state=" + state, { cookie });
      expect(oauth.headers.get("Location")).toBe("/");
      const dev = await send("/auth/dev-login" + query);
      expect(dev.headers.get("Location")).toBe("/");
    },
  );

  it("拒绝篡改、过期和用户不存在的会话，并清除注销 Cookie", async () => {
    const cookie = await loginAs(2);
    const [prefix, signature] = cookie.split(".");
    const altered = prefix + "." + (signature.startsWith("a") ? "b" : "a") + signature.slice(1);
    expect(await (await send("/api/me", { cookie: altered })).json()).toEqual({ user: null, site: defaultSite });
    expect(await (await send("/api/me", { cookie })).json()).toMatchObject({ user: { id: 2 } });

    const future = Date.now() + 8 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(future);
    expect(await (await send("/api/me", { cookie })).json()).toEqual({ user: null, site: defaultSite });
    clock.mockRestore();

    const loggedOut = await send("/auth/logout", { method: "POST", cookie });
    expect(loggedOut.status).toBe(204);
    expect(setCookie(loggedOut, "cdk_session")).toMatch(/cdk_session=;.*Path=\/; Max-Age=0/);
    expect(await loggedOut.text()).toBe("");

    await env.DB.prepare("DELETE FROM users WHERE id = 2").run();
    expect(await (await send("/api/me", { cookie })).json()).toEqual({ user: null, site: defaultSite });
  });

  it("开发登录同时要求启用配置和本地主机", async () => {
    await expectError(await send("/auth/dev-login", { overrides: { DEV_LOGIN: undefined } }), 404, "not_found");
    await expectError(await send("/auth/dev-login", { base: "https://cdk.example" }), 404, "not_found");
    const ipv4 = await send("/auth/dev-login", { base: "http://127.0.0.1:8787" });
    expect(ipv4.status).toBe(302);
    expect(setCookie(ipv4, "cdk_session")).not.toContain("Secure");
  });

  it("改动请求要求同源与 JSON，并返回路由方法错误和 HTTPS 重定向", async () => {
    const owner = await loginAs(1);
    const { id, slug } = await create(owner);
    const crossOrigin = { Origin: "https://elsewhere.example" };
    const requests: [string, string][] = [
      ["/api/campaigns/" + slug + "/claim", "POST"],
      ["/api/admin/campaigns/" + id, "PATCH"],
      ["/api/admin/campaigns/" + id, "DELETE"],
      ["/auth/logout", "POST"],
    ];
    for (const [path, method] of requests) {
      await expectError(await send(path, { cookie: owner, method, headers: crossOrigin }), 403, "bad_origin");
      await expectError(await fetchWorker(new Request(origin + path, { method })), 403, "bad_origin");
    }

    const url = origin + "/api/campaigns/" + slug + "/claim";
    const request = (body: string, contentType: string) => fetchWorker(new Request(url, {
      method: "POST", body, headers: { Origin: origin, "Content-Type": contentType, Cookie: owner },
    }));
    await expectError(await request("answer=test", "text/plain"), 415, "unsupported_media_type");
    await expectError(await request("{", "application/json; charset=utf-8"), 400, "invalid_json");

    // 浏览器发来的无正文 DELETE / POST 经过真实 HTTP 后带着一个空的 body 流（不是 null），不能被当成非 JSON 拒绝
    const emptyStream = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    const bodiless = (path: string, method: string, body: BodyInit) => fetchWorker(new Request(origin + path, {
      method, body, headers: { Origin: origin, Cookie: owner }, duplex: "half",
    } as RequestInit));
    const cdkCampaign = await create(owner, { slug: "cdk-bodiless", type: "cdk" }, ["prize-1", "prize-2"]);
    const cdksPath = "/" + cdkCampaign.id + "/cdks";
    expect((await admin(owner, cdksPath, "POST", { count: 2 })).status).toBeLessThan(300);
    const { cdks } = await (await admin(owner, cdksPath)).json<{ cdks: { id: number }[] }>();
    expect(cdks).toHaveLength(2);
    expect((await bodiless(adminPath + cdksPath + "/" + cdks[0].id, "DELETE", "")).status).toBe(204);
    expect((await bodiless(adminPath + cdksPath + "/" + cdks[1].id, "DELETE", emptyStream())).status).toBe(204);
    expect((await (await admin(owner, cdksPath)).json<{ cdks: unknown[] }>()).cdks).toHaveLength(0);
    const emptyClaim = await bodiless("/api/campaigns/" + slug + "/claim", "POST", "");
    expect(emptyClaim.status).toBe(400);
    expect((await emptyClaim.json<{ error: { code: string } }>()).error.code).not.toBe("unsupported_media_type");
    const loggedOut = await bodiless("/auth/logout", "POST", emptyStream());
    expect(loggedOut.status).toBe(204);
    expect(setCookie(loggedOut, "cdk_session")).toContain("Max-Age=0");
    await expectError(await send("/api/unknown"), 404, "not_found");
    const wrongMethod = await send("/api/campaigns/" + slug + "/claim");
    await expectError(wrongMethod, 405, "method_not_allowed");
    expect(wrongMethod.headers.get("Allow")).toBe("POST");

    const insecure = await send("/some/path?x=1", { base: "http://cdk.example" });
    expect(insecure.status).toBe(301);
    expect(insecure.headers.get("Location")).toBe("https://cdk.example/some/path?x=1");
  });
});

async function runScheduled(workerEnv = bindings): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(
    { scheduledTime: Date.now(), cron: "*/5 * * * *", noRetry() {} },
    workerEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

async function createLdc(
  cookie: string,
  data: Record<string, unknown> = {},
  overrides?: Partial<WorkerEnv>,
): Promise<{ id: number; slug: string; ldc: { split_mode: string; total_cents: number; count: number; unit_cents: number | null } }> {
  const response = await admin(cookie, "", "POST", {
    slug: "ldc-test",
    title: "测试红包",
    type: "direct",
    reward_type: "ldc",
    ldc_split_mode: "fixed",
    ldc_total_cents: 500,
    ldc_count: 5,
    published: true,
    ...data,
  }, overrides);
  const payload = await response.json<{
    campaign: { id: number; slug: string; ldc: { split_mode: string; total_cents: number; count: number; unit_cents: number | null } };
    ldc_configured: boolean;
  }>();
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.campaign;
}

describe("0003 迁移数据保留与外键完整性", () => {
  it("从 0001+0002 迁移到 0003 保留既有表数据、通过 foreign_key_check 且自增与新写入正常", async () => {
    const preMigrations = env.TEST_MIGRATIONS.filter(
      (m) => m.name === "0001_initial.sql" || m.name === "0002_campaign_style.sql",
    );
    expect(preMigrations).toHaveLength(2);

    try {
      await env.DB.batch([
        "DROP TABLE IF EXISTS claims",
        "DROP TABLE IF EXISTS attempts",
        "DROP TABLE IF EXISTS prizes",
        "DROP TABLE IF EXISTS cdks",
        "DROP TABLE IF EXISTS ldc_slots",
        "DROP TABLE IF EXISTS ldc_hold_releases",
        "DROP TABLE IF EXISTS campaigns",
        "DROP TABLE IF EXISTS users",
        "DROP TABLE IF EXISTS d1_migrations",
      ].map((sql) => env.DB.prepare(sql)));

      await applyD1Migrations(env.DB, preMigrations);

      const now = 1700000000000;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO users (id, username, name, avatar_url, trust_level, active, silenced) VALUES (101, 'alice', 'Alice', NULL, 2, 1, 0)"),
        env.DB.prepare("INSERT INTO users (id, username, name, avatar_url, trust_level, active, silenced) VALUES (102, 'bob', 'Bob', 'https://linux.do/a.png', 3, 1, 0)"),
        env.DB.prepare(`
          INSERT INTO campaigns (id, slug, title, description, type, style, question, answers, min_trust_level, starts_at, ends_at, published, listed, created_at, updated_at, revision)
          VALUES (10, 'legacy-riddle', '老谜题', '说明', 'riddle', 'pool', '1+1=?', '["2"]', 1, NULL, NULL, 1, 1, ?1, ?1, 3)
        `).bind(now),
        env.DB.prepare(`
          INSERT INTO campaigns (id, slug, title, description, type, style, question, answers, min_trust_level, starts_at, ends_at, published, listed, created_at, updated_at, revision)
          VALUES (20, 'legacy-cdk', '老 CDK', '', 'cdk', 'gacha', NULL, '[]', 0, NULL, NULL, 1, 0, ?1, ?1, 1)
        `).bind(now + 1),
        env.DB.prepare("INSERT INTO prizes (id, campaign_id, content) VALUES (100, 10, 'old-prize-1')"),
        env.DB.prepare("INSERT INTO prizes (id, campaign_id, content) VALUES (200, 20, 'old-prize-2')"),
        env.DB.prepare("INSERT INTO prizes (id, campaign_id, content) VALUES (201, 20, 'old-prize-3')"),
        env.DB.prepare("INSERT INTO cdks (id, campaign_id, code) VALUES (300, 20, 'AAAA1111BBBB2222')"),
        env.DB.prepare("INSERT INTO claims (id, campaign_id, user_id, prize_id, cdk_id, ip, claimed_at) VALUES (400, 10, 101, 100, NULL, '198.51.100.1', ?1)").bind(now + 10),
        env.DB.prepare("INSERT INTO claims (id, campaign_id, user_id, prize_id, cdk_id, ip, claimed_at) VALUES (401, 20, 102, 200, 300, '198.51.100.2', ?1)").bind(now + 20),
        env.DB.prepare("INSERT INTO attempts (id, campaign_id, user_id, ip, created_at) VALUES (500, 10, 102, '198.51.100.2', ?1)").bind(now + 30),
      ]);

      await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

      const fkCheck = await env.DB.prepare("PRAGMA foreign_key_check").all();
      expect(fkCheck.results).toEqual([]);

      // Child table FKs must still point to campaigns (not a renamed temp table).
      const schemaRows = await env.DB.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('prizes', 'cdks', 'attempts', 'claims', 'ldc_slots')",
      ).all<{ name: string; sql: string }>();
      for (const row of schemaRows.results) {
        expect(row.sql).not.toContain("campaigns_old");
        expect(row.sql).not.toContain("campaigns_new");
        expect(row.sql).toContain("REFERENCES campaigns (id)");
      }

      const campaigns = await env.DB.prepare("SELECT id, slug, type, style, reward_type, closed_at, reclaimed_cents, revision FROM campaigns ORDER BY id").all();
      expect(campaigns.results).toEqual([
        { id: 10, slug: "legacy-riddle", type: "riddle", style: "pool", reward_type: "prize", closed_at: null, reclaimed_cents: 0, revision: 3 },
        { id: 20, slug: "legacy-cdk", type: "cdk", style: "gacha", reward_type: "prize", closed_at: null, reclaimed_cents: 0, revision: 1 },
      ]);
      const prizes = await env.DB.prepare("SELECT id, campaign_id, content FROM prizes ORDER BY id").all();
      expect(prizes.results).toHaveLength(3);
      const cdks = await env.DB.prepare("SELECT id, campaign_id, code FROM cdks ORDER BY id").all();
      expect(cdks.results).toEqual([{ id: 300, campaign_id: 20, code: "AAAA1111BBBB2222" }]);
      const claims = await env.DB.prepare(
        "SELECT id, campaign_id, user_id, prize_id, ldc_slot_id, cdk_id, payout_status, out_trade_no FROM claims ORDER BY id",
      ).all();
      expect(claims.results).toEqual([
        { id: 400, campaign_id: 10, user_id: 101, prize_id: 100, ldc_slot_id: null, cdk_id: null, payout_status: null, out_trade_no: null },
        { id: 401, campaign_id: 20, user_id: 102, prize_id: 200, ldc_slot_id: null, cdk_id: 300, payout_status: null, out_trade_no: null },
      ]);
      const attempts = await env.DB.prepare("SELECT id, campaign_id, user_id FROM attempts").all();
      expect(attempts.results).toEqual([{ id: 500, campaign_id: 10, user_id: 102 }]);

      // AUTOINCREMENT continues past max old id, and new LDC campaign + slot + claim passes FK check.
      const newCampaign = await env.DB.prepare(`
        INSERT INTO campaigns (slug, title, type, reward_type, ldc_split_mode, ldc_total_cents, ldc_count, created_at, updated_at)
        VALUES ('post-mig-ldc', '迁移后红包', 'direct', 'ldc', 'fixed', 100, 1, ?1, ?1) RETURNING id
      `).bind(now + 100).first<number>("id");
      expect(newCampaign).toBeGreaterThan(20);
      const slotId = await env.DB.prepare(
        "INSERT INTO ldc_slots (campaign_id, seq, amount_cents) VALUES (?, 1, 100) RETURNING id",
      ).bind(newCampaign).first<number>("id");
      await env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
        VALUES (?, 101, NULL, ?, ?, 100, 'paid', 'hb_post_mig_1', 1, ?)
      `).bind(newCampaign, slotId, now + 101, now + 101).run();

      const fkAfter = await env.DB.prepare("PRAGMA foreign_key_check").all();
      expect(fkAfter.results).toEqual([]);
    } finally {
      await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    }
  });
});

describe("LDC 金额格式化与分拆算法不变量", () => {
  it("formatLdcCents 使用纯整数格式化且拒绝非法值", () => {
    expect(formatLdcCents(0)).toBe("0.00");
    expect(formatLdcCents(1)).toBe("0.01");
    expect(formatLdcCents(10)).toBe("0.10");
    expect(formatLdcCents(125)).toBe("1.25");
    expect(formatLdcCents(1000)).toBe("10.00");
    expect(formatLdcCents(100_000_000)).toBe("1000000.00");
    expect(() => formatLdcCents(-1)).toThrow();
    expect(() => formatLdcCents(1.5)).toThrow();
  });

  it("定额与拼手气分拆满足精确求和、每份 >= 1 分及边界条件", () => {
    expect(generateLdcSlots("fixed", 500, 5)).toEqual([100, 100, 100, 100, 100]);
    expect(generateLdcSlots("fixed", 1, 1)).toEqual([1]);
    expect(() => generateLdcSlots("fixed", 500, 3)).toThrow();

    // Edge cases for random split
    expect(generateLdcSlots("random", 1, 1)).toEqual([1]);
    expect(generateLdcSlots("random", 500, 1)).toEqual([500]);
    expect(generateLdcSlots("random", 7, 7)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(generateLdcSlots("random", 1000, 1000)).toEqual(Array(1000).fill(1));

    const maxSlots = generateLdcSlots("random", 100_000_000, 1000);
    expect(maxSlots).toHaveLength(1000);
    expect(maxSlots.every((v) => Number.isInteger(v) && v >= 1)).toBe(true);
    expect(maxSlots.reduce((a, b) => a + b, 0)).toBe(100_000_000);

    // 100 randomized trials for invariants + non-degenerate variance
    let sawVaried = false;
    for (let trial = 0; trial < 100; trial++) {
      const count = (trial % 20) + 2;
      const total = count * 50 + trial * 13;
      const slots = generateLdcSlots("random", total, count);
      expect(slots).toHaveLength(count);
      expect(slots.every((v) => Number.isInteger(v) && v >= 1)).toBe(true);
      expect(slots.reduce((a, b) => a + b, 0)).toBe(total);
      if (new Set(slots).size > 1) sawVaried = true;
    }
    expect(sawVaried).toBe(true);

    // count=2, total=3 always splits into {1, 2}
    const seenOrders = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const slots = generateLdcSlots("random", 3, 2);
      expect(slots.reduce((a, b) => a + b, 0)).toBe(3);
      expect(slots.slice().sort((a, b) => a - b)).toEqual([1, 2]);
      seenOrders.add(slots.join(","));
    }
    expect(seenOrders.size).toBe(2);
  });
});

describe("直接领取（direct）活动", () => {
  it("支持奖品池直接领取（支持 {} 与空正文），拒绝生成 CDK", async () => {
    const [owner, first, second, third] = await Promise.all([1, 2, 3, 4].map((id) => loginAs(id)));
    const { id, slug } = await create(owner, {
      slug: "direct-prize", title: "直接领奖品", type: "direct", question: null, answers: [],
    }, ["gift-1", "gift-2"]);

    await expectError(await admin(owner, "/" + id + "/cdks", "POST", { count: 1 }), 400, "wrong_type");
    const detail = await send("/api/campaigns/" + slug);
    expect(await detail.json()).toMatchObject({
      campaign: { slug, type: "direct", reward_type: "prize", question: null, total: 2, remaining: 2, ldc: null },
      my_claim: null,
    });

    const firstRes = await claim(slug, first, {});
    expect(firstRes.status).toBe(200);
    const firstClaim = await firstRes.json<ClaimResponse>();
    expect(firstClaim).toEqual({
      prize: { id: expect.any(Number), reward_type: "prize", content: "gift-1", claimed_at: expect.any(Number) },
      already: false,
    });

    // Empty body POST (no Content-Type) works for direct claim
    const emptyBodyRes = await fetchWorker(new Request(origin + "/api/campaigns/" + slug + "/claim", {
      method: "POST",
      headers: { Origin: origin, Cookie: second },
    }));
    expect(emptyBodyRes.status).toBe(200);
    expect(await emptyBodyRes.json()).toMatchObject({
      prize: { reward_type: "prize", content: "gift-2" },
      already: false,
    });

    // Repeat returns already: true; third gets sold_out
    expect(await (await claim(slug, first, {})).json()).toEqual({ ...firstClaim, already: true });
    await expectError(await claim(slug, third, {}), 410, "sold_out");
  });
});

describe("LDC 红包领取、发放状态机、并发与重试", () => {
  it("积分站找不到收款账号时，新旧领取记录都提示登录积分站", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const camp = await createLdc(owner, { slug: "ldc-recipient-not-found" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(
      { error_msg: "收款人不存在", data: null }, { status: 400 },
    )));

    const { prize } = await (await claim(camp.slug, user, {})).json<{ prize: PublicLdcClaim }>();
    expect(prize).toMatchObject({ payout_status: "failed", payout_error_code: "recipient_not_found" });
    expect(prize.payout_error).toContain("登录一次积分站，再回来点「重试领款」");
    expect(prize.payout_error).toContain("等级 3");

    await env.DB.prepare("UPDATE claims SET payout_error_code = 'upstream_rejected' WHERE id = ?")
      .bind(prize.id).run();
    const detail = await send("/api/campaigns/" + camp.slug, { cookie: user });
    expect(await detail.json()).toMatchObject({
      my_claim: { id: prize.id, payout_error_code: "recipient_not_found", payout_error: prize.payout_error },
    });
  });

  it("Credit 回传的商户单号不匹配时，发放结果仍待确认", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error_msg: "",
      data: { trade_no: "123456789", out_trade_no: "hb_other" },
    })));

    const result = await distributeLdc(bindings, {
      userId: 2,
      username: "alice",
      amountCents: 100,
      outTradeNo: "hb_expected",
      remark: "test",
    });
    expect(result).toMatchObject({ status: "uncertain", errorCode: "invalid_response" });
  });

  it("原生 fetch 走 Credit /lpay/distribute 成功发放，防重定向跟随，且不泄露 remaining_cents", async () => {
    const [owner, alice, redirectUser] = await Promise.all([
      loginAs(1), loginAs(2, 2, "alice"), loginAs(3, 2, "redirect-user"),
    ]);
    const camp = await createLdc(owner, {
      slug: "ldc-native", title: "原生拼手气", type: "direct",
      ldc_split_mode: "random", ldc_total_cents: 1000, ldc_count: 2,
    });

    // Public list & detail never leak remaining_cents or slot amounts
    const pubList = await (await send("/api/campaigns")).text();
    const pubDetail = await (await send("/api/campaigns/" + camp.slug)).text();
    expect(JSON.parse(pubList)).toEqual({
      campaigns: [{
        slug: "ldc-native", title: "原生拼手气", type: "direct", reward_type: "ldc", style: "pool",
        status: "active", min_trust_level: 0, starts_at: null, ends_at: null, closed_at: null,
        total: 2, remaining: 2, created_at: expect.any(Number),
        ldc: {
          split_mode: "random", total_cents: 1000, unit_cents: null,
          hold_minutes: 10, held_count: 0, next_release_at: null,
        },
      }],
    });
    expect(pubList).not.toContain("remaining_cents");
    expect(pubDetail).not.toContain("remaining_cents");

    // Native fetch through outboundService -> test/oauth-upstream.js
    const wonRes = await claim(camp.slug, alice, {});
    expect(wonRes.status).toBe(200);
    const won = await wonRes.json<{ prize: PublicLdcClaim; already: boolean }>();
    expect(won.already).toBe(false);
    expect(won.prize).toMatchObject({
      id: expect.any(Number),
      reward_type: "ldc",
      payout_status: "paid",
      out_trade_no: expect.stringMatching(/^hb_\d+_2_[0-9a-f]{8}$/),
      trade_no: expect.stringMatching(/^LDC_hb_\d+_2_[0-9a-f]{8}$/),
      payout_error: null,
      payout_error_code: null,
      claimed_at: expect.any(Number),
      paid_at: expect.any(Number),
    });
    expect(won.prize.amount_cents).not.toBeNull();
    expect(won.prize.content).toBe(formatLdcCents(won.prize.amount_cents!) + " LDC");

    // Repeating claim returns already: true without calling Credit again
    const again = await claim(camp.slug, alice, {});
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ prize: won.prize, already: true });

    // redirect: "manual" rejects 307 redirect as failed (never follows to SHOULD_NOT_FOLLOW)
    const redirRes = await claim(camp.slug, redirectUser, {});
    expect(redirRes.status).toBe(200);
    const redir = await redirRes.json<{ prize: PublicLdcClaim; already: boolean }>();
    expect(redir.already).toBe(false);
    expect(redir.prize.payout_status).toBe("failed");
    expect(redir.prize.payout_error_code).toBe("upstream_rejected");
    expect(redir.prize.trade_no).toBeNull();
    // Unpaid failed claims mask public amount_cents/content; admin/DB retains exact slot amount summing to 1000
    expect(redir.prize.amount_cents).toBeNull();
    expect(redir.prize.content).toBeNull();
    const redirDbCents = await env.DB.prepare("SELECT ldc_amount_cents FROM claims WHERE id = ?")
      .bind(redir.prize.id).first<number>("ldc_amount_cents");
    expect(redirDbCents! + won.prize.amount_cents!).toBe(1000);

    // /api/my/claims returns LDC claims properly
    const mine = await (await send("/api/my/claims", { cookie: alice })).json<{ claims: Array<PublicLdcClaim & { campaign_slug: string; campaign_title: string }> }>();
    expect(mine.claims).toEqual([{
      campaign_slug: camp.slug,
      campaign_title: "原生拼手气",
      ...won.prize,
    }]);
  });

  it("支持 riddle 与 cdk 门槛的 LDC 红包，且向 Credit 发送精确 JSON 与 UTF-8 Basic Auth", async () => {
    const [owner, u1, u2] = await Promise.all([loginAs(1), loginAs(2), loginAs(3)]);
    const riddleCamp = await createLdc(owner, {
      slug: "ldc-riddle", title: "谜题红包", type: "riddle",
      question: "暗号？", answers: ["芝麻开门"],
      ldc_split_mode: "fixed", ldc_total_cents: 250, ldc_count: 2,
    });
    const cdkCamp = await createLdc(owner, {
      slug: "ldc-cdk", title: "CDK 红包", type: "cdk",
      ldc_split_mode: "fixed", ldc_total_cents: 125, ldc_count: 1,
    });
    const { codes: [code] } = await (await admin(owner, "/" + cdkCamp.id + "/cdks", "POST", { count: 1 })).json<{ codes: string[] }>();

    const seen: Array<{ url: string; auth: string | null; contentType: string | null; redirect?: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({
        url: String(input),
        auth: headers.get("Authorization"),
        contentType: headers.get("Content-Type"),
        redirect: init?.redirect,
        body,
      });
      return Response.json({ code: 1, data: { trade_no: "T_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));

    const utf8Overrides = {
      LDC_CLIENT_ID: "商户id",
      LDC_CLIENT_SECRET: "秘钥#123",
      LDC_API_BASE: "https://credit.example.test///",
    };

    await expectError(await claim(riddleCamp.slug, u1, { answer: "错误" }, undefined, utf8Overrides), 400, "wrong_answer");
    const r1 = await claim(riddleCamp.slug, u1, { answer: "芝麻开门" }, undefined, utf8Overrides);
    expect(r1.status).toBe(200);
    const r2 = await claim(cdkCamp.slug, u2, { code }, undefined, utf8Overrides);
    expect(r2.status).toBe(200);

    expect(seen).toHaveLength(2);
    const expectedAuth = "Basic " + btoa(
      Array.from(new TextEncoder().encode("商户id:秘钥#123"), (b) => String.fromCharCode(b)).join(""),
    );
    expect(seen[0]).toMatchObject({
      url: "https://credit.example.test/lpay/distribute",
      auth: expectedAuth,
      contentType: "application/json",
      redirect: "manual",
      body: { user_id: 2, username: "user2", amount: 1.25, remark: "红包：谜题红包" },
    });
    expect(typeof seen[0].body.amount).toBe("number");
    expect(seen[1].body).toMatchObject({ user_id: 3, username: "user3", amount: 1.25, remark: "红包：CDK 红包" });
  });

  it("未配置 LDC 凭证时返回 503 ldc_unconfigured 且不占用名额", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const unconfigured = { LDC_CLIENT_ID: undefined, LDC_CLIENT_SECRET: undefined };
    const camp = await createLdc(owner, { slug: "ldc-no-creds" }, unconfigured);

    const listRes = await admin(owner, "", "GET", undefined, unconfigured);
    expect(await listRes.json()).toMatchObject({ ldc_configured: false });

    await expectError(await claim(camp.slug, user, {}, undefined, unconfigured), 503, "ldc_unconfigured");
    expect(await countClaims(camp.id)).toBe(0);

    const detail = await (await send("/api/campaigns/" + camp.slug)).json<{ campaign: { remaining: number } }>();
    expect(detail.campaign.remaining).toBe(5);
  });

  it("同用户并发与多用户并发抢红包无双发，beforeClaimWrite 关闭/撤回不占用名额", async () => {
    const owner = await loginAs(1);
    const users = await Promise.all(Array.from({ length: 10 }, (_, i) => loginAs(i + 2)));
    const camp = await createLdc(owner, {
      slug: "ldc-race", ldc_split_mode: "random", ldc_total_cents: 1000, ldc_count: 4,
    });

    let apiCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      apiCalls++;
      const body = JSON.parse(String(init?.body)) as { out_trade_no: string };
      return Response.json({ code: 1, data: { trade_no: "TR_" + apiCalls, out_trade_no: body.out_trade_no } });
    }));

    // Same user 8x concurrent -> 1 slot, 1 Credit API call
    const sameUserResponses = await Promise.all(Array.from({ length: 8 }, () => claim(camp.slug, users[0], {})));
    expect(sameUserResponses.every((r) => r.status === 200)).toBe(true);
    const sameUserPayloads = await Promise.all(sameUserResponses.map((r) => r.json<{ prize: PublicLdcClaim; already: boolean }>()));
    expect(sameUserPayloads.filter((p) => !p.already)).toHaveLength(1);
    expect(apiCalls).toBe(1);

    // Remaining 9 users race for remaining 3 slots -> exact 3 wins, 6 sold_out
    const restResponses = await Promise.all(users.slice(1).map((c) => claim(camp.slug, c, {})));
    const wins = restResponses.filter((r) => r.status === 200);
    const soldOuts = restResponses.filter((r) => r.status !== 200);
    expect(wins).toHaveLength(3);
    expect(soldOuts).toHaveLength(6);
    for (const res of soldOuts) await expectError(res, 410, "sold_out");
    expect(apiCalls).toBe(4);
    expect(await countClaims(camp.id)).toBe(4);

    // Exact sum of paid amounts === 1000 cents
    const adminDetail = await (await admin(owner, "/" + camp.id)).json<{
      campaign: { stats: { claims: number; ldc: { total_cents: number; paid_cents: number; paid_count: number; unclaimed_cents: number } } };
    }>();
    expect(adminDetail.campaign.stats.ldc).toMatchObject({
      total_cents: 1000, paid_cents: 1000, paid_count: 4, unclaimed_cents: 0,
    });

    // beforeClaimWrite race: manual close right before INSERT INTO claims -> 403 ended, 0 claims, 0 API calls
    const camp2 = await createLdc(owner, { slug: "ldc-before-close", ldc_total_cents: 200, ldc_count: 2 });
    const beforeCalls = apiCalls;
    const db = beforeClaimWrite(async () => {
      const closed = await admin(owner, "/" + camp2.id + "/close", "POST");
      expect(closed.status).toBe(200);
    });
    await expectError(await claim(camp2.slug, users[0], {}, undefined, { DB: db }), 403, "ended");
    expect(await countClaims(camp2.id)).toBe(0);
    expect(apiCalls).toBe(beforeCalls);
  });

  it("明确失败支持 10 秒冷却重试、复用同一 out_trade_no，且用户名不匹配在重新登录后（即使活动已结束）可重试成功", async () => {
    const [owner, userA, userB, userC] = await Promise.all([
      loginAs(1), loginAs(2, 2, "old_alice"), loginAs(3, 2, "bob"), loginAs(4, 2, "carol"),
    ]);
    const camp = await createLdc(owner, {
      slug: "ldc-retry", ldc_split_mode: "fixed", ldc_total_cents: 300, ldc_count: 3,
    });

    const sentPayloads: Array<Record<string, unknown>> = [];
    const upstream = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentPayloads.push(body);
      if (body.username === "old_alice") {
        return Response.json({ error_msg: "用户名与用户 ID 不匹配", data: null }, { status: 200 });
      }
      if (body.username === "bob") {
        return Response.json({ code: -1, msg: "商户余额不足" }, { status: 200 });
      }
      if (body.username === "carol") {
        return new Response("<html><body>Cloudflare 403 Forbidden</body></html>", { status: 403 });
      }
      return Response.json({ code: 1, data: { trade_no: "PAID_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    });
    vi.stubGlobal("fetch", upstream);

    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    // 1. username_mismatch (error_msg envelope)
    const cA = await (await claim(camp.slug, userA, {})).json<{ prize: PublicLdcClaim; already: boolean }>();
    expect(cA.prize.payout_status).toBe("failed");
    expect(cA.prize.payout_error_code).toBe("username_mismatch");
    expect(cA.prize.payout_error).toContain("重新登录");

    // 2. insufficient_balance (code: -1 envelope)
    const cB = await (await claim(camp.slug, userB, {})).json<{ prize: PublicLdcClaim }>();
    expect(cB.prize.payout_status).toBe("failed");
    expect(cB.prize.payout_error_code).toBe("insufficient_balance");

    // 3. Non-JSON HTML 403 -> auth_failed; public payout_error NEVER leaks raw HTML, admin sees sanitized diagnostic
    const cC = await (await claim(camp.slug, userC, {})).json<{ prize: PublicLdcClaim }>();
    expect(cC.prize.payout_status).toBe("failed");
    expect(cC.prize.payout_error_code).toBe("auth_failed");
    expect(cC.prize.payout_error).not.toContain("<html");
    const adminClaims = await (await admin(owner, "/" + camp.id + "/claims")).json<{
      claims: Array<{ id: number; payout_error: string | null; payout_error_code: string | null }>;
    }>();
    expect(adminClaims.claims.find((x) => x.id === cC.prize.id)?.payout_error).toContain("Cloudflare 403 Forbidden");

    // Immediate user retry -> 429 rate_limited with Retry-After
    const tooSoon = await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: userA });
    const rateData = await expectError(tooSoon, 429, "rate_limited");
    expect(rateData.retry_after).toBeGreaterThanOrEqual(1);
    expect(rateData.retry_after).toBeLessThanOrEqual(10);
    expect(tooSoon.headers.get("Retry-After")).toBe(String(rateData.retry_after));

    // Close the campaign manually; user A re-logins to refresh username -> users.username becomes 'new_alice'
    expect((await admin(owner, "/" + camp.id + "/close", "POST")).status).toBe(200);
    const refreshedCookieA = await loginAs(2, 2, "new_alice");

    // Advance past 10s cooldown -> retry works EVEN AFTER campaign is closed!
    now += 11_000;
    // Unconfigured credentials reject with 503 without altering failed state
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", {
        method: "POST", cookie: refreshedCookieA, overrides: { LDC_CLIENT_ID: undefined },
      }),
      503, "ldc_unconfigured",
    );

    const retried = await send("/api/campaigns/" + camp.slug + "/retry-payout", {
      method: "POST", cookie: refreshedCookieA,
    });
    expect(retried.status).toBe(200);
    const retriedBody = await retried.json<{ prize: PublicLdcClaim; already_paid: boolean }>();
    expect(retriedBody.already_paid).toBe(false);
    expect(retriedBody.prize.payout_status).toBe("paid");
    expect(retriedBody.prize.out_trade_no).toBe(cA.prize.out_trade_no);
    expect(retriedBody.prize.trade_no).toBe("PAID_" + cA.prize.out_trade_no);

    // Verify exact same out_trade_no reused and fresh username sent!
    const lastSent = sentPayloads[sentPayloads.length - 1];
    expect(lastSent.username).toBe("new_alice");
    expect(lastSent.out_trade_no).toBe(cA.prize.out_trade_no);

    // Retrying again after paid returns already_paid: true with zero new upstream calls
    const callCountBefore = upstream.mock.calls.length;
    const repeatPaid = await send("/api/campaigns/" + camp.slug + "/retry-payout", {
      method: "POST", cookie: refreshedCookieA,
    });
    expect(repeatPaid.status).toBe(200);
    expect(await repeatPaid.json()).toEqual({ prize: retriedBody.prize, already_paid: true });
    expect(upstream.mock.calls.length).toBe(callCountBefore);

    clock.mockRestore();
  });

  it("5xx、超时与异常响应进入 uncertain：阻止用户重试，支持管理员强制重试、标记已到账和取消", async () => {
    const [owner, u1, u2, u3, u4] = await Promise.all([1, 2, 3, 4, 5].map((id) => loginAs(id)));
    const camp = await createLdc(owner, {
      slug: "ldc-uncertain", ldc_split_mode: "fixed", ldc_total_cents: 400, ldc_count: 4,
    });

    const tradeNos: string[] = [];
    const upstream = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { username: string; out_trade_no: string };
      tradeNos.push(body.out_trade_no);
      if (body.username === "user2" && tradeNos.filter((t) => t === body.out_trade_no).length === 1) {
        return new Response("Bad Gateway", { status: 502 });
      }
      if (body.username === "user3") {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (body.username === "user4") {
        return Response.json({ code: 1, data: {} }); // missing trade_no -> invalid_response
      }
      if (body.username === "user5") {
        return new Response("not-json-body", { status: 200 });
      }
      return Response.json({ code: 1, data: { trade_no: "FORCE_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    });
    vi.stubGlobal("fetch", upstream);

    const p1 = (await (await claim(camp.slug, u1, {})).json<{ prize: PublicLdcClaim }>()).prize;
    const p2 = (await (await claim(camp.slug, u2, {})).json<{ prize: PublicLdcClaim }>()).prize;
    const p3 = (await (await claim(camp.slug, u3, {})).json<{ prize: PublicLdcClaim }>()).prize;
    const p4 = (await (await claim(camp.slug, u4, {})).json<{ prize: PublicLdcClaim }>()).prize;

    expect(p1).toMatchObject({ payout_status: "uncertain", payout_error_code: "upstream_5xx" });
    expect(p2).toMatchObject({ payout_status: "uncertain", payout_error_code: "network_uncertain" });
    expect(p3).toMatchObject({ payout_status: "uncertain", payout_error_code: "invalid_response" });
    expect(p4).toMatchObject({ payout_status: "uncertain", payout_error_code: "invalid_response" });

    // User retry blocked on uncertain
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "payout_uncertain",
    );

    // Admin retry without force blocked on uncertain
    await expectError(
      await send("/api/admin/claims/" + p1.id + "/retry-payout", { method: "POST", cookie: owner, body: {} }),
      409, "payout_uncertain",
    );

    // Admin force retry succeeds reusing exact same out_trade_no
    const forced = await send("/api/admin/claims/" + p1.id + "/retry-payout", {
      method: "POST", cookie: owner, body: { force: true },
    });
    expect(forced.status).toBe(200);
    expect(await forced.json()).toMatchObject({
      already_paid: false,
      claim: { id: p1.id, payout_status: "paid", out_trade_no: p1.out_trade_no, trade_no: "FORCE_" + p1.out_trade_no, payout_attempts: 2 },
    });

    // Admin mark_paid on p2
    const marked = await send("/api/admin/claims/" + p2.id + "/resolve", {
      method: "POST", cookie: owner, body: { action: "mark_paid", trade_no: "MANUAL-999" },
    });
    expect(marked.status).toBe(200);
    expect(await marked.json()).toMatchObject({
      claim: { id: p2.id, payout_status: "paid", trade_no: "MANUAL-999", payout_error: null, payout_error_code: null },
    });
    await expectError(
      await send("/api/admin/claims/" + p2.id + "/resolve", { method: "POST", cookie: owner, body: { action: "cancel" } }),
      409, "already_paid",
    );

    // Admin cancel on p3 BEFORE close; then close; then cancel on p4 AFTER close updates reclaimed_cents!
    const cancelled3 = await send("/api/admin/claims/" + p3.id + "/resolve", {
      method: "POST", cookie: owner, body: { action: "cancel" },
    });
    expect(cancelled3.status).toBe(200);
    expect(await cancelled3.json()).toMatchObject({ claim: { id: p3.id, payout_status: "cancelled" } });
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: u3 }),
      409, "payout_cancelled",
    );
    await expectError(
      await send("/api/admin/claims/" + p3.id + "/retry-payout", { method: "POST", cookie: owner, body: { force: true } }),
      409, "payout_cancelled",
    );

    // Close campaign now: 0 unclaimed slots + 1 cancelled (100 cents) -> reclaimed_cents = 100
    const closed1 = await (await admin(owner, "/" + camp.id + "/close", "POST")).json<{
      reclaimed_cents: number; already_closed: boolean; campaign: { close_reason: string };
    }>();
    expect(closed1).toMatchObject({ reclaimed_cents: 100, already_closed: false, campaign: { close_reason: "manual" } });

    // Cancel p4 AFTER close -> reclaimed_cents atomically becomes 200
    const cancelled4 = await send("/api/admin/claims/" + p4.id + "/resolve", {
      method: "POST", cookie: owner, body: { action: "cancel" },
    });
    expect(cancelled4.status).toBe(200);
    const afterStats = await (await admin(owner, "/" + camp.id)).json<{
      campaign: { stats: { ldc: Record<string, number> } };
    }>();
    const s = afterStats.campaign.stats.ldc;
    expect(s).toEqual({
      total_cents: 400,
      paid_cents: 200, paid_count: 2,
      pending_cents: 0, pending_count: 0,
      failed_cents: 0, failed_count: 0,
      uncertain_cents: 0, uncertain_count: 0,
      cancelled_cents: 200, cancelled_count: 2,
      unclaimed_cents: 0,
      reclaimed_cents: 200,
    });
    expect(s.paid_cents + s.pending_cents + s.failed_cents + s.uncertain_cents + s.cancelled_cents + s.unclaimed_cents)
      .toBe(s.total_cents);

    // Active pending (< 60s) -> 409 payout_in_progress; stale pending (>= 60s) -> transitions to uncertain
    const pendingCamp = await createLdc(owner, { slug: "ldc-pending-state", ldc_total_cents: 100, ldc_count: 1 });
    const slotRow = await env.DB.prepare("SELECT id FROM ldc_slots WHERE campaign_id = ?").bind(pendingCamp.id).first<{ id: number }>();
    const now = Date.now();
    const pendingClaimId = await env.DB.prepare(`
      INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
      VALUES (?, 2, NULL, ?, ?, 100, 'pending', 'hb_pending_check_1', 1, ?) RETURNING id
    `).bind(pendingCamp.id, slotRow!.id, now - 10_000, now - 10_000).first<number>("id");

    await expectError(
      await send("/api/campaigns/" + pendingCamp.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "payout_in_progress",
    );
    await expectError(
      await send("/api/admin/claims/" + pendingClaimId + "/resolve", { method: "POST", cookie: owner, body: { action: "cancel" } }),
      409, "payout_in_progress",
    );

    // Make pending stale (>= 60s) -> user retry marks it uncertain instead of auto-repaying
    await env.DB.prepare("UPDATE claims SET payout_started_at = ? WHERE id = ?").bind(now - 65_000, pendingClaimId).run();
    await expectError(
      await send("/api/campaigns/" + pendingCamp.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "payout_uncertain",
    );
    const staleRow = await env.DB.prepare("SELECT payout_status, payout_error_code FROM claims WHERE id = ?").bind(pendingClaimId).first();
    expect(staleRow).toEqual({ payout_status: "uncertain", payout_error_code: "payout_timeout" });
  });
});

describe("Cron 到期结算、手动收回与配置锁定保护", () => {
  it("scheduled() 结算已到期公开 LDC 活动、将超时 pending 置为 uncertain，保持账目不变量", async () => {
    const [owner, u1, u2, u3, u4, u5] = await Promise.all([1, 2, 3, 4, 5, 6].map((id) => loginAs(id)));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    const expiring = await createLdc(owner, {
      slug: "ldc-expiring", ldc_split_mode: "fixed", ldc_total_cents: 700, ldc_count: 7,
      ends_at: now + 60_000, published: true,
    });
    const draftExpiring = await createLdc(owner, {
      slug: "ldc-draft-exp", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1,
      ends_at: now + 60_000, published: false,
    });
    const futureCamp = await createLdc(owner, {
      slug: "ldc-future-exp", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1,
      ends_at: now + 600_000, published: true,
    });

    const slots = (await env.DB.prepare("SELECT id FROM ldc_slots WHERE campaign_id = ? ORDER BY seq")
      .bind(expiring.id).all<{ id: number }>()).results;
    // Seed 5 claims across statuses: paid, failed, cancelled, stale pending, fresh pending (2 slots unclaimed)
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, ldc_trade_no, payout_attempts, payout_started_at, paid_at)
        VALUES (?1, 2, NULL, ?2, ?3, 100, 'paid', 'hb_cron_1', 'T_1', 1, ?3, ?3)
      `).bind(expiring.id, slots[0].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error_code, payout_attempts, payout_started_at)
        VALUES (?1, 3, NULL, ?2, ?3, 100, 'failed', 'hb_cron_2', 'insufficient_balance', 1, ?3)
      `).bind(expiring.id, slots[1].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
        VALUES (?1, 4, NULL, ?2, ?3, 100, 'cancelled', 'hb_cron_3', 1, ?3)
      `).bind(expiring.id, slots[2].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
        VALUES (?1, 5, NULL, ?2, ?3, 100, 'pending', 'hb_cron_4', 1, ?3)
      `).bind(expiring.id, slots[3].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
        VALUES (?1, 6, NULL, ?2, ?3, 100, 'pending', 'hb_cron_5', 1, ?4)
      `).bind(expiring.id, slots[4].id, now, now + 50_000),
    ]);
    // Silence unused variable warnings for cookies
    void [u1, u2, u3, u4, u5];

    // Advance past ends_at (+70s): slot[3] pending is 70s old (stale), slot[4] pending is 20s old (fresh)
    now += 70_000;
    await runScheduled();

    const expDetail = await (await admin(owner, "/" + expiring.id)).json<{
      campaign: { status: string; closed_at: number | null; close_reason: string | null; stats: { ldc: Record<string, number> } };
    }>();
    expect(expDetail.campaign.status).toBe("ended");
    expect(expDetail.campaign.closed_at).toBe(now);
    expect(expDetail.campaign.close_reason).toBe("expired");
    expect(expDetail.campaign.stats.ldc).toEqual({
      total_cents: 700,
      paid_cents: 100, paid_count: 1,
      pending_cents: 100, pending_count: 1, // fresh pending intact
      failed_cents: 100, failed_count: 1, // failed intact for winner retry
      uncertain_cents: 100, uncertain_count: 1, // stale pending -> uncertain
      cancelled_cents: 100, cancelled_count: 1,
      unclaimed_cents: 200,
      reclaimed_cents: 300, // 200 unclaimed + 100 cancelled
    });

    const stale = await env.DB.prepare("SELECT payout_status, payout_error_code FROM claims WHERE out_trade_no = 'hb_cron_4'").first();
    expect(stale).toEqual({ payout_status: "uncertain", payout_error_code: "payout_timeout" });

    // Unpublished draft and non-expired remain open
    const draftDetail = await (await admin(owner, "/" + draftExpiring.id)).json<{ campaign: { closed_at: number | null } }>();
    const futureDetail = await (await admin(owner, "/" + futureCamp.id)).json<{ campaign: { closed_at: number | null } }>();
    expect(draftDetail.campaign.closed_at).toBeNull();
    expect(futureDetail.campaign.closed_at).toBeNull();

    // Re-running scheduled() is idempotent
    now += 10_000;
    await runScheduled();
    const expAfter = await (await admin(owner, "/" + expiring.id)).json<{ campaign: { closed_at: number | null; stats: { ldc: { reclaimed_cents: number } } } }>();
    expect(expAfter.campaign.closed_at).toBe(now - 10_000);
    expect(expAfter.campaign.stats.ldc.reclaimed_cents).toBe(300);

    clock.mockRestore();
  });

  it("手动 close 幂等、拒绝奖品池，关闭后禁止改时间/配置/重新发布", async () => {
    const owner = await loginAs(1);
    const prizeCamp = await create(owner, { slug: "close-prize" }, ["p1"]);
    await expectError(await admin(owner, "/" + prizeCamp.id + "/close", "POST"), 400, "wrong_reward_type");

    const ldcCamp = await createLdc(owner, {
      slug: "close-ldc", ldc_split_mode: "fixed", ldc_total_cents: 300, ldc_count: 3,
    });

    const firstClose = await admin(owner, "/" + ldcCamp.id + "/close", "POST");
    expect(firstClose.status).toBe(200);
    const closedBody = await firstClose.json<{
      campaign: { status: string; closed_at: number; close_reason: string };
      reclaimed_cents: number;
      already_closed: boolean;
    }>();
    expect(closedBody).toMatchObject({
      reclaimed_cents: 300,
      already_closed: false,
      campaign: { status: "ended", close_reason: "manual" },
    });

    // Idempotent second close
    const secondClose = await admin(owner, "/" + ldcCamp.id + "/close", "POST");
    expect(secondClose.status).toBe(200);
    expect(await secondClose.json()).toMatchObject({
      reclaimed_cents: 300,
      already_closed: true,
      campaign: { closed_at: closedBody.campaign.closed_at },
    });

    // Closed guards on PATCH
    await expectError(await admin(owner, "/" + ldcCamp.id, "PATCH", { ends_at: Date.now() + 99_999 }), 409, "campaign_closed");
    await expectError(await admin(owner, "/" + ldcCamp.id, "PATCH", { starts_at: Date.now() - 1000 }), 409, "campaign_closed");
    await expectError(await admin(owner, "/" + ldcCamp.id, "PATCH", { ldc_total_cents: 600 }), 409, "campaign_closed");
    // Unpublishing & editing title are allowed; re-publishing is blocked
    expect((await admin(owner, "/" + ldcCamp.id, "PATCH", { title: "新标题", published: false })).status).toBe(200);
    await expectError(await admin(owner, "/" + ldcCamp.id, "PATCH", { published: true }), 409, "campaign_closed");
  });

  it("LDC 创建 slug 冲突不留孤儿 slot；0 领取可改配置/删除，有领取触发 ldc_config_locked 与 ldc_has_claims（含并发竞态）", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const camp = await createLdc(owner, {
      slug: "ldc-guard", ldc_split_mode: "fixed", ldc_total_cents: 400, ldc_count: 4,
    });

    // Prizes endpoints reject LDC campaign
    await expectError(await admin(owner, "/" + camp.id + "/prizes"), 400, "wrong_reward_type");
    await expectError(await admin(owner, "/" + camp.id + "/prizes", "POST", { contents: ["x"] }), 400, "wrong_reward_type");
    // Immutable reward_type & validation
    await expectError(await admin(owner, "/" + camp.id, "PATCH", { reward_type: "prize" }), 400, "reward_type_immutable");
    await expectError(await admin(owner, "", "POST", {
      title: "bad-fixed", type: "direct", reward_type: "ldc", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 3,
    }), 400, "invalid_input");

    // Slug collision during creation leaves 0 orphan ldc_slots
    const slotsBeforeCollision = await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_slots").first<number>("n");
    await expectError(await admin(owner, "", "POST", {
      slug: "ldc-guard", title: "冲突红包", type: "direct", reward_type: "ldc",
      ldc_split_mode: "random", ldc_total_cents: 500, ldc_count: 5,
    }), 409, "slug_taken");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_slots").first<number>("n")).toBe(slotsBeforeCollision);

    // 0-claim LDC edit regenerates ldc_slots atomically
    const edited = await admin(owner, "/" + camp.id, "PATCH", {
      ldc_split_mode: "random", ldc_total_cents: 600, ldc_count: 3,
    });
    expect(edited.status).toBe(200);
    const slotsAfterEdit = (await env.DB.prepare("SELECT seq, amount_cents FROM ldc_slots WHERE campaign_id = ? ORDER BY seq")
      .bind(camp.id).all<{ seq: number; amount_cents: number }>()).results;
    expect(slotsAfterEdit).toHaveLength(3);
    expect(slotsAfterEdit.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(slotsAfterEdit.reduce((a, b) => a + b.amount_cents, 0)).toBe(600);

    // Slug collision during LDC PATCH rolls back slot regeneration cleanly
    await createLdc(owner, { slug: "ldc-other", ldc_total_cents: 100, ldc_count: 1 });
    await expectError(await admin(owner, "/" + camp.id, "PATCH", {
      slug: "ldc-other", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2,
    }), 409, "slug_taken");
    const slotsAfterFailedPatch = (await env.DB.prepare("SELECT seq, amount_cents FROM ldc_slots WHERE campaign_id = ? ORDER BY seq")
      .bind(camp.id).all<{ seq: number; amount_cents: number }>()).results;
    expect(slotsAfterFailedPatch).toEqual(slotsAfterEdit);

    // 0-claim LDC campaign can be deleted cleanly including ldc_slots
    const disposable = await createLdc(owner, { slug: "ldc-delete-ok", ldc_total_cents: 200, ldc_count: 2 });
    expect((await admin(owner, "/" + disposable.id, "DELETE")).status).toBe(204);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_slots WHERE campaign_id = ?").bind(disposable.id).first<number>("n")).toBe(0);

    // Concurrent race during PATCH: a claim lands right before db.batch() executes!
    let injectedClaim = false;
    const racingPatchDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedClaim) {
              injectedClaim = true;
              const s = await env.DB.prepare("SELECT id, amount_cents FROM ldc_slots WHERE campaign_id = ? ORDER BY seq LIMIT 1")
                .bind(camp.id).first<{ id: number; amount_cents: number }>();
              await env.DB.prepare(`
                INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
                VALUES (?, 2, NULL, ?, ?, ?, 'paid', 'hb_race_inject', 1, ?)
              `).bind(camp.id, s!.id, Date.now(), s!.amount_cents, Date.now()).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    void user;
    await expectError(
      await admin(owner, "/" + camp.id, "PATCH", { ldc_total_cents: 900, ldc_count: 3 }, { DB: racingPatchDb }),
      409, "ldc_config_locked",
    );
    // Original ldc_slots must still be intact!
    expect((await env.DB.prepare("SELECT seq, amount_cents FROM ldc_slots WHERE campaign_id = ? ORDER BY seq")
      .bind(camp.id).all<{ seq: number; amount_cents: number }>()).results).toEqual(slotsAfterEdit);

    // Non-LDC fields can still be patched after claims exist
    expect((await admin(owner, "/" + camp.id, "PATCH", { title: "已领取仍可改标题" })).status).toBe(200);

    // Claimed LDC campaign cannot be deleted -> 409 ldc_has_claims, all rows intact
    await expectError(await admin(owner, "/" + camp.id, "DELETE"), 409, "ldc_has_claims");
    expect(await countClaims(camp.id)).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_slots WHERE campaign_id = ?").bind(camp.id).first<number>("n")).toBe(3);

    // Concurrent race during DELETE on a 0-claim LDC campaign: claim arrives right before DELETE db.batch()
    const raceDelCamp = await createLdc(owner, { slug: "ldc-del-race", ldc_total_cents: 200, ldc_count: 2 });
    let injectedDelClaim = false;
    const racingDeleteDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedDelClaim) {
              injectedDelClaim = true;
              const s = await env.DB.prepare("SELECT id, amount_cents FROM ldc_slots WHERE campaign_id = ? ORDER BY seq LIMIT 1")
                .bind(raceDelCamp.id).first<{ id: number; amount_cents: number }>();
              await env.DB.prepare(`
                INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
                VALUES (?, 2, NULL, ?, ?, ?, 'paid', 'hb_del_race_1', 1, ?)
              `).bind(raceDelCamp.id, s!.id, Date.now(), s!.amount_cents, Date.now()).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expectError(
      await admin(owner, "/" + raceDelCamp.id, "DELETE", undefined, { DB: racingDeleteDb }),
      409, "ldc_has_claims",
    );
    expect(await countClaims(raceDelCamp.id)).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_slots WHERE campaign_id = ?").bind(raceDelCamp.id).first<number>("n")).toBe(2);

    // Admin claim retry/resolve rejects prize claims with 400 wrong_reward_type & checks auth
    const prizeCamp = await create(owner, { slug: "prize-no-retry" }, ["only-prize"]);
    const prizeClaim = await (await claim(prizeCamp.slug, user, { answer: "答案A" })).json<ClaimResponse>();
    await expectError(
      await send("/api/admin/claims/" + prizeClaim.prize.id + "/retry-payout", { method: "POST", cookie: owner, body: {} }),
      400, "wrong_reward_type",
    );
    await expectError(
      await send("/api/admin/claims/" + prizeClaim.prize.id + "/resolve", { method: "POST", cookie: owner, body: { action: "cancel" } }),
      400, "wrong_reward_type",
    );
    await expectError(
      await send("/api/campaigns/" + prizeCamp.slug + "/retry-payout", { method: "POST", cookie: user, body: {} }),
      404, "not_found",
    );
    await expectError(
      await send("/api/campaigns/" + prizeCamp.slug + "/retry-payout", { method: "POST" }),
      401, "login_required",
    );
  });
});

describe("direct 与 LDC 论坛卡片渲染", () => {
  it("渲染 direct 奖品卡片与随机/定额/已关闭 LDC 红包卡片", async () => {
    const owner = await loginAs(1);
    const directPrize = await create(owner, {
      slug: "card-direct-prize", title: "直接领福利", type: "direct", question: null, answers: [],
    }, ["p1"]);
    const randomLdc = await createLdc(owner, {
      slug: "card-ldc-random", title: "拼手气大红包", type: "direct",
      ldc_split_mode: "random", ldc_total_cents: 1234, ldc_count: 10,
    });
    const fixedLdc = await createLdc(owner, {
      slug: "card-ldc-fixed", title: "定额红包", type: "cdk",
      ldc_split_mode: "fixed", ldc_total_cents: 500, ldc_count: 5,
    });

    const directSvg = await (await send("/card/" + directPrize.slug + ".svg")).text();
    expect(directSvg).toContain("直接领取");
    expect(directSvg).toContain("点击去扭一个");

    const randomSvg = await (await send("/card/" + randomLdc.slug + ".svg")).text();
    expect(randomSvg).toContain("LDC 拼手气 · 12.34 LDC");
    expect(randomSvg).toContain("点击抢红包");
    expect(randomSvg).toContain("直接领取");

    const fixedSvg = await (await send("/card/" + fixedLdc.slug + ".svg")).text();
    expect(fixedSvg).toContain("LDC 定额 · 5.00 LDC");
    expect(fixedSvg).toContain("点击抢红包");
    expect(fixedSvg).toContain("CDK 兑换");

    // Close fixedLdc, bust cache, card renders ended state
    expect((await admin(owner, "/" + fixedLdc.id + "/close", "POST")).status).toBe(200);
    await caches.default.delete(new Request(origin + "/card/" + fixedLdc.slug + ".svg"));
    const closedSvg = await (await send("/card/" + fixedLdc.slug + ".svg")).text();
    expect(closedSvg).toContain("已结束");
    expect(closedSvg).toContain("点击查看活动");
  });
});

describe("统一运行时配置、站点品牌与便携特性", () => {
  it("/api/me 与 /api/config 返回默认站点配置与环境变量覆盖，空白值自动回退默认值", async () => {
    expect(await (await send("/api/me")).json()).toEqual({ user: null, site: defaultSite });
    expect(await (await send("/api/config")).json()).toEqual({ site: defaultSite });

    const wrongMethod = await send("/api/config", { method: "POST", body: {} });
    await expectError(wrongMethod, 405, "method_not_allowed");
    expect(wrongMethod.headers.get("Allow")).toBe("GET");

    const customOverrides = {
      SITE_NAME: "  示例社区 CDK 站  ",
      SITE_SUBTITLE: " 自定义副标题 ",
      SITE_FOOTER: "示例社区页脚",
      CARD_BRAND: " DEMO · CDK ",
    };
    const expectedCustom = {
      name: "示例社区 CDK 站",
      subtitle: "自定义副标题",
      footer: "示例社区页脚",
      card_brand: "DEMO · CDK",
    };
    expect(await (await send("/api/me", { overrides: customOverrides })).json()).toEqual({
      user: null,
      site: expectedCustom,
    });
    expect(await (await send("/api/config", { overrides: customOverrides })).json()).toEqual({
      site: expectedCustom,
    });

    const blankOverrides = {
      SITE_NAME: "   ",
      SITE_SUBTITLE: "",
      SITE_FOOTER: "\t\n",
      CARD_BRAND: " ",
    };
    expect(await (await send("/api/config", { overrides: blankOverrides })).json()).toEqual({
      site: defaultSite,
    });
  });

  it("论坛卡片与后台预览渲染默认或自定义 CARD_BRAND 并正确进行 XML 转义", async () => {
    const owner = await loginAs(1);
    const { slug } = await create(owner, { slug: "card-brand-default", title: "默认品牌" }, ["p1"]);
    const defaultSvg = await (await send("/card/" + slug + ".svg")).text();
    expect(defaultSvg).toContain(">LINUX DO · DROP</text>");

    const customBrand = 'ACME <"CDK"> & \'Lab\'';
    const escapedBrand = "ACME &lt;&quot;CDK&quot;&gt; &amp; &#39;Lab&#39;";
    const customCamp = await create(owner, { slug: "card-brand-custom", title: "自定义品牌" }, ["p1"]);
    const customSvg = await (await send("/card/" + customCamp.slug + ".svg", {
      overrides: { CARD_BRAND: customBrand },
    })).text();
    expect(customSvg).toContain(escapedBrand);
    expect(customSvg).not.toContain(customBrand);

    const previewSvg = await (await send("/api/admin/campaigns/" + customCamp.id + "/card.svg", {
      cookie: owner,
      overrides: { CARD_BRAND: customBrand },
    })).text();
    expect(previewSvg).toContain(escapedBrand);
    expect(previewSvg).not.toContain(customBrand);

    const directSvg = renderCard({
      slug: "direct-brand",
      title: "直接渲染",
      type: "direct",
      status: "active",
      total: 1,
      remaining: 1,
      starts_at: null,
      ends_at: null,
      brand: "A & <B>",
    }, Date.now());
    expect(directSvg).toContain("A &amp; &lt;B&gt;");
  });

  it("全局 caches 不可用时，/card/<slug>.svg 自动降级到 20s TTL 内存缓存且支持 HEAD", async () => {
    const [owner, user] = await Promise.all([loginAs(1), loginAs(2)]);
    const { slug } = await create(owner, { slug: "card-mem-fallback", title: "内存缓存测试" }, ["p1", "p2"]);
    const path = "/card/" + slug + ".svg";

    vi.stubGlobal("caches", undefined);
    let now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const first = await send(path + "?v=1");
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=20");
    const firstSvg = await first.text();
    expect(firstSvg).toContain("剩余 2/2 份");

    const head = await send(path + "?v=2", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");

    // Claim 1 prize; within 20s TTL cache still serves old SVG
    expect((await claim(slug, user, { answer: "答案 A" })).status).toBe(200);
    now += 10_000;
    const cached = await send(path + "?v=3");
    expect(await cached.text()).toBe(firstSvg);

    // After 20s TTL expires, fresh SVG reflects updated stock
    now += 10_001;
    const refreshed = await send(path);
    const refreshedSvg = await refreshed.text();
    expect(refreshedSvg).toContain("剩余 1/2 份");
    expect(refreshedSvg).not.toBe(firstSvg);

    // Non-existent slug still returns 404 cleanly without crashing
    await expectError(await send("/card/card-mem-missing.svg"), 404, "not_found");
  });

  it("ALLOW_HTTP=1 允许非本地明文 HTTP 与非 Secure Cookie，同时维持 HTTPS Secure 与 dev-login 限制", async () => {
    const lanHttp = "http://lan.example:8787";
    const lanHttps = "https://lan.example";

    // Default & ALLOW_HTTP=0 strictly redirect non-localhost HTTP to HTTPS
    const redirectDefault = await send("/api/me", { base: lanHttp });
    expect(redirectDefault.status).toBe(301);
    expect(redirectDefault.headers.get("Location")).toBe("https://lan.example:8787/api/me");
    const redirectZero = await send("/api/me", { base: lanHttp, overrides: { ALLOW_HTTP: "0" } });
    expect(redirectZero.status).toBe(301);

    // ALLOW_HTTP=1 serves plain HTTP directly without 301
    const allowHttp = { ALLOW_HTTP: "1" };
    const meHttp = await send("/api/me", { base: lanHttp, overrides: allowHttp });
    expect(meHttp.status).toBe(200);
    expect(await meHttp.json()).toEqual({ user: null, site: defaultSite });

    // OAuth login/callback/logout over plain HTTP omit Secure when ALLOW_HTTP=1
    const loginHttp = await send("/auth/login", { base: lanHttp, overrides: allowHttp });
    expect(loginHttp.status).toBe(302);
    const oauthCookie = setCookie(loginHttp, "cdk_oauth");
    expect(oauthCookie).not.toContain("Secure");
    const state = new URL(loginHttp.headers.get("Location")!).searchParams.get("state");

    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "tok" }))
      .mockResolvedValueOnce(Response.json({ id: 9, username: "lanuser", name: "LAN", trust_level: 2 })));
    const callbackHttp = await send("/auth/callback?code=ok&state=" + state, {
      base: lanHttp,
      cookie: oauthCookie.split(";")[0],
      overrides: allowHttp,
    });
    expect(callbackHttp.status).toBe(302);
    expect(setCookie(callbackHttp, "cdk_session")).not.toContain("Secure");
    expect(setCookie(callbackHttp, "cdk_oauth")).not.toContain("Secure");

    const logoutHttp = await send("/auth/logout", {
      base: lanHttp,
      method: "POST",
      cookie: setCookie(callbackHttp, "cdk_session").split(";")[0],
      overrides: allowHttp,
    });
    expect(logoutHttp.status).toBe(204);
    expect(setCookie(logoutHttp, "cdk_session")).not.toContain("Secure");
    expect(setCookie(logoutHttp, "cdk_oauth")).not.toContain("Secure");

    // HTTPS requests keep Secure even when ALLOW_HTTP=1
    const loginHttps = await send("/auth/login", { base: lanHttps, overrides: allowHttp });
    expect(loginHttps.status).toBe(302);
    expect(setCookie(loginHttps, "cdk_oauth")).toMatch(/; Secure$/);

    // dev-login remains strictly restricted to localhost even when ALLOW_HTTP=1
    await expectError(
      await send("/auth/dev-login", { base: lanHttp, overrides: { ...allowHttp, DEV_LOGIN: "1" } }),
      404,
      "not_found",
    );
  });
});

describe("LDC 未激活宽限期预留与自动释放", () => {
  it("支持默认 10 分钟、环境变量覆盖与活动级 ldc_hold_minutes 覆盖（含已有领取后仍可编辑）", async () => {
    const [owner, u1] = await Promise.all([loginAs(1), loginAs(2)]);
    const prizeCamp = await create(owner, { slug: "hold-prize-reject" });
    await expectError(
      await admin(owner, "/" + prizeCamp.id, "PATCH", { ldc_hold_minutes: 5 }),
      400, "invalid_input",
    );

    // Invalid per-campaign ldc_hold_minutes rejected
    for (const bad of [0, -1, 1441, 1.5, "10"]) {
      await expectError(await admin(owner, "", "POST", {
        slug: "bad-hold", title: "坏宽限", type: "direct", reward_type: "ldc",
        ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: bad,
      }), 400, "invalid_input");
    }

    // Default 10 min & env override (invalid env falls back to 10)
    const defaultCamp = await createLdc(owner, { slug: "hold-default", ldc_total_cents: 200, ldc_count: 2 });
    const listDefault = await (await admin(owner)).json<{
      default_ldc_hold_minutes: number;
      campaigns: Array<{ id: number; ldc_hold_minutes: number | null; ldc_effective_hold_minutes: number | null; ldc_held_count: number }>;
    }>();
    expect(listDefault.default_ldc_hold_minutes).toBe(10);
    expect(listDefault.campaigns.find((c) => c.id === defaultCamp.id)).toMatchObject({
      ldc_hold_minutes: null, ldc_effective_hold_minutes: 10, ldc_held_count: 0,
    });

    const listEnv = await (await admin(owner, "", "GET", undefined, { LDC_HOLD_GRACE_MINUTES: "25" })).json<{
      default_ldc_hold_minutes: number;
      campaigns: Array<{ id: number; ldc_effective_hold_minutes: number | null }>;
    }>();
    expect(listEnv.default_ldc_hold_minutes).toBe(25);
    expect(listEnv.campaigns.find((c) => c.id === defaultCamp.id)?.ldc_effective_hold_minutes).toBe(25);

    const listBadEnv = await (await admin(owner, "", "GET", undefined, { LDC_HOLD_GRACE_MINUTES: "9999" })).json<{
      default_ldc_hold_minutes: number;
    }>();
    expect(listBadEnv.default_ldc_hold_minutes).toBe(10);

    // Per-campaign override takes precedence over global env
    const customCamp = await createLdc(owner, {
      slug: "hold-custom", ldc_total_cents: 200, ldc_count: 2, ldc_hold_minutes: 5,
    }, { LDC_HOLD_GRACE_MINUTES: "30" });
    const pubDetail = await (await send("/api/campaigns/" + customCamp.slug, {
      overrides: { LDC_HOLD_GRACE_MINUTES: "30" },
    })).json<{ campaign: { ldc: { hold_minutes: number; held_count: number; next_release_at: number | null } } }>();
    expect(pubDetail.campaign.ldc).toMatchObject({ hold_minutes: 5, held_count: 0, next_release_at: null });

    // Claims exist -> ldc_total_cents is locked, but ldc_hold_minutes remains editable (including reset to null)
    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { out_trade_no: string };
      return Response.json({ code: 1, data: { trade_no: "T_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));
    expect((await claim(customCamp.slug, u1, {})).status).toBe(200);
    await expectError(await admin(owner, "/" + customCamp.id, "PATCH", { ldc_total_cents: 400 }), 409, "ldc_config_locked");

    const updatedHold = await admin(owner, "/" + customCamp.id, "PATCH", { ldc_hold_minutes: 15 });
    expect(updatedHold.status).toBe(200);
    expect(await updatedHold.json()).toMatchObject({
      default_ldc_hold_minutes: 10,
      campaign: { ldc_hold_minutes: 15, ldc_effective_hold_minutes: 15 },
    });

    const clearedHold = await admin(owner, "/" + customCamp.id, "PATCH", { ldc_hold_minutes: null });
    expect(clearedHold.status).toBe(200);
    expect(await clearedHold.json()).toMatchObject({
      campaign: { ldc_hold_minutes: null, ldc_effective_hold_minutes: 10 },
    });
  });

  it("未激活首次领取掩码金额并进入定时预留，重试不延长到期时间，激活后重试揭晓真实金额", async () => {
    const [owner, u1] = await Promise.all([loginAs(1), loginAs(2)]);
    let now = 1_750_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    const camp = await createLdc(owner, {
      slug: "hold-mask-reveal", ldc_split_mode: "random", ldc_total_cents: 500, ldc_count: 2, ldc_hold_minutes: 5,
    });

    let activated = false;
    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { out_trade_no: string };
      if (!activated) {
        return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
      }
      return Response.json({ code: 1, data: { trade_no: "PAID_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));

    const first = await (await claim(camp.slug, u1, {})).json<{ prize: PublicLdcClaim; already: boolean }>();
    const expectedExpiry = now + 5 * 60_000;
    expect(first.already).toBe(false);
    expect(first.prize).toMatchObject({
      reward_type: "ldc",
      payout_status: "failed",
      payout_error_code: "recipient_not_found",
      amount_cents: null,
      content: null,
      hold_expires_at: expectedExpiry,
    });

    // Public campaign detail, /api/my/claims, and repeat POST /claim all keep amount masked
    const detail = await (await send("/api/campaigns/" + camp.slug, { cookie: u1 })).json<{
      campaign: { remaining: number; ldc: { hold_minutes: number; held_count: number; next_release_at: number | null } };
      my_claim: PublicLdcClaim;
    }>();
    expect(detail.campaign.remaining).toBe(1);
    expect(detail.campaign.ldc).toMatchObject({ hold_minutes: 5, held_count: 1, next_release_at: expectedExpiry });
    expect(detail.my_claim).toMatchObject({ amount_cents: null, content: null, hold_expires_at: expectedExpiry });

    const mine = await (await send("/api/my/claims", { cookie: u1 })).json<{ claims: PublicLdcClaim[] }>();
    expect(mine.claims[0]).toMatchObject({ amount_cents: null, content: null, hold_expires_at: expectedExpiry });

    // Admin still sees real unmasked amount_cents AND hold_expires_at
    const adminClaims = await (await admin(owner, "/" + camp.id + "/claims")).json<{
      claims: Array<{ id: number; amount_cents: number; hold_expires_at: number | null }>;
    }>();
    expect(adminClaims.claims[0].amount_cents).toBeGreaterThan(0);
    expect(adminClaims.claims[0].hold_expires_at).toBe(expectedExpiry);
    const actualCents = adminClaims.claims[0].amount_cents;

    // Retry while still unactivated does NOT extend hold_expires_at
    now += 60_000;
    const retryStillFail = await (await send("/api/campaigns/" + camp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(retryStillFail.prize).toMatchObject({
      payout_status: "failed",
      payout_error_code: "recipient_not_found",
      amount_cents: null,
      content: null,
      hold_expires_at: expectedExpiry,
    });

    // Activate Credit & retry -> paid, unmasked amount, hold_expires_at cleared
    activated = true;
    now += 15_000;
    const retryPaid = await (await send("/api/campaigns/" + camp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim; already_paid: boolean }>();
    expect(retryPaid.already_paid).toBe(false);
    expect(retryPaid.prize).toMatchObject({
      payout_status: "paid",
      amount_cents: actualCents,
      content: formatLdcCents(actualCents) + " LDC",
      hold_expires_at: null,
      trade_no: "PAID_" + first.prize.out_trade_no,
    });

    // Pending claims also mask amount_cents on concurrent read
    const slot2 = await env.DB.prepare(
      "SELECT id FROM ldc_slots WHERE campaign_id = ? AND NOT EXISTS (SELECT 1 FROM claims cl WHERE cl.ldc_slot_id = ldc_slots.id)",
    ).bind(camp.id).first<{ id: number }>();
    const u2 = await loginAs(3);
    await env.DB.prepare(`
      INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at)
      VALUES (?, 3, NULL, ?, ?, ?, 'pending', 'hb_pending_mask_1', 1, ?)
    `).bind(camp.id, slot2!.id, now, 500 - actualCents, now).run();
    const pendingDetail = await (await send("/api/campaigns/" + camp.slug, { cookie: u2 })).json<{ my_claim: PublicLdcClaim }>();
    expect(pendingDetail.my_claim).toMatchObject({
      payout_status: "pending", amount_cents: null, content: null, hold_expires_at: null,
    });

    clock.mockRestore();
  });

  it("预留到期后 GET 即刻体现余量、写路径懒释放归还名额、过期重试返回 409 hold_expired", async () => {
    const [owner, u1, u2, u3] = await Promise.all([1, 2, 3, 4].map((id) => loginAs(id)));
    let now = 1_750_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    const camp = await createLdc(owner, {
      slug: "hold-expire-lazy", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 3,
    });

    const upstream = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { user_id: number; out_trade_no: string };
      if (body.user_id === 2) {
        return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
      }
      return Response.json({ code: 1, data: { trade_no: "T_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    });
    vi.stubGlobal("fetch", upstream);

    // u1 holds the sole slot; u2 gets sold_out while hold is active
    expect((await claim(camp.slug, u1, {})).status).toBe(200);
    await expectError(await claim(camp.slug, u2, {}), 410, "sold_out");

    // Advance past 3 min expiry (WITHOUT running cron!)
    now += 3 * 60_000 + 1;

    // Read-side endpoints immediately reflect remaining: 1, held_count: 0, my_claim: null
    const pubList = await (await send("/api/campaigns")).json<{
      campaigns: Array<{ slug: string; remaining: number; ldc: { held_count: number; next_release_at: number | null } }>;
    }>();
    expect(pubList.campaigns[0]).toMatchObject({
      slug: camp.slug, remaining: 1, ldc: { held_count: 0, next_release_at: null },
    });
    const u1Detail = await (await send("/api/campaigns/" + camp.slug, { cookie: u1 })).json<{
      campaign: { remaining: number }; my_claim: PublicLdcClaim | null;
    }>();
    expect(u1Detail.campaign.remaining).toBe(1);
    expect(u1Detail.my_claim).toBeNull();
    const u1Mine = await (await send("/api/my/claims", { cookie: u1 })).json<{ claims: unknown[] }>();
    expect(u1Mine.claims).toEqual([]);

    // Retry by u1 after expiry returns 409 hold_expired without hitting Credit API
    const callsBeforeRetry = upstream.mock.calls.length;
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "hold_expired",
    );
    expect(upstream.mock.calls.length).toBe(callsBeforeRetry);
    // Repeated stale-tab retry STILL returns 409 hold_expired; u3 (never claimed) still gets 404
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "hold_expired",
    );
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/retry-payout", { method: "POST", cookie: u3 }),
      404, "not_found",
    );

    // u2 claims the released slot cleanly!
    const u2Claim = await (await claim(camp.slug, u2, {})).json<{ prize: PublicLdcClaim }>();
    expect(u2Claim.prize).toMatchObject({ payout_status: "paid", amount_cents: 100 });

    // Edge case: retry starts before deadline, upstream finishes after deadline with recipient_not_found -> 409 hold_expired
    const camp2 = await createLdc(owner, {
      slug: "hold-expire-inflight", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 1,
    });
    expect((await claim(camp2.slug, u1, {})).status).toBe(200);
    now += 59_000; // 1s left before deadline
    vi.stubGlobal("fetch", vi.fn(async () => {
      now += 3_000; // Credit responds 2s past deadline
      return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
    }));
    await expectError(
      await send("/api/campaigns/" + camp2.slug + "/retry-payout", { method: "POST", cookie: u1 }),
      409, "hold_expired",
    );
    expect(await countClaims(camp2.id)).toBe(0);

    clock.mockRestore();
  });

  it("支持主动释放 POST /release（归还红包与 CDK）、每活动仅限 1 次预留防占位，激活后重领立即到账", async () => {
    const [owner, u1, u2] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    const camp = await createLdc(owner, {
      slug: "hold-cdk-camping", type: "cdk", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2,
    });
    const { codes: [code1, code2] } = await (await admin(owner, "/" + camp.id + "/cdks", "POST", { count: 2 }))
      .json<{ codes: string[] }>();

    let u1Activated = false;
    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { user_id: number; out_trade_no: string };
      if (body.user_id === 2 && !u1Activated) {
        return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
      }
      return Response.json({ code: 1, data: { trade_no: "T_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));

    // 1st claim by u1 -> enters grace hold consuming code1
    const first = await (await claim(camp.slug, u1, { code: code1 })).json<{ prize: PublicLdcClaim }>();
    expect(first.prize).toMatchObject({ payout_status: "failed", payout_error_code: "recipient_not_found", amount_cents: null });
    expect(first.prize.hold_expires_at).not.toBeNull();

    // Cross-origin POST /release is blocked
    await expectError(await send("/api/campaigns/" + camp.slug + "/release", {
      method: "POST", cookie: u1, headers: { Origin: "https://evil.example" },
    }), 403, "bad_origin");

    // Voluntary release frees both slot and code1
    const rel = await send("/api/campaigns/" + camp.slug + "/release", { method: "POST", cookie: u1 });
    expect(rel.status).toBe(200);
    expect(await rel.json()).toEqual({ ok: true, released: true });
    expect(await countClaims(camp.id)).toBe(0);

    // Second release -> 409 no_active_hold
    await expectError(
      await send("/api/campaigns/" + camp.slug + "/release", { method: "POST", cookie: u1 }),
      409, "no_active_hold",
    );

    // u2 can now redeem the released code1!
    const u2Won = await (await claim(camp.slug, u2, { code: code1 })).json<{ prize: PublicLdcClaim }>();
    expect(u2Won.prize).toMatchObject({ payout_status: "paid", amount_cents: 100 });

    // Anti-camping: u1 tries again with code2 WITHOUT activating -> 0s rollback, 409 recipient_not_found, code2 NOT consumed!
    await expectError(await claim(camp.slug, u1, { code: code2 }), 409, "recipient_not_found");
    expect(await countClaims(camp.id)).toBe(1); // only u2
    const relRow = await env.DB.prepare(
      "SELECT release_count FROM ldc_hold_releases WHERE campaign_id = ? AND user_id = 2",
    ).bind(camp.id).first<{ release_count: number }>();
    expect(relRow?.release_count).toBe(2);
    const attemptCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM attempts WHERE campaign_id = ? AND user_id = 2",
    ).bind(camp.id).first<number>("n");
    expect(attemptCount).toBe(1);

    // u1 activates Credit and retries with code2 -> succeeds immediately!
    u1Activated = true;
    const u1Won = await (await claim(camp.slug, u1, { code: code2 })).json<{ prize: PublicLdcClaim }>();
    expect(u1Won.prize).toMatchObject({ payout_status: "paid", amount_cents: 100, hold_expires_at: null });
  });

  it("历史无 hold_expires_at 记录与其他错误绝不自动释放，已关闭活动到期/释放重算 reclaimed_cents，释放后可删除活动", async () => {
    const [owner, u1, u2, u3, u4] = await Promise.all([1, 2, 3, 4, 5].map((id) => loginAs(id)));
    let now = 1_750_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    // 1) Legacy recipient_not_found (hold_expires_at IS NULL) + insufficient_balance + uncertain + pending are NEVER auto-released
    const guardCamp = await createLdc(owner, {
      slug: "hold-scope-guard", ldc_split_mode: "fixed", ldc_total_cents: 400, ldc_count: 4,
    });
    const slots = (await env.DB.prepare("SELECT id FROM ldc_slots WHERE campaign_id = ? ORDER BY seq")
      .bind(guardCamp.id).all<{ id: number }>()).results;
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error, payout_error_code, payout_attempts, payout_started_at, hold_expires_at, hold_exempt)
        VALUES (?1, 2, NULL, ?2, ?3, 100, 'failed', 'hb_legacy_rnf', 'HTTP 400: 收款人不存在', 'recipient_not_found', 1, ?3, NULL, 1)
      `).bind(guardCamp.id, slots[0].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error, payout_error_code, payout_attempts, payout_started_at, hold_expires_at)
        VALUES (?1, 3, NULL, ?2, ?3, 100, 'failed', 'hb_insuff', '余额不足', 'insufficient_balance', 1, ?3, NULL)
      `).bind(guardCamp.id, slots[1].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error, payout_error_code, payout_attempts, payout_started_at, hold_expires_at)
        VALUES (?1, 4, NULL, ?2, ?3, 100, 'uncertain', 'hb_uncert', 'HTTP 502', 'upstream_5xx', 1, ?3, NULL)
      `).bind(guardCamp.id, slots[2].id, now),
      env.DB.prepare(`
        INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at, hold_expires_at)
        VALUES (?1, 5, NULL, ?2, ?3, 100, 'pending', 'hb_pend', 1, ?4, NULL)
      `).bind(guardCamp.id, slots[3].id, now, now + 10 * 3600_000),
    ]);
    void [u2, u3, u4];

    // Advance 10 hours and run cron -> all 4 non-expiring rows remain intact!
    now += 10 * 3600_000;
    await runScheduled();
    expect(await countClaims(guardCamp.id)).toBe(4);

    // Legacy recipient_not_found cannot self-release and keeps hold_expires_at = NULL on retry
    await expectError(
      await send("/api/campaigns/" + guardCamp.slug + "/release", { method: "POST", cookie: u1 }),
      409, "no_active_hold",
    );
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(
      { error_msg: "收款人不存在", data: null }, { status: 400 },
    )));
    const legacyRetry = await (await send("/api/campaigns/" + guardCamp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(legacyRetry.prize).toMatchObject({
      payout_status: "failed", payout_error_code: "recipient_not_found", hold_expires_at: null,
    });

    // 2) Closed campaign reclaimed_cents updates accurately when active hold expires via cron or voluntarily releases
    const closedCamp = await createLdc(owner, {
      slug: "hold-closed-reclaim", ldc_split_mode: "fixed", ldc_total_cents: 300, ldc_count: 3, ldc_hold_minutes: 5,
    });
    expect((await claim(closedCamp.slug, u1, {})).status).toBe(200);
    expect((await claim(closedCamp.slug, u2, {})).status).toBe(200);

    // Close while u1 & u2 still have active holds -> only 1 unclaimed slot (100 cents) reclaimed initially
    const closedInit = await (await admin(owner, "/" + closedCamp.id + "/close", "POST")).json<{
      reclaimed_cents: number;
    }>();
    expect(closedInit.reclaimed_cents).toBe(100);

    // u1 voluntarily releases after close -> reclaimed_cents jumps to 200
    expect((await send("/api/campaigns/" + closedCamp.slug + "/release", { method: "POST", cookie: u1 })).status).toBe(200);
    const afterVoluntary = await (await admin(owner, "/" + closedCamp.id)).json<{
      campaign: { stats: { ldc: { reclaimed_cents: number } } };
    }>();
    expect(afterVoluntary.campaign.stats.ldc.reclaimed_cents).toBe(200);

    // u2's hold expires -> cron deletes claim and updates reclaimed_cents to 300
    now += 6 * 60_000;
    await runScheduled();
    const afterCron = await (await admin(owner, "/" + closedCamp.id)).json<{
      campaign: { stats: { claims: number; ldc: { reclaimed_cents: number; failed_count: number } } };
    }>();
    expect(afterCron.campaign.stats.claims).toBe(0);
    expect(afterCron.campaign.stats.ldc).toMatchObject({ reclaimed_cents: 300, failed_count: 0 });

    // 3) Campaign with historical ldc_hold_releases rows and 0 remaining claims can be deleted cleanly (FK-safe)
    const delRes = await admin(owner, "/" + closedCamp.id, "DELETE");
    expect(delRes.status).toBe(204);
    const remainingReleases = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM ldc_hold_releases WHERE campaign_id = ?",
    ).bind(closedCamp.id).first<number>("n");
    expect(remainingReleases).toBe(0);

    // 4) Immediate PATCH (LDC amount/count) & DELETE after hold expiry WITHOUT running cron
    const lazyAdminCamp = await createLdc(owner, {
      slug: "hold-lazy-admin", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2, ldc_hold_minutes: 2,
    });
    expect((await claim(lazyAdminCamp.slug, u1, {})).status).toBe(200);
    // While hold is active, LDC config edit & delete remain blocked
    await expectError(
      await admin(owner, "/" + lazyAdminCamp.id, "PATCH", { ldc_total_cents: 400, ldc_count: 4 }),
      409, "ldc_config_locked",
    );
    await expectError(await admin(owner, "/" + lazyAdminCamp.id, "DELETE"), 409, "ldc_has_claims");

    // Advance past 2 min hold WITHOUT running cron -> PATCH lazily releases & regenerates slots
    now += 2 * 60_000 + 1;
    const patchedAfterExpiry = await admin(owner, "/" + lazyAdminCamp.id, "PATCH", {
      ldc_split_mode: "fixed", ldc_total_cents: 600, ldc_count: 3,
    });
    expect(patchedAfterExpiry.status).toBe(200);
    expect(await countClaims(lazyAdminCamp.id)).toBe(0);
    expect((await env.DB.prepare("SELECT amount_cents FROM ldc_slots WHERE campaign_id = ?").bind(lazyAdminCamp.id).all()).results)
      .toHaveLength(3);

    // Another expired hold without running cron -> DELETE lazily releases & deletes cleanly
    expect((await claim(lazyAdminCamp.slug, u2, {})).status).toBe(200);
    now += 2 * 60_000 + 1;
    expect((await admin(owner, "/" + lazyAdminCamp.id, "DELETE")).status).toBe(204);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_hold_releases WHERE campaign_id = ?")
      .bind(lazyAdminCamp.id).first<number>("n")).toBe(0);

    clock.mockRestore();
  });

  it("审计回归：防永久占坑(#1)、Cron自愈reclaimed_cents(#3)、后台读一致(#4)、并发释放不伪造pending(#8)、并发清理无误409(#9)、SVG待激活(#10)、整数CHECK(#12)", async () => {
    const [owner, u1, u2] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    let now = 1_760_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    // #12: SQLite CHECK rejects fractional ldc_hold_minutes even on direct SQL
    await expect(env.DB.prepare(`
      INSERT INTO campaigns (
        slug, title, type, reward_type, ldc_split_mode, ldc_total_cents, ldc_count,
        ldc_hold_minutes, created_at, updated_at
      ) VALUES ('frac-hold', '小数宽限', 'direct', 'ldc', 'fixed', 100, 1, 1.5, ?1, ?1)
    `).bind(now).run()).rejects.toThrow();

    // #1a: RNF -> insufficient_balance -> RNF preserves original hold_expires_at (cannot turn into permanent NULL hold)
    const camp1 = await createLdc(owner, {
      slug: "audit-1-transition", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2, ldc_hold_minutes: 5,
    });
    let mode: "rnf" | "insuff" | "paid" = "rnf";
    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { out_trade_no: string };
      if (mode === "rnf") return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
      if (mode === "insuff") return Response.json({ code: -1, msg: "商户余额不足" }, { status: 200 });
      return Response.json({ code: 1, data: { trade_no: "T_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));

    const origExpiry = now + 5 * 60_000;
    const rnf1 = await (await claim(camp1.slug, u1, {})).json<{ prize: PublicLdcClaim }>();
    expect(rnf1.prize.hold_expires_at).toBe(origExpiry);

    // Retry hits insufficient_balance -> DB keeps hold_expires_at intact, public masks amount & hides hold_expires_at
    mode = "insuff";
    now += 15_000;
    const insuff1 = await (await send("/api/campaigns/" + camp1.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(insuff1.prize).toMatchObject({
      payout_status: "failed",
      payout_error_code: "insufficient_balance",
      amount_cents: null,
      content: null,
      hold_expires_at: null,
    });
    // R2-10: Admin claims API also hides hold_expires_at on non-RNF failed rows while keeping real amount_cents
    const adminInsuffClaims = await (await admin(owner, "/" + camp1.id + "/claims")).json<{
      claims: Array<{ id: number; amount_cents: number; hold_expires_at: number | null }>;
    }>();
    expect(adminInsuffClaims.claims.find((x) => x.id === rnf1.prize.id)).toMatchObject({
      amount_cents: 100,
      hold_expires_at: null,
    });
    const rawHold = await env.DB.prepare("SELECT hold_expires_at FROM claims WHERE id = ?")
      .bind(rnf1.prize.id).first<number | null>("hold_expires_at");
    expect(rawHold).toBe(origExpiry);

    // Retry again hits RNF -> original origExpiry restored (NOT NULL and NOT extended!)
    mode = "rnf";
    now += 15_000;
    const rnf2 = await (await send("/api/campaigns/" + camp1.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(rnf2.prize).toMatchObject({
      payout_status: "failed", payout_error_code: "recipient_not_found", amount_cents: null, hold_expires_at: origExpiry,
    });

    // #1b: Initial insufficient_balance (hold_expires_at NULL) -> retry RNF gets fresh finite deadline (NOT permanent NULL)
    mode = "insuff";
    const u2First = await (await claim(camp1.slug, u2, {})).json<{ prize: PublicLdcClaim }>();
    expect(u2First.prize).toMatchObject({ payout_error_code: "insufficient_balance", hold_expires_at: null });
    mode = "rnf";
    now += 15_000;
    const u2RetryRnf = await (await send("/api/campaigns/" + camp1.slug + "/retry-payout", {
      method: "POST", cookie: u2,
    })).json<{ prize: PublicLdcClaim }>();
    expect(u2RetryRnf.prize).toMatchObject({
      payout_status: "failed",
      payout_error_code: "recipient_not_found",
      amount_cents: null,
      hold_expires_at: now + 5 * 60_000,
    });

    // #10: Forum SVG card shows "待激活" instead of "已领完" when remaining === 0 && held_count > 0
    const heldCardSvg = await (await send("/card/" + camp1.slug + ".svg")).text();
    expect(heldCardSvg).toContain("待激活");
    expect(heldCardSvg).not.toContain("已领完");
    expect(heldCardSvg).toContain("2 份待激活");

    // #4: Admin read endpoints (campaigns list/detail, claims, cdks) + deleteCdk immediately exclude expired holds before cron
    const cdkHoldCamp = await createLdc(owner, {
      slug: "audit-4-admin-reads", type: "cdk", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 2,
    });
    const { codes: [cdkCode] } = await (await admin(owner, "/" + cdkHoldCamp.id + "/cdks", "POST", { count: 1 }))
      .json<{ codes: string[] }>();
    mode = "rnf";
    expect((await claim(cdkHoldCamp.slug, u1, { code: cdkCode })).status).toBe(200);

    // Advance past 2 min hold WITHOUT running cron
    now += 2 * 60_000 + 1;
    const adminDetailAfterExp = await (await admin(owner, "/" + cdkHoldCamp.id)).json<{
      campaign: { ldc_held_count: number; stats: { claims: number; cdks_used: number; ldc: { failed_count: number; unclaimed_cents: number } } };
    }>();
    expect(adminDetailAfterExp.campaign.ldc_held_count).toBe(0);
    expect(adminDetailAfterExp.campaign.stats).toMatchObject({
      claims: 0, cdks_used: 0, ldc: { failed_count: 0, unclaimed_cents: 100 },
    });
    const adminClaimsAfterExp = await (await admin(owner, "/" + cdkHoldCamp.id + "/claims")).json<{ claims: unknown[] }>();
    expect(adminClaimsAfterExp.claims).toEqual([]);
    const adminCdksAfterExp = await (await admin(owner, "/" + cdkHoldCamp.id + "/cdks")).json<{
      cdks: Array<{ id: number; used: boolean }>;
    }>();
    expect(adminCdksAfterExp.cdks).toMatchObject([{ used: false }]);
    // Admin can immediately void the freed CDK without waiting for cron
    expect((await admin(owner, "/" + cdkHoldCamp.id + "/cdks/" + adminCdksAfterExp.cdks[0].id, "DELETE")).status).toBe(204);

    // #3 / R2-11: Idle cron does NOT rewrite archived closed campaigns; releasing cron updates reclaimed_cents atomically in 1 batch
    const closedIdleCamp = await createLdc(owner, {
      slug: "audit-3-idle-cron", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2,
    });
    expect((await admin(owner, "/" + closedIdleCamp.id + "/close", "POST")).status).toBe(200);
    const revBeforeIdle = await env.DB.prepare("SELECT revision FROM campaigns WHERE id = ?")
      .bind(closedIdleCamp.id).first<number>("revision");
    await runScheduled();
    const revAfterIdle = await env.DB.prepare("SELECT revision FROM campaigns WHERE id = ?")
      .bind(closedIdleCamp.id).first<number>("revision");
    expect(revAfterIdle).toBe(revBeforeIdle);

    // #8: Concurrent /release between applyPayoutResult and findClaimById returns 409 hold_expired (never fabricated 200 pending)
    const camp8 = await createLdc(owner, {
      slug: "audit-8-concurrent-release", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 5,
    });
    mode = "rnf";
    let deletedBeforeReload = false;
    const racingClaimDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!deletedBeforeReload && sql.includes("WHERE cl.id = ?")) {
              return {
                bind(...values: unknown[]) {
                  const bound = stmt.bind(...values);
                  return {
                    async first() {
                      deletedBeforeReload = true;
                      await target.prepare("DELETE FROM claims WHERE id = ?").bind(values[0]).run();
                      return bound.first();
                    },
                  };
                },
              };
            }
            return stmt;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expectError(await claim(camp8.slug, u1, {}, undefined, { DB: racingClaimDb }), 409, "hold_expired");

    // #9: Concurrent cron cleanup right before admin PATCH/DELETE slow path never causes false 409
    const camp9 = await createLdc(owner, {
      slug: "audit-9-concurrent-cron", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2, ldc_hold_minutes: 1,
    });
    mode = "rnf";
    expect((await claim(camp9.slug, u1, {})).status).toBe(200);
    now += 61_000;
    // Simulate cron deleting the expired hold right before releaseExpiredLdcHolds runs (so released === 0!)
    let cronDeletedForPatch = false;
    const racingPatchCleanupDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!cronDeletedForPatch) {
              cronDeletedForPatch = true;
              await target.prepare("DELETE FROM claims WHERE campaign_id = ?").bind(camp9.id).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const patchedDespiteZeroReleased = await admin(
      owner, "/" + camp9.id, "PATCH",
      { ldc_split_mode: "fixed", ldc_total_cents: 400, ldc_count: 4 },
      { DB: racingPatchCleanupDb },
    );
    expect(patchedDespiteZeroReleased.status).toBe(200);

    // Same for DELETE: initial runDelete sees claim (changes=0), then cron deletes claim right before releaseExpiredLdcHolds -> released=0 -> retry runDelete succeeds (204)
    expect((await claim(camp9.slug, u2, {})).status).toBe(200);
    now += 61_000;
    let delBatchCount = 0;
    const racingDeleteCleanupDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            delBatchCount++;
            if (delBatchCount === 2) {
              // Batch 1 (runDelete) just saw 1 claim and returned changes=0;
              // simulate concurrent cron deleting that claim right before Batch 2 (releaseExpiredLdcHolds).
              await target.prepare("DELETE FROM claims WHERE campaign_id = ?").bind(camp9.id).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const deletedDespiteZeroReleased = await admin(owner, "/" + camp9.id, "DELETE", undefined, { DB: racingDeleteCleanupDb });
    expect(deletedDespiteZeroReleased.status).toBe(204);

    clock.mockRestore();
  });

  it("二轮审计回归：尝试栅栏(R2-1)、历史hold_exempt(R2-2)、删CDK并发(R2-3)、uncertain保留到期(R2-4)、重试回滚计次(R2-5)、关活动读reclaimed(R2-6)", async () => {
    const [owner, u1, u2] = await Promise.all([1, 2, 3].map((id) => loginAs(id)));
    let now = 1_770_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    // R2-1: Stale Attempt #2 delayed past 60s -> cron marks uncertain -> admin force-retry Attempt #3 pays ->
    // delayed Attempt #2 returning RNF past deadline CANNOT delete or overwrite Attempt #3's paid claim!
    const fenceCamp = await createLdc(owner, {
      slug: "r2-1-attempt-fence", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 2,
    });
    let resolveStaleRetry!: (res: Response) => void;
    let markStaleFetchEntered!: () => void;
    const staleFetchEntered = new Promise<void>((resolve) => { markStaleFetchEntered = resolve; });
    let fetchCall = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      fetchCall++;
      const body = JSON.parse(String(init?.body)) as { out_trade_no: string };
      if (fetchCall === 1) {
        return Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 });
      }
      if (fetchCall === 2) {
        markStaleFetchEntered();
        return new Promise<Response>((resolve) => { resolveStaleRetry = resolve; });
      }
      return Response.json({ code: 1, data: { trade_no: "PAID3_" + body.out_trade_no, out_trade_no: body.out_trade_no } });
    }));

    const heldClaim = await (await claim(fenceCamp.slug, u1, {})).json<{ prize: PublicLdcClaim }>();
    expect(heldClaim.prize.hold_expires_at).toBe(now + 2 * 60_000);

    // Start Attempt #2 (hangs in flight) and wait deterministically until it reaches fetch()
    now += 15_000;
    const staleRetryPromise = send("/api/campaigns/" + fenceCamp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    });
    await staleFetchEntered;

    // Advance 65s (> STALE_PENDING_MS) -> cron marks Attempt #2 uncertain
    now += 65_000;
    await runScheduled();
    const afterTimeout = await env.DB.prepare("SELECT payout_status, payout_attempts, hold_expires_at FROM claims WHERE id = ?")
      .bind(heldClaim.prize.id).first<{ payout_status: string; payout_attempts: number; hold_expires_at: number | null }>();
    expect(afterTimeout).toEqual({
      payout_status: "uncertain",
      payout_attempts: 2,
      hold_expires_at: heldClaim.prize.hold_expires_at, // R2-4: preserved across uncertain!
    });

    // Admin force-retries Attempt #3 -> succeeds paid!
    const forceRes = await send("/api/admin/claims/" + heldClaim.prize.id + "/retry-payout", {
      method: "POST", cookie: owner, body: { force: true },
    });
    expect(forceRes.status).toBe(200);
    expect(await forceRes.json()).toMatchObject({ claim: { payout_status: "paid", payout_attempts: 3, hold_expires_at: null } });

    // Advance past original hold deadline, then resolve stale Attempt #2 with RNF!
    now += 120_000;
    resolveStaleRetry(Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 }));
    const staleRes = await staleRetryPromise;
    expect(staleRes.status).toBe(200);
    expect(await staleRes.json()).toMatchObject({
      already_paid: true,
      prize: { id: heldClaim.prize.id, payout_status: "paid", amount_cents: 100 },
    });
    // Claim MUST still exist as paid Attempt #3, and ldc_hold_releases must have 0 rows!
    const dbAfterStale = await env.DB.prepare("SELECT payout_status, payout_attempts FROM claims WHERE id = ?")
      .bind(heldClaim.prize.id).first();
    expect(dbAfterStale).toEqual({ payout_status: "paid", payout_attempts: 3 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ldc_hold_releases WHERE campaign_id = ?")
      .bind(fenceCamp.id).first<number>("n")).toBe(0);

    // R2-2: Explicit hold_exempt = 1 survives RNF -> insufficient_balance -> RNF without ever getting a deadline or auto-releasing
    const legacyCamp = await createLdc(owner, {
      slug: "r2-2-legacy-exempt", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 2,
    });
    const legacySlot = await env.DB.prepare("SELECT id FROM ldc_slots WHERE campaign_id = ?")
      .bind(legacyCamp.id).first<{ id: number }>();
    await env.DB.prepare(`
      INSERT INTO claims (campaign_id, user_id, prize_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error, payout_error_code, payout_attempts, payout_started_at, hold_expires_at, hold_exempt)
      VALUES (?1, 2, NULL, ?2, ?3, 100, 'failed', 'hb_r2_legacy', 'HTTP 400: 收款人不存在', 'recipient_not_found', 1, ?3, NULL, 1)
    `).bind(legacyCamp.id, legacySlot!.id, now).run();

    let legacyMode: "insuff" | "rnf" = "insuff";
    vi.stubGlobal("fetch", vi.fn(async () => legacyMode === "insuff"
      ? Response.json({ code: -1, msg: "商户余额不足" }, { status: 200 })
      : Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 })));

    now += 15_000;
    const legInsuff = await (await send("/api/campaigns/" + legacyCamp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(legInsuff.prize).toMatchObject({ payout_error_code: "insufficient_balance", hold_expires_at: null });

    legacyMode = "rnf";
    now += 15_000;
    const legBackToRnf = await (await send("/api/campaigns/" + legacyCamp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(legBackToRnf.prize).toMatchObject({ payout_error_code: "recipient_not_found", hold_expires_at: null });
    now += 3600_000;
    await runScheduled();
    expect(await countClaims(legacyCamp.id)).toBe(1);

    // R2-4: uncertain preserves hold_expires_at; admin force-retry -> RNF after deadline immediately releases (cannot renew)
    const uncCamp = await createLdc(owner, {
      slug: "r2-4-uncertain-deadline", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 2,
    });
    let uncMode: "rnf" | "502" = "rnf";
    vi.stubGlobal("fetch", vi.fn(async () => uncMode === "rnf"
      ? Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 })
      : new Response("Bad Gateway", { status: 502 })));
    const uncClaim = await (await claim(uncCamp.slug, u1, {})).json<{ prize: PublicLdcClaim }>();
    const uncDeadline = uncClaim.prize.hold_expires_at!;

    uncMode = "502";
    now += 15_000;
    const wentUnc = await (await send("/api/campaigns/" + uncCamp.slug + "/retry-payout", {
      method: "POST", cookie: u1,
    })).json<{ prize: PublicLdcClaim }>();
    expect(wentUnc.prize).toMatchObject({ payout_status: "uncertain", amount_cents: 100, hold_expires_at: null });
    // Admin claims also hides hold_expires_at on uncertain (R2-10)
    const adminUncClaims = await (await admin(owner, "/" + uncCamp.id + "/claims")).json<{
      claims: Array<{ id: number; hold_expires_at: number | null }>;
    }>();
    expect(adminUncClaims.claims[0].hold_expires_at).toBeNull();
    // Past deadline: cron does NOT delete uncertain row
    now = uncDeadline + 10_000;
    await runScheduled();
    expect(await countClaims(uncCamp.id)).toBe(1);
    // Admin force-retry returns RNF -> sees preserved deadline already passed -> releases immediately with 409 hold_expired!
    uncMode = "rnf";
    await expectError(
      await send("/api/admin/claims/" + uncClaim.prize.id + "/retry-payout", {
        method: "POST", cookie: owner, body: { force: true },
      }),
      409, "hold_expired",
    );
    expect(await countClaims(uncCamp.id)).toBe(0);

    // R2-5: retryClaimPayout rollback on prior release records an attempt via recordFailure
    const r25Camp = await createLdc(owner, {
      slug: "r2-5-retry-record-failure", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 2,
    });
    // Seed prior release for u2, then u2's claim hits insufficient_balance first, then retry hits RNF -> 0s rollback + attempt recorded
    await env.DB.prepare(
      "INSERT INTO ldc_hold_releases (campaign_id, user_id, release_count, last_released_at) VALUES (?, 3, 1, ?)",
    ).bind(r25Camp.id, now - 60_000).run();
    let r25Mode: "insuff" | "rnf" = "insuff";
    vi.stubGlobal("fetch", vi.fn(async () => r25Mode === "insuff"
      ? Response.json({ code: -1, msg: "商户余额不足" }, { status: 200 })
      : Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 })));
    expect((await claim(r25Camp.slug, u2, {})).status).toBe(200);
    r25Mode = "rnf";
    now += 15_000;
    await expectError(
      await send("/api/campaigns/" + r25Camp.slug + "/retry-payout", { method: "POST", cookie: u2 }),
      409, "hold_expired",
    );
    expect(await countClaims(r25Camp.id)).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM attempts WHERE campaign_id = ? AND user_id = 3")
      .bind(r25Camp.id).first<number>("n")).toBe(1);

    // R2-3: deleteCdk concurrently racing with /release actually deletes CDK instead of returning 204 with orphan row
    const cdkRaceCamp = await createLdc(owner, {
      slug: "r2-3-delete-cdk-race", type: "cdk", ldc_split_mode: "fixed", ldc_total_cents: 100, ldc_count: 1, ldc_hold_minutes: 5,
    });
    const { codes: [raceCode] } = await (await admin(owner, "/" + cdkRaceCamp.id + "/cdks", "POST", { count: 1 }))
      .json<{ codes: string[] }>();
    const cdkRow = await env.DB.prepare("SELECT id FROM cdks WHERE campaign_id = ?")
      .bind(cdkRaceCamp.id).first<{ id: number }>();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error_msg: "收款人不存在", data: null }, { status: 400 })));
    expect((await claim(cdkRaceCamp.slug, u1, { code: raceCode })).status).toBe(200);

    let releasedBeforeLookup = false;
    const racingDeleteCdkDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!releasedBeforeLookup && sql.includes("SELECT id FROM claims WHERE campaign_id = ? AND cdk_id = ?")) {
              return {
                bind(...values: unknown[]) {
                  const bound = stmt.bind(...values);
                  return {
                    async first() {
                      releasedBeforeLookup = true;
                      // Claimant voluntarily releases hold right before deleteCdk's claim lookup
                      await target.prepare("DELETE FROM claims WHERE campaign_id = ?").bind(cdkRaceCamp.id).run();
                      return bound.first();
                    },
                  };
                },
              };
            }
            return stmt;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const delCdkRes = await admin(owner, "/" + cdkRaceCamp.id + "/cdks/" + cdkRow!.id, "DELETE", undefined, {
      DB: racingDeleteCdkDb,
    });
    expect(delCdkRes.status).toBe(204);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM cdks WHERE id = ?").bind(cdkRow!.id).first<number>("n")).toBe(0);

    // R2-6: Closed-campaign admin detail immediately shows effective reclaimed_cents = unclaimed + cancelled BEFORE cron runs
    const r26Camp = await createLdc(owner, {
      slug: "r2-6-closed-read-reclaimed", ldc_split_mode: "fixed", ldc_total_cents: 200, ldc_count: 2, ldc_hold_minutes: 2,
    });
    expect((await claim(r26Camp.slug, u1, {})).status).toBe(200);
    expect((await admin(owner, "/" + r26Camp.id + "/close", "POST")).status).toBe(200);
    // Right after close (hold active): reclaimed_cents = 100, unclaimed_cents = 100
    const beforeExpRead = await (await admin(owner, "/" + r26Camp.id)).json<{
      campaign: { stats: { ldc: { unclaimed_cents: number; reclaimed_cents: number } } };
    }>();
    expect(beforeExpRead.campaign.stats.ldc).toMatchObject({ unclaimed_cents: 100, reclaimed_cents: 100 });
    // Advance past hold expiry WITHOUT running cron -> read-side immediately shows unclaimed_cents = 200 AND reclaimed_cents = 200!
    now += 2 * 60_000 + 1;
    const afterExpRead = await (await admin(owner, "/" + r26Camp.id)).json<{
      campaign: { stats: { ldc: { unclaimed_cents: number; reclaimed_cents: number } } };
    }>();
    expect(afterExpRead.campaign.stats.ldc).toMatchObject({ unclaimed_cents: 200, reclaimed_cents: 200 });

    clock.mockRestore();
  });
});

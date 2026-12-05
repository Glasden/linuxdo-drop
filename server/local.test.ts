import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalServer, type LocalServerHandle } from "./app";
import { loadLocalConfig, parseEnvText } from "./config-loader";
import { runMigrations, SqliteD1Database } from "./sqlite-d1";
// @ts-expect-error ESM script without .d.ts
import { stripJsoncComments, syncConfig } from "../scripts/sync-config.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = resolve(PROJECT_ROOT, "migrations");
const PUBLIC_DIR = resolve(PROJECT_ROOT, "public");

const tempDirs: string[] = [];
const activeServers: LocalServerHandle[] = [];

function makeTempDir(prefix = "cdk-local-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractCookieHeader(response: Response): string {
  const cookies = response.headers.getSetCookie();
  return cookies.map((entry) => entry.split(";")[0]).join("; ");
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function rawHttpRequest(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const target = new URL(baseUrl);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

async function startMockLdcServer(
  handler: (payload: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        payload = {};
      }
      handler(payload, req, res);
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe("SqliteD1Database adapter & migrations", () => {
  it("enables WAL, foreign_keys, busy_timeout and runs migrations idempotently", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "nested", "cdk.sqlite");
    const db = SqliteD1Database.open(dbPath);
    try {
      const journal = db.rawDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      const fk = db.rawDb.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      const timeout = db.rawDb.prepare("PRAGMA busy_timeout").get() as { timeout: number };
      expect(journal.journal_mode.toLowerCase()).toBe("wal");
      expect(fk.foreign_keys).toBe(1);
      expect(timeout.timeout).toBe(5000);

      const firstRun = runMigrations(db, MIGRATIONS_DIR);
      expect(firstRun.applied).toEqual([
        "0001_initial.sql",
        "0002_campaign_style.sql",
        "0003_ldc_redpackets.sql",
        "0004_ldc_hold_grace.sql",
      ]);
      expect(firstRun.skipped).toEqual([]);

      const secondRun = runMigrations(db, MIGRATIONS_DIR);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.skipped).toEqual(firstRun.applied);
    } finally {
      db.close();
    }
  });

  it("0004 migration marks pre-existing LDC claims hold_exempt = 1 while keeping prize and new claims at 0", () => {
    const db = SqliteD1Database.open(":memory:");
    try {
      for (const name of ["0001_initial.sql", "0002_campaign_style.sql", "0003_ldc_redpackets.sql"]) {
        db.rawDb.exec(readFileSync(join(MIGRATIONS_DIR, name), "utf8"));
      }
      db.rawDb.exec(`
        INSERT INTO users (id, username, name, trust_level, active, silenced) VALUES (1, 'u1', 'U1', 2, 1, 0);
        INSERT INTO campaigns (id, slug, title, type, reward_type, created_at, updated_at)
        VALUES (1, 'p', 'P', 'direct', 'prize', 1000, 1000);
        INSERT INTO prizes (id, campaign_id, content) VALUES (1, 1, 'gift');
        INSERT INTO claims (id, campaign_id, user_id, prize_id, claimed_at) VALUES (10, 1, 1, 1, 1000);
        INSERT INTO campaigns (id, slug, title, type, reward_type, ldc_split_mode, ldc_total_cents, ldc_count, created_at, updated_at)
        VALUES (2, 'l', 'L', 'direct', 'ldc', 'fixed', 100, 1, 1000, 1000);
        INSERT INTO ldc_slots (id, campaign_id, seq, amount_cents) VALUES (2, 2, 1, 100);
        INSERT INTO claims (id, campaign_id, user_id, ldc_slot_id, claimed_at, ldc_amount_cents, payout_status, out_trade_no, payout_error_code, payout_attempts, payout_started_at)
        VALUES (20, 2, 1, 2, 1000, 100, 'failed', 'hb_pre_0004', 'recipient_not_found', 1, 1000);
      `);
      db.rawDb.exec(readFileSync(join(MIGRATIONS_DIR, "0004_ldc_hold_grace.sql"), "utf8"));
      const rows = db.rawDb.prepare("SELECT id, hold_exempt FROM claims ORDER BY id").all();
      expect(rows).toEqual([
        { id: 10, hold_exempt: 0 },
        { id: 20, hold_exempt: 1 },
      ]);
    } finally {
      db.close();
    }
  });

  it("supports ? and ?1/?2 bindings, RETURNING, meta.changes, raw(), and plain row objects", async () => {
    const db = SqliteD1Database.open(":memory:");
    try {
      runMigrations(db, MIGRATIONS_DIR);

      const insertUser = await db
        .prepare(
          "INSERT INTO users (id, username, name, avatar_url, trust_level, active, silenced) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6) RETURNING id, username, name",
        )
        .bind(42, "alice", null, 3, true, false)
        .first<{ id: number; username: string; name: string }>();

      expect(insertUser).toEqual({ id: 42, username: "alice", name: "alice" });
      expect(Object.getPrototypeOf(insertUser)).toBe(Object.prototype);

      const campaignRes = await db
        .prepare(
          `INSERT INTO campaigns (slug, title, description, type, style, reward_type, question, answers, created_at, updated_at)
           VALUES (?1, ?2, '', 'riddle', 'pool', 'prize', 'Q?', '["A"]', ?3, ?3)
           ON CONFLICT (slug) DO NOTHING RETURNING id`,
        )
        .bind("demo-slug", "Demo", 1000)
        .all<{ id: number }>();

      expect(campaignRes.success).toBe(true);
      expect(campaignRes.results).toEqual([{ id: 1 }]);
      expect(campaignRes.meta.changes).toBe(1);
      expect(campaignRes.meta.last_row_id).toBe(1);
      expect(campaignRes.meta.changed_db).toBe(true);

      // Conflict DO NOTHING -> 0 rows, 0 changes
      const dupRes = await db
        .prepare(
          `INSERT INTO campaigns (slug, title, description, type, style, reward_type, question, answers, created_at, updated_at)
           VALUES (?1, ?2, '', 'riddle', 'pool', 'prize', 'Q?', '["A"]', ?3, ?3)
           ON CONFLICT (slug) DO NOTHING RETURNING id`,
        )
        .bind("demo-slug", "Dup", 1001)
        .all<{ id: number }>();
      expect(dupRes.results).toEqual([]);
      expect(dupRes.meta.changes).toBe(0);
      expect(dupRes.meta.changed_db).toBe(false);

      // SELECT right after DML must report 0 changes
      const selectRes = await db.prepare("SELECT id, slug FROM campaigns WHERE id = ?").bind(1).all();
      expect(selectRes.results).toEqual([{ id: 1, slug: "demo-slug" }]);
      expect(selectRes.meta.changes).toBe(0);
      expect(selectRes.meta.changed_db).toBe(false);

      // first(colName) and missing column error
      const slugCol = await db.prepare("SELECT slug FROM campaigns WHERE id = ?").bind(1).first<string>("slug");
      expect(slugCol).toBe("demo-slug");
      await expect(
        db.prepare("SELECT slug FROM campaigns WHERE id = ?").bind(1).first("no_such_col"),
      ).rejects.toThrow("D1_COLUMN_NOTFOUND");

      // raw() with and without columnNames
      const rawNoCols = await db.prepare("SELECT id, slug FROM campaigns WHERE id = ?").bind(1).raw();
      expect(rawNoCols).toEqual([[1, "demo-slug"]]);
      const rawWithCols = await db
        .prepare("SELECT id, slug FROM campaigns WHERE id = ?")
        .bind(1)
        .raw({ columnNames: true });
      expect(rawWithCols).toEqual([
        ["id", "slug"],
        [1, "demo-slug"],
      ]);

      // Out-of-order bindings (?2, ?3, ?4, ?1)
      const attemptRes = await db
        .prepare("INSERT INTO attempts (campaign_id, user_id, ip, created_at) SELECT id, ?2, ?3, ?4 FROM campaigns WHERE id = ?1")
        .bind(1, 42, "10.0.0.1", 5000)
        .run();
      expect(attemptRes.meta.changes).toBe(1);
    } finally {
      db.close();
    }
  });

  it("executes db.batch() atomically and rolls back all statements on constraint error", async () => {
    const db = SqliteD1Database.open(":memory:");
    try {
      runMigrations(db, MIGRATIONS_DIR);

      const [cRes, sRes] = await db.batch([
        db
          .prepare(
            `INSERT INTO campaigns (slug, title, description, type, style, reward_type, ldc_split_mode, ldc_total_cents, ldc_count, created_at, updated_at)
             VALUES (?1, ?2, '', 'direct', 'pool', 'ldc', 'fixed', 200, 2, ?3, ?3) RETURNING id`,
          )
          .bind("batch-ok", "Batch OK", 1000),
        db
          .prepare(
            `INSERT INTO ldc_slots (campaign_id, seq, amount_cents)
             SELECT c.id, CAST(item.key AS INTEGER) + 1, CAST(item.value AS INTEGER)
             FROM campaigns c, json_each(?2) item WHERE c.slug = ?1`,
          )
          .bind("batch-ok", JSON.stringify([100, 100])),
      ]);
      expect(cRes.results).toEqual([{ id: 1 }]);
      expect(sRes.meta.changes).toBe(2);

      // Second batch inserts a new campaign, then intentionally hits UNIQUE(slug) -> entire batch rolls back
      await expect(
        db.batch([
          db
            .prepare(
              `INSERT INTO campaigns (slug, title, description, type, style, reward_type, created_at, updated_at)
               VALUES (?1, 'Should Rollback', '', 'direct', 'pool', 'prize', 2000, 2000)`,
            )
            .bind("temp-rollback"),
          db
            .prepare(
              `INSERT INTO campaigns (slug, title, description, type, style, reward_type, created_at, updated_at)
               VALUES (?1, 'Duplicate Slug', '', 'direct', 'pool', 'prize', 2000, 2000)`,
            )
            .bind("batch-ok"),
        ]),
      ).rejects.toThrow(/UNIQUE constraint failed: campaigns\.slug/);

      const rolledBack = await db
        .prepare("SELECT id FROM campaigns WHERE slug = ?")
        .bind("temp-rollback")
        .first();
      expect(rolledBack).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("config-loader", () => {
  it("parses .env syntax, merges processEnv overrides, and validates server settings", () => {
    const parsed = parseEnvText(
      [
        "\uFEFF# comment",
        'SITE_NAME="My \\"CDK\\" Site" # trailing comment',
        "export CARD_BRAND='CUSTOM · CDK'",
        "PORT=9090 # inline comment",
        "EMPTY_VAL=",
      ].join("\r\n"),
    );
    expect(parsed).toEqual({
      SITE_NAME: 'My "CDK" Site',
      CARD_BRAND: "CUSTOM · CDK",
      PORT: "9090",
      EMPTY_VAL: "",
    });

    const dir = makeTempDir();
    const cfgPath = join(dir, "config.env");
    writeFileSync(
      cfgPath,
      [
        'HOST="127.0.0.1"',
        'PORT="8787"',
        'DB_PATH="./db/local.sqlite"',
        'SITE_NAME="File Name"',
        'TRUST_PROXY="1"',
        'PUBLIC_ORIGIN="https://cdk.example.com/"',
      ].join("\n"),
      "utf8",
    );

    const loaded = loadLocalConfig({
      cwd: dir,
      processEnv: {
        PORT: "9999",
        SITE_NAME: "Env Override",
      },
    });
    expect(loaded.server.port).toBe(9999);
    expect(loaded.server.host).toBe("127.0.0.1");
    expect(loaded.server.dbPath).toBe(join(dir, "db", "local.sqlite"));
    expect(loaded.server.trustProxy).toBe(true);
    expect(loaded.server.publicOrigin).toBe("https://cdk.example.com");
    expect(loaded.raw.SITE_NAME).toBe("Env Override");

    expect(() => loadLocalConfig({ cwd: dir, processEnv: { PORT: "99999" } })).toThrow(/Invalid PORT/);
    expect(() =>
      loadLocalConfig({ cwd: dir, processEnv: { PUBLIC_ORIGIN: "https://cdk.example.com/sub" } }),
    ).toThrow(/Invalid PUBLIC_ORIGIN/);
    expect(() => loadLocalConfig({ cwd: dir, processEnv: { TRUST_PROXY: "maybe" } })).toThrow(/Invalid TRUST_PROXY/);
  });
});

describe("Local HTTP server end-to-end", () => {
  it("serves static assets with _headers CSP, SPA fallback, ETag, and blocks traversal", async () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.env");
    writeFileSync(
      cfgPath,
      [
        'HOST="127.0.0.1"',
        'PORT="0"',
        `DB_PATH="${join(dir, "test.sqlite")}"`,
        'SITE_NAME="测试福利站"',
        'SITE_SUBTITLE="本地 SQLite 运行中"',
        'SITE_FOOTER="测试页脚"',
        'CARD_BRAND="LOCAL & TEST · CDK"',
        'LDC_SETTLE_INTERVAL_SECONDS="0"',
      ].join("\n"),
      "utf8",
    );

    const app = createLocalServer({ configPath: cfgPath, publicDir: PUBLIC_DIR, migrationsDir: MIGRATIONS_DIR });
    activeServers.push(app);
    const { url } = await app.listen();

    // Home HTML + CSP
    const home = await fetch(`${url}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(home.headers.get("content-security-policy")).toContain("style-src 'self'");
    expect(home.headers.get("x-frame-options")).toBe("DENY");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    const homeHtml = await home.text();
    expect(homeHtml).toContain("<!doctype html>");

    // ETag + 304 + HEAD
    const etag = home.headers.get("etag");
    expect(etag).toBeTruthy();
    const notModified = await fetch(`${url}/`, { headers: { "If-None-Match": etag! } });
    expect(notModified.status).toBe(304);
    const headHome = await fetch(`${url}/`, { method: "HEAD" });
    expect(headHome.status).toBe(200);
    expect(await headHome.text()).toBe("");

    // Direct /admin -> admin.html
    const adminPage = await fetch(`${url}/admin`);
    expect(adminPage.status).toBe(200);
    expect(adminPage.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await adminPage.text()).toContain("admin.js");

    // SPA fallback /c/<slug> -> index.html
    const spa = await fetch(`${url}/c/hello-campaign`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-type")).toContain("text/html");
    expect(await spa.text()).toContain("app.js");

    // Missing file under /assets/ -> 404 (not SPA fallback)
    const missingAsset = await fetch(`${url}/assets/nonexistent.js`);
    expect(missingAsset.status).toBe(404);

    // _headers file must never be exposed
    const rawHeaders = await fetch(`${url}/_headers`);
    expect(rawHeaders.status).toBe(404);

    // Path traversal blocked
    const traversal = await fetch(`${url}/%2e%2e/package.json`);
    expect([400, 404]).toContain(traversal.status);

    // Vendor cache rules from public/_headers
    const threeFile = readdirSync(join(PUBLIC_DIR, "assets/vendor")).find((f) => /^three-r.*\.min\.js$/.test(f));
    expect(threeFile).toBeTruthy();
    const threeRes = await fetch(`${url}/assets/vendor/${threeFile}`);
    expect(threeRes.status).toBe(200);
    expect(threeRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const fontRes = await fetch(`${url}/assets/vendor/fonts/archivo-latin.woff2`);
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("cache-control")).toBe("public, max-age=2592000");

    // Custom branding via /api/me and /api/config
    const me = await readJson<{ user: null; site: Record<string, string> }>(await fetch(`${url}/api/me`));
    expect(me).toEqual({
      user: null,
      site: {
        name: "测试福利站",
        subtitle: "本地 SQLite 运行中",
        footer: "测试页脚",
        card_brand: "LOCAL & TEST · CDK",
      },
    });
    const cfgRes = await readJson(await fetch(`${url}/api/config`));
    expect(cfgRes).toEqual({ site: me.site });
  });

  it("runs full prize, CDK, LDC red-packet, SVG card, and scheduled expiry flows", async () => {
    let failNextPayout = false;
    const payoutRequests: Array<Record<string, unknown>> = [];
    const mockLdc = await startMockLdcServer((payload, req, res) => {
      payoutRequests.push({ ...payload, auth: req.headers.authorization });
      if (failNextPayout) {
        failNextPayout = false;
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error_msg: "收款人不存在" }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          code: 1,
          data: {
            out_trade_no: payload.out_trade_no,
            trade_no: "TRD_" + String(payload.out_trade_no),
          },
        }),
      );
    });

    try {
      const dir = makeTempDir();
      const app = createLocalServer({
        publicDir: PUBLIC_DIR,
        migrationsDir: MIGRATIONS_DIR,
        processEnv: {
          HOST: "127.0.0.1",
          PORT: "0",
          DB_PATH: join(dir, "flow.sqlite"),
          ADMIN_USER_IDS: "1",
          DEV_LOGIN: "1",
          SESSION_SECRET: "local-test-session-secret-0123456789abcdef",
          CARD_BRAND: "LOCAL & CO · CDK",
          LDC_CLIENT_ID: "ldc-client",
          LDC_CLIENT_SECRET: "ldc-secret",
          LDC_API_BASE: mockLdc.url,
          LDC_SETTLE_INTERVAL_SECONDS: "0",
        },
      });
      activeServers.push(app);
      const { url } = await app.listen();

      // Admin dev-login
      const adminLogin = await fetch(`${url}/auth/dev-login?uid=1&username=admin&trust_level=4`, {
        redirect: "manual",
      });
      expect(adminLogin.status).toBe(302);
      const adminCookie = extractCookieHeader(adminLogin);
      expect(adminCookie).toContain("cdk_session=");

      const adminMe = await readJson<{ user: { id: number; is_admin: boolean } }>(
        await fetch(`${url}/api/me`, { headers: { Cookie: adminCookie } }),
      );
      expect(adminMe.user.id).toBe(1);
      expect(adminMe.user.is_admin).toBe(true);

      // Regular user dev-login
      const aliceLogin = await fetch(`${url}/auth/dev-login?uid=2&username=alice&trust_level=2`, {
        redirect: "manual",
      });
      const aliceCookie = extractCookieHeader(aliceLogin);

      const bobLogin = await fetch(`${url}/auth/dev-login?uid=3&username=bob&trust_level=2`, {
        redirect: "manual",
      });
      const bobCookie = extractCookieHeader(bobLogin);

      const adminJson = (path: string, method: string, body?: unknown) =>
        fetch(`${url}${path}`, {
          method,
          headers: {
            Origin: url,
            Cookie: adminCookie,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });

      // 1) Riddle + Prize campaign
      const createRiddle = await adminJson("/api/admin/campaigns", "POST", {
        slug: "riddle-demo",
        title: "本地谜题测试",
        type: "riddle",
        question: "1 + 1 = ?",
        answers: ["2", "two"],
        published: true,
      });
      expect(createRiddle.status).toBe(201);
      const { campaign: riddle } = await readJson<{ campaign: { id: number } }>(createRiddle);

      const addPrizesRes = await adminJson(`/api/admin/campaigns/${riddle.id}/prizes`, "POST", {
        contents: ["PRIZE-AAA", "PRIZE-BBB"],
      });
      expect(addPrizesRes.status).toBe(201);
      expect(await readJson(addPrizesRes)).toEqual({ added: 2 });

      // Wrong answer fails + records attempt, right answer claims prize
      const wrongClaim = await fetch(`${url}/api/campaigns/riddle-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ answer: "3" }),
      });
      expect(wrongClaim.status).toBe(400);

      const okClaim = await fetch(`${url}/api/campaigns/riddle-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ answer: "2" }),
      });
      expect(okClaim.status).toBe(200);
      const okClaimData = await readJson<{ already: boolean; prize: { content: string } }>(okClaim);
      expect(okClaimData.already).toBe(false);
      expect(okClaimData.prize.content).toBe("PRIZE-AAA");

      // 2) CDK campaign
      const createCdk = await adminJson("/api/admin/campaigns", "POST", {
        slug: "cdk-demo",
        title: "CDK 测试",
        type: "cdk",
        published: true,
      });
      expect(createCdk.status).toBe(201);
      const { campaign: cdkCamp } = await readJson<{ campaign: { id: number } }>(createCdk);
      await adminJson(`/api/admin/campaigns/${cdkCamp.id}/prizes`, "POST", { contents: ["KEY-1", "KEY-2"] });
      const genCdks = await adminJson(`/api/admin/campaigns/${cdkCamp.id}/cdks`, "POST", { count: 2 });
      expect(genCdks.status).toBe(201);
      const { codes } = await readJson<{ codes: string[] }>(genCdks);
      expect(codes).toHaveLength(2);

      const cdkClaimAlice = await fetch(`${url}/api/campaigns/cdk-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[0] }),
      });
      expect(cdkClaimAlice.status).toBe(200);
      expect((await readJson<{ prize: { content: string } }>(cdkClaimAlice)).prize.content).toBe("KEY-1");

      const cdkClaimBob = await fetch(`${url}/api/campaigns/cdk-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[0] }),
      });
      expect(cdkClaimBob.status).toBe(409);

      // 3) LDC Red-Packet campaign (paid + failed -> admin retry)
      const createLdc = await adminJson("/api/admin/campaigns", "POST", {
        slug: "ldc-demo",
        title: "LDC 红包测试",
        type: "direct",
        reward_type: "ldc",
        ldc_split_mode: "fixed",
        ldc_total_cents: 500,
        ldc_count: 5,
        published: true,
      });
      expect(createLdc.status).toBe(201);

      const ldcClaimAlice = await fetch(`${url}/api/campaigns/ldc-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: aliceCookie },
      });
      expect(ldcClaimAlice.status).toBe(200);
      const aliceLdc = await readJson<{
        prize: {
          id: number;
          reward_type: string;
          amount_cents: number;
          payout_status: string;
          trade_no: string;
        };
      }>(ldcClaimAlice);
      expect(aliceLdc.prize.reward_type).toBe("ldc");
      expect(aliceLdc.prize.amount_cents).toBe(100);
      expect(aliceLdc.prize.payout_status).toBe("paid");
      expect(aliceLdc.prize.trade_no).toMatch(/^TRD_hb_/);

      // Simulate upstream failure for Bob -> masked hold, then admin retries successfully
      failNextPayout = true;
      const ldcClaimBob = await fetch(`${url}/api/campaigns/ldc-demo/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie },
      });
      expect(ldcClaimBob.status).toBe(200);
      const bobLdc = await readJson<{
        prize: {
          id: number;
          payout_status: string;
          payout_error_code: string;
          amount_cents: number | null;
          content: string | null;
          hold_expires_at: number | null;
        };
      }>(ldcClaimBob);
      expect(bobLdc.prize.payout_status).toBe("failed");
      expect(bobLdc.prize.payout_error_code).toBe("recipient_not_found");
      expect(bobLdc.prize.amount_cents).toBeNull();
      expect(bobLdc.prize.content).toBeNull();
      expect(bobLdc.prize.hold_expires_at).not.toBeNull();

      const adminRetry = await adminJson(`/api/admin/claims/${bobLdc.prize.id}/retry-payout`, "POST", {});
      expect(adminRetry.status).toBe(200);
      expect((await readJson<{ claim: { payout_status: string; hold_expires_at: number | null } }>(adminRetry)).claim)
        .toMatchObject({ payout_status: "paid", hold_expires_at: null });
      expect(payoutRequests).toHaveLength(3);

      // 3b) Voluntary release + anti-camping 0s rollback on SQLite local server
      const createHoldCamp = await adminJson("/api/admin/campaigns", "POST", {
        slug: "ldc-hold-local",
        title: "本地宽限释放",
        type: "direct",
        reward_type: "ldc",
        ldc_split_mode: "fixed",
        ldc_total_cents: 100,
        ldc_count: 1,
        ldc_hold_minutes: 5,
        published: true,
      });
      expect(createHoldCamp.status).toBe(201);
      failNextPayout = true;
      const holdFirst = await fetch(`${url}/api/campaigns/ldc-hold-local/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie },
      });
      expect(holdFirst.status).toBe(200);
      const relRes = await fetch(`${url}/api/campaigns/ldc-hold-local/release`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie },
      });
      expect(relRes.status).toBe(200);
      expect(await readJson(relRes)).toEqual({ ok: true, released: true });

      failNextPayout = true;
      const holdSecond = await fetch(`${url}/api/campaigns/ldc-hold-local/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie },
      });
      expect(holdSecond.status).toBe(409);
      const holdSecondBody = await readJson<{ error: { code: string } }>(holdSecond);
      expect(holdSecondBody.error.code).toBe("recipient_not_found");

      // After activating Credit, Bob wins immediately
      const holdThird = await fetch(`${url}/api/campaigns/ldc-hold-local/claim`, {
        method: "POST",
        headers: { Origin: url, Cookie: bobCookie },
      });
      expect(holdThird.status).toBe(200);
      expect((await readJson<{ prize: { payout_status: string; amount_cents: number } }>(holdThird)).prize)
        .toMatchObject({ payout_status: "paid", amount_cents: 100 });

      // 4) Dynamic SVG Card rendering + XML-escaped CARD_BRAND + HEAD + caching
      const cardRes = await fetch(`${url}/card/ldc-demo.svg`);
      expect(cardRes.status).toBe(200);
      expect(cardRes.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(cardRes.headers.get("cache-control")).toBe("public, max-age=20");
      const svg = await cardRes.text();
      expect(svg).toContain("LOCAL &amp; CO · CDK");
      expect(svg).toContain("<svg");

      const headCard = await fetch(`${url}/card/ldc-demo.svg`, { method: "HEAD" });
      expect(headCard.status).toBe(200);
      expect(await headCard.text()).toBe("");

      // Update campaign title directly in DB and verify 20s in-memory fallback cache serves cached SVG
      await app.db.prepare("UPDATE campaigns SET title = ? WHERE slug = ?").bind("已改名标题", "ldc-demo").run();
      const cachedSvg = await (await fetch(`${url}/card/ldc-demo.svg`)).text();
      expect(cachedSvg).toBe(svg);

      // 5) Scheduled expiry settlement
      const now = Date.now();
      const createExpired = await adminJson("/api/admin/campaigns", "POST", {
        slug: "ldc-expiring",
        title: "已过期红包",
        type: "direct",
        reward_type: "ldc",
        ldc_split_mode: "fixed",
        ldc_total_cents: 300,
        ldc_count: 3,
        ends_at: now - 10_000,
        published: true,
      });
      expect(createExpired.status).toBe(201);
      const { campaign: expiring } = await readJson<{ campaign: { id: number; closed_at: number | null } }>(
        createExpired,
      );
      expect(expiring.closed_at).toBeNull();

      await app.runScheduled();

      const afterSettle = await readJson<{
        campaign: { closed_at: number | null; close_reason: string; stats: { ldc: { reclaimed_cents: number } } };
      }>(await adminJson(`/api/admin/campaigns/${expiring.id}`, "GET"));
      expect(afterSettle.campaign.closed_at).not.toBeNull();
      expect(afterSettle.campaign.close_reason).toBe("expired");
      expect(afterSettle.campaign.stats.ldc.reclaimed_cents).toBe(300);

      // 6) Logout preserves multiple Set-Cookie headers
      const logoutRes = await fetch(`${url}/auth/logout`, {
        method: "POST",
        headers: { Origin: url, Cookie: aliceCookie },
      });
      expect(logoutRes.status).toBe(204);
      expect(logoutRes.headers.getSetCookie().length).toBe(2);
    } finally {
      await mockLdc.close();
    }
  });

  it("honors TRUST_PROXY, PUBLIC_ORIGIN, and ALLOW_HTTP semantics", async () => {
    const dir = makeTempDir();

    // Case 1: TRUST_PROXY=0, ALLOW_HTTP unset -> non-localhost Host redirects to HTTPS
    const strictApp = createLocalServer({
      publicDir: PUBLIC_DIR,
      migrationsDir: MIGRATIONS_DIR,
      processEnv: {
        HOST: "127.0.0.1",
        PORT: "0",
        DB_PATH: join(dir, "strict.sqlite"),
        LINUXDO_CLIENT_ID: "oauth-id",
        SESSION_SECRET: "secret-1234567890",
        TRUST_PROXY: "0",
        LDC_SETTLE_INTERVAL_SECONDS: "0",
      },
    });
    activeServers.push(strictApp);
    const strictAddr = await strictApp.listen();

    const redirectRes = await rawHttpRequest(strictAddr.url, "/api/me", {
      Host: "lan.example.com",
      "X-Forwarded-Proto": "https", // must be ignored when TRUST_PROXY=0
    });
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.location).toBe("https://lan.example.com/api/me");

    // Case 2: ALLOW_HTTP=1 -> allows plain HTTP on non-localhost Host & omits Secure cookie flag
    const httpApp = createLocalServer({
      publicDir: PUBLIC_DIR,
      migrationsDir: MIGRATIONS_DIR,
      processEnv: {
        HOST: "127.0.0.1",
        PORT: "0",
        DB_PATH: join(dir, "http.sqlite"),
        LINUXDO_CLIENT_ID: "oauth-id",
        SESSION_SECRET: "secret-1234567890",
        ALLOW_HTTP: "1",
        LDC_SETTLE_INTERVAL_SECONDS: "0",
      },
    });
    activeServers.push(httpApp);
    const httpAddr = await httpApp.listen();

    const okHttp = await rawHttpRequest(httpAddr.url, "/api/me", {
      Host: "192.168.1.50:8787",
    });
    expect(okHttp.status).toBe(200);

    const httpLogin = await rawHttpRequest(httpAddr.url, "/auth/login", {
      Host: "192.168.1.50:8787",
    });
    expect(httpLogin.status).toBe(302);
    expect(String(httpLogin.headers.location)).toContain(
      encodeURIComponent("http://192.168.1.50:8787/auth/callback"),
    );
    const httpCookies = httpLogin.headers["set-cookie"] ?? [];
    expect(Array.isArray(httpCookies) ? httpCookies[0] : httpCookies).not.toContain("; Secure");

    // Case 3: TRUST_PROXY=1 -> uses X-Forwarded-Proto & X-Forwarded-Host + Secure cookie
    const proxyApp = createLocalServer({
      publicDir: PUBLIC_DIR,
      migrationsDir: MIGRATIONS_DIR,
      processEnv: {
        HOST: "127.0.0.1",
        PORT: "0",
        DB_PATH: join(dir, "proxy.sqlite"),
        LINUXDO_CLIENT_ID: "oauth-id",
        SESSION_SECRET: "secret-1234567890",
        TRUST_PROXY: "1",
        LDC_SETTLE_INTERVAL_SECONDS: "0",
      },
    });
    activeServers.push(proxyApp);
    const proxyAddr = await proxyApp.listen();

    const proxyLogin = await fetch(`${proxyAddr.url}/auth/login`, {
      redirect: "manual",
      headers: {
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "proxy.example.com",
      },
    });
    expect(proxyLogin.status).toBe(302);
    expect(proxyLogin.headers.get("location")).toContain(
      encodeURIComponent("https://proxy.example.com/auth/callback"),
    );
    expect(proxyLogin.headers.getSetCookie()[0]).toContain("; Secure");

    // Case 4: PUBLIC_ORIGIN overrides request host/proto
    const originApp = createLocalServer({
      publicDir: PUBLIC_DIR,
      migrationsDir: MIGRATIONS_DIR,
      processEnv: {
        HOST: "127.0.0.1",
        PORT: "0",
        DB_PATH: join(dir, "origin.sqlite"),
        LINUXDO_CLIENT_ID: "oauth-id",
        SESSION_SECRET: "secret-1234567890",
        PUBLIC_ORIGIN: "https://public.example.com",
        LDC_SETTLE_INTERVAL_SECONDS: "0",
      },
    });
    activeServers.push(originApp);
    const originAddr = await originApp.listen();

    const originLogin = await fetch(`${originAddr.url}/auth/login`, { redirect: "manual" });
    expect(originLogin.status).toBe(302);
    expect(originLogin.headers.get("location")).toContain(
      encodeURIComponent("https://public.example.com/auth/callback"),
    );
    expect(originLogin.headers.getSetCookie()[0]).toContain("; Secure");
  });
});

describe("scripts/sync-config.mjs", () => {
  it("generates .dev.vars and wrangler.local.jsonc without leaking secrets or corrupting /* strings", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.env");
    const devVarsOut = join(dir, ".dev.vars");
    const wranglerOut = join(dir, "wrangler.local.jsonc");

    writeFileSync(
      cfgPath,
      [
        'SITE_NAME="开源福利站"',
        'SITE_SUBTITLE="一起领福利"',
        'SITE_FOOTER="社区维护"',
        'CARD_BRAND="OPEN · CDK"',
        'ADMIN_USER_IDS="1001,1002"',
        'LINUXDO_CLIENT_ID="ld-client-id"',
        'LINUXDO_CLIENT_SECRET="ld-super-secret"',
        'SESSION_SECRET="session-super-secret"',
        'DEV_LOGIN=""',
        'ALLOW_HTTP=""',
        'LDC_CLIENT_ID="ldc-id"',
        'LDC_CLIENT_SECRET="ldc-super-secret"',
        'LDC_HOLD_GRACE_MINUTES="15"',
        'CF_WORKER_NAME="my-cdk-worker"',
        'CF_D1_DATABASE_NAME="my-cdk-db"',
        'CF_D1_DATABASE_ID="11111111-2222-3333-4444-555555555555"',
        'CF_ROUTE_PATTERN="cdk.example.com/*"',
        'CF_ZONE_NAME="example.com"',
        'CF_WORKERS_DEV="false"',
      ].join("\n"),
      "utf8",
    );

    const res = syncConfig({
      rootDir: PROJECT_ROOT,
      configPath: cfgPath,
      devVarsOut,
      wranglerOut,
    });

    expect(res.needsRealDbId).toBe(false);
    expect(res.hasLdc).toBe(true);

    const devVarsText = readFileSync(devVarsOut, "utf8");
    const parsedDevVars = parseEnvText(devVarsText);
    expect(parsedDevVars.SITE_NAME).toBe("开源福利站");
    expect(parsedDevVars.CARD_BRAND).toBe("OPEN · CDK");
    expect(parsedDevVars.LINUXDO_CLIENT_SECRET).toBe("ld-super-secret");
    expect(parsedDevVars.SESSION_SECRET).toBe("session-super-secret");
    expect(parsedDevVars.LDC_CLIENT_SECRET).toBe("ldc-super-secret");
    expect(parsedDevVars.LDC_HOLD_GRACE_MINUTES).toBe("15");

    const wranglerRaw = readFileSync(wranglerOut, "utf8");
    // Secrets must NEVER appear in wrangler.local.jsonc
    expect(wranglerRaw).not.toContain("ld-super-secret");
    expect(wranglerRaw).not.toContain("session-super-secret");
    expect(wranglerRaw).not.toContain("ldc-super-secret");

    const parsedWrangler = JSON.parse(stripJsoncComments(wranglerRaw));
    expect(parsedWrangler.name).toBe("my-cdk-worker");
    expect(parsedWrangler.workers_dev).toBe(false);
    expect(parsedWrangler.routes).toEqual([{ pattern: "cdk.example.com/*", zone_name: "example.com" }]);
    expect(parsedWrangler.assets.run_worker_first).toEqual(["/api/*", "/auth/*", "/card/*"]);
    expect(parsedWrangler.d1_databases[0]).toMatchObject({
      binding: "DB",
      database_name: "my-cdk-db",
      database_id: "11111111-2222-3333-4444-555555555555",
    });
    expect(parsedWrangler.vars).toEqual({
      ADMIN_USER_IDS: "1001,1002",
      SITE_NAME: "开源福利站",
      SITE_SUBTITLE: "一起领福利",
      SITE_FOOTER: "社区维护",
      CARD_BRAND: "OPEN · CDK",
      LDC_HOLD_GRACE_MINUTES: "15",
    });

    // CLI dry-run smoke test
    const cli = spawnSync(
      process.execPath,
      [
        join(PROJECT_ROOT, "scripts/sync-config.mjs"),
        "--config",
        cfgPath,
        "--dev-vars-out",
        join(dir, "dry.dev.vars"),
        "--wrangler-out",
        join(dir, "dry.wrangler.jsonc"),
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("wrangler deploy -c wrangler.local.jsonc");
  });
});

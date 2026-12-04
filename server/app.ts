import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index";
import type { Env } from "../src/types";
import { createAssetsFetcher } from "./assets";
import { buildWorkerEnv, loadLocalConfig, type LoadedLocalConfig } from "./config-loader";
import { runMigrations, SqliteD1Database, type MigrationResult } from "./sqlite-d1";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SHUTDOWN_WAIT_MS = 5_000;

export function defaultProjectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function normalizeIp(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

function sanitizeHost(raw: string | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0].trim();
  if (!first || /[\s/\\@]/.test(first)) return null;
  try {
    const parsed = new URL("http://" + first);
    return parsed.host || null;
  } catch {
    return null;
  }
}

function resolveRequestOrigin(
  req: IncomingMessage,
  publicOrigin: string | null,
  trustProxy: boolean,
  fallbackHost: string,
  fallbackPort: number,
): string {
  if (publicOrigin) return publicOrigin;

  let proto = "http";
  let host: string | null = null;

  if (trustProxy) {
    const rawProto = req.headers["x-forwarded-proto"];
    const firstProto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0].trim().toLowerCase();
    if (firstProto === "http" || firstProto === "https") {
      proto = firstProto;
    }
    const rawForwardedHost = req.headers["x-forwarded-host"];
    host = sanitizeHost(Array.isArray(rawForwardedHost) ? rawForwardedHost[0] : rawForwardedHost);
  }

  if (!host) {
    host = sanitizeHost(req.headers.host);
  }
  if (!host) {
    const safeHost = fallbackHost === "0.0.0.0" || fallbackHost === "::" ? "127.0.0.1" : fallbackHost;
    const formattedHost = safeHost.includes(":") && !safeHost.startsWith("[") ? `[${safeHost}]` : safeHost;
    host = `${formattedHost}:${fallbackPort}`;
  }

  return `${proto}://${host}`;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum size");
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolveBody(new Uint8Array(0));
      } else {
        const merged = Buffer.concat(chunks, total);
        resolveBody(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
      }
    });

    req.on("error", (err) => fail(err));
    req.on("aborted", () => fail(new Error("Request aborted")));
  });
}

async function toWebRequest(
  req: IncomingMessage,
  publicOrigin: string | null,
  trustProxy: boolean,
  fallbackHost: string,
  fallbackPort: number,
): Promise<Request> {
  const rawUrl = req.url ?? "/";
  const pathWithQuery = rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl;
  const origin = resolveRequestOrigin(req, publicOrigin, trustProxy, fallbackHost, fallbackPort);
  const fullUrl = new URL(origin + pathWithQuery);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  if (trustProxy) {
    if (!headers.get("CF-Connecting-IP")) {
      const forwardedFor = headers.get("X-Forwarded-For")?.split(",")[0];
      const clientIp =
        normalizeIp(forwardedFor) ??
        normalizeIp(headers.get("X-Real-IP") ?? undefined) ??
        normalizeIp(req.socket.remoteAddress);
      if (clientIp) headers.set("CF-Connecting-IP", clientIp);
    }
  } else {
    const remoteIp = normalizeIp(req.socket.remoteAddress);
    if (remoteIp) {
      headers.set("CF-Connecting-IP", remoteIp);
    } else {
      headers.delete("CF-Connecting-IP");
    }
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return new Request(fullUrl.href, { method, headers });
  }

  const bodyBytes = await readRequestBody(req, MAX_BODY_BYTES);
  return new Request(fullUrl.href, {
    method,
    headers,
    body: bodyBytes.byteLength === 0 && !headers.has("content-type") ? undefined : bodyBytes,
  });
}

async function writeWebResponse(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;

  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [];
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    res.setHeader(key, value);
  });

  if ((req.method ?? "GET").toUpperCase() === "HEAD" || response.body === null) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(value)) {
          await new Promise<void>((resolveDrain) => res.once("drain", resolveDrain));
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  res.end();
}

export interface CreateLocalServerOptions {
  config?: LoadedLocalConfig;
  configPath?: string;
  cwd?: string;
  processEnv?: NodeJS.ProcessEnv;
  publicDir?: string;
  migrationsDir?: string;
}

export interface LocalServerHandle {
  readonly server: Server;
  readonly db: SqliteD1Database;
  readonly env: Env;
  readonly config: LoadedLocalConfig;
  readonly migrations: MigrationResult;
  readonly address: () => { host: string; port: number; url: string };
  listen: () => Promise<{ host: string; port: number; url: string }>;
  runScheduled: () => Promise<void>;
  close: () => Promise<void>;
}

export function createLocalServer(options: CreateLocalServerOptions = {}): LocalServerHandle {
  const rootDir = defaultProjectRoot();
  const cwd = options.cwd ?? process.cwd();
  const config =
    options.config ??
    loadLocalConfig({
      configPath: options.configPath,
      cwd,
      processEnv: options.processEnv,
    });

  const publicDir = options.publicDir ?? resolve(rootDir, "public");
  const migrationsDir = options.migrationsDir ?? resolve(rootDir, "migrations");

  const db = SqliteD1Database.open(config.server.dbPath);
  let migrations: MigrationResult;
  try {
    migrations = runMigrations(db, migrationsDir);
  } catch (error) {
    db.close();
    throw error;
  }

  const assets = createAssetsFetcher(publicDir);
  const env = buildWorkerEnv(config.raw, db, assets);

  const pendingWaitUntil = new Set<Promise<unknown>>();
  const createCtx = (): ExecutionContext =>
    ({
      waitUntil(promise: Promise<unknown>) {
        const tracked = Promise.resolve(promise)
          .catch((error) => {
            console.error("Background waitUntil task failed:", error);
          })
          .finally(() => {
            pendingWaitUntil.delete(tracked);
          });
        pendingWaitUntil.add(tracked);
      },
      passThroughOnException() {
        // No-op in standalone Node.js runtime.
      },
      props: {},
    }) as ExecutionContext;

  let listenHost = config.server.host;
  let listenPort = config.server.port;

  const server = createServer((req, res) => {
    void (async () => {
      let webReq: Request;
      try {
        webReq = await toWebRequest(
          req,
          config.server.publicOrigin,
          config.server.trustProxy,
          listenHost,
          listenPort,
        );
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          res.statusCode = 413;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify({ error: { code: "payload_too_large", message: "请求体过大。" } }));
          return;
        }
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({ error: { code: "bad_request", message: "无效的请求。" } }));
        return;
      }

      try {
        const response = await worker.fetch(
          webReq as unknown as Parameters<typeof worker.fetch>[0],
          env,
          createCtx(),
        );
        await writeWebResponse(req, res, response as unknown as Response);
      } catch (error) {
        console.error("Unhandled local server error:", error);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify({ error: { code: "server_error", message: "服务暂时不可用，请稍后再试。" } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });

  let settleRunning = false;
  const runScheduled = async (): Promise<void> => {
    if (settleRunning) return;
    settleRunning = true;
    try {
      const controller = {
        scheduledTime: Date.now(),
        cron: `*/${Math.max(1, Math.round(config.server.ldcSettleIntervalSeconds / 60))} * * * *`,
        noRetry() {
          // No-op in standalone Node.js runtime.
        },
      } as ScheduledController;
      await worker.scheduled(controller, env, createCtx());
    } finally {
      settleRunning = false;
    }
  };

  let settleTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const getAddress = () => {
    const addr = server.address();
    if (addr && typeof addr === "object") {
      const info = addr as AddressInfo;
      const host = info.address;
      const port = info.port;
      const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      const formattedHost =
        displayHost.includes(":") && !displayHost.startsWith("[") ? `[${displayHost}]` : displayHost;
      return { host, port, url: `http://${formattedHost}:${port}` };
    }
    const formattedHost =
      listenHost.includes(":") && !listenHost.startsWith("[") ? `[${listenHost}]` : listenHost;
    return { host: listenHost, port: listenPort, url: `http://${formattedHost}:${listenPort}` };
  };

  const listen = (): Promise<{ host: string; port: number; url: string }> =>
    new Promise((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const info = getAddress();
        listenHost = info.host;
        listenPort = info.port;

        if (config.server.ldcSettleIntervalSeconds > 0 && !settleTimer) {
          settleTimer = setInterval(() => {
            void runScheduled().catch((error) => {
              console.error("Scheduled LDC settlement failed:", error);
            });
          }, config.server.ldcSettleIntervalSeconds * 1000);
          settleTimer.unref();
        }

        resolveListen(info);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.server.port, config.server.host);
    });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    if (settleTimer) {
      clearInterval(settleTimer);
      settleTimer = null;
    }

    if (server.listening) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        if (typeof server.closeIdleConnections === "function") {
          server.closeIdleConnections();
        }
      });
    }

    if (pendingWaitUntil.size > 0) {
      await Promise.race([
        Promise.allSettled([...pendingWaitUntil]),
        new Promise<void>((resolveTimeout) => {
          const timer = setTimeout(resolveTimeout, SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
    }

    db.close();
  };

  return {
    server,
    db,
    env,
    config,
    migrations,
    address: getAddress,
    listen,
    runScheduled,
    close,
  };
}

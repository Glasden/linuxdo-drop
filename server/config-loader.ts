import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { WORKER_CONFIG_KEYS, type WorkerConfigKey } from "../src/config";
import type { Env } from "../src/types";

export { WORKER_CONFIG_KEYS, type WorkerConfigKey };

export interface LocalServerSettings {
  host: string;
  port: number;
  dbPath: string;
  publicOrigin: string | null;
  trustProxy: boolean;
  ldcSettleIntervalSeconds: number;
  configPath: string | null;
}

export interface LoadedLocalConfig {
  raw: Record<string, string>;
  server: LocalServerSettings;
}

export interface LoadConfigOptions {
  configPath?: string;
  cwd?: string;
  processEnv?: NodeJS.ProcessEnv;
}

function unescapeDoubleQuoted(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[++i];
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        default:
          out += "\\" + next;
          break;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseQuotedValue(raw: string, quote: '"' | "'", lineNo: number): string {
  let end = -1;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"' && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) {
      end = i;
      break;
    }
  }
  if (end === -1) {
    throw new Error(`Invalid config syntax at line ${lineNo}: unterminated ${quote} string`);
  }
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith("#")) {
    throw new Error(`Invalid config syntax at line ${lineNo}: unexpected trailing characters after quoted value`);
  }
  const inner = raw.slice(1, end);
  return quote === '"' ? unescapeDoubleQuoted(inner) : inner;
}

function parseUnquotedValue(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function parseEnvText(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    let line = lines[idx].trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ") || line.startsWith("export\t")) {
      line = line.slice(6).trim();
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      throw new Error(`Invalid config syntax at line ${lineNo}: expected KEY=VALUE`);
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid config key "${key}" at line ${lineNo}`);
    }
    const rawVal = line.slice(eqIndex + 1).trim();
    if (!rawVal) {
      result[key] = "";
    } else if (rawVal[0] === '"' || rawVal[0] === "'") {
      result[key] = parseQuotedValue(rawVal, rawVal[0], lineNo);
    } else {
      result[key] = parseUnquotedValue(rawVal);
    }
  }

  return result;
}

export function parseConfigArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      const next = argv[i + 1];
      if (!next) throw new Error("--config requires a file path");
      return next;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (!value) throw new Error("--config requires a file path");
      return value;
    }
  }
  return undefined;
}

function resolveConfigFile(options: LoadConfigOptions): string | null {
  const cwd = options.cwd ?? process.cwd();
  const procEnv = options.processEnv ?? process.env;
  const explicit = options.configPath?.trim() || procEnv.CONFIG_FILE?.trim();
  if (explicit) {
    const resolved = resolve(cwd, explicit);
    if (!existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return resolved;
  }

  for (const candidate of ["config.env", ".env"]) {
    const resolved = resolve(cwd, candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

function parsePort(raw: string | undefined): number {
  const text = (raw ?? "").trim();
  if (!text) return 8787;
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid PORT "${text}": must be an integer between 0 and 65535`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Invalid PORT "${text}": must be an integer between 0 and 65535`);
  }
  return value;
}

function parseTrustProxy(raw: string | undefined): boolean {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text || text === "0" || text === "false") return false;
  if (text === "1" || text === "true") return true;
  throw new Error(`Invalid TRUST_PROXY "${raw}": expected "0", "1", "true", or "false"`);
}

function parsePublicOrigin(raw: string | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`Invalid PUBLIC_ORIGIN "${text}": must be a valid http(s) origin URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid PUBLIC_ORIGIN "${text}": protocol must be http: or https:`);
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error(`Invalid PUBLIC_ORIGIN "${text}": must not include a path, query string, or hash`);
  }
  return parsed.origin;
}

function parseSettleInterval(raw: string | undefined): number {
  const text = (raw ?? "").trim();
  if (!text) return 300;
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid LDC_SETTLE_INTERVAL_SECONDS "${text}": must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid LDC_SETTLE_INTERVAL_SECONDS "${text}": must be a non-negative integer`);
  }
  return value;
}

export function loadLocalConfig(options: LoadConfigOptions = {}): LoadedLocalConfig {
  const cwd = options.cwd ?? process.cwd();
  const procEnv = options.processEnv ?? process.env;
  const configPath = resolveConfigFile({ ...options, cwd, processEnv: procEnv });

  const merged: Record<string, string> = {};
  if (configPath) {
    Object.assign(merged, parseEnvText(readFileSync(configPath, "utf8")));
  }

  for (const [key, value] of Object.entries(procEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  const host = (merged.HOST ?? "").trim() || "127.0.0.1";
  const port = parsePort(merged.PORT);
  const rawDbPath = (merged.DB_PATH ?? "").trim() || "./data/cdk.sqlite";
  const dbPath =
    rawDbPath === ":memory:" || rawDbPath.startsWith("file::memory:")
      ? rawDbPath
      : resolve(cwd, rawDbPath);
  const publicOrigin = parsePublicOrigin(merged.PUBLIC_ORIGIN);
  const trustProxy = parseTrustProxy(merged.TRUST_PROXY);
  const ldcSettleIntervalSeconds = parseSettleInterval(merged.LDC_SETTLE_INTERVAL_SECONDS);

  return {
    raw: merged,
    server: {
      host,
      port,
      dbPath,
      publicOrigin,
      trustProxy,
      ldcSettleIntervalSeconds,
      configPath,
    },
  };
}

export function buildWorkerEnv(
  raw: Record<string, string>,
  db: D1Database,
  assets: Fetcher,
): Env {
  const env: Env = {
    DB: db,
    ASSETS: assets,
  };
  for (const key of WORKER_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
      env[key] = raw[key];
    }
  }
  return env;
}

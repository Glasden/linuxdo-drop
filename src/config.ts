import { positiveInteger } from "./http";
import type { Env } from "./types";

export const DEFAULT_SITE_NAME = "LINUX DO Drop";
export const DEFAULT_SITE_SUBTITLE = "每一颗都是一份福利";
export const DEFAULT_SITE_FOOTER = "LINUX DO 网友福利站";
export const DEFAULT_CARD_BRAND = "LINUX DO · DROP";
export const DEFAULT_LDC_API_BASE = "https://credit.linux.do";
export const DEFAULT_LDC_HOLD_GRACE_MINUTES = 10;
export const LDC_HOLD_MIN_MINUTES = 1;
export const LDC_HOLD_MAX_MINUTES = 1440;

export type WorkerConfigKey = Exclude<keyof Env, "DB" | "ASSETS">;
export type WorkerConfigInput = Partial<Record<WorkerConfigKey, string | undefined>>;

export interface WorkerConfigField {
  readonly key: WorkerConfigKey;
  readonly group: "site" | "auth" | "ldc";
  readonly secret: boolean;
  readonly defaultValue?: string;
}

export const WORKER_CONFIG_FIELDS = [
  { key: "SITE_NAME", group: "site", secret: false, defaultValue: DEFAULT_SITE_NAME },
  { key: "SITE_SUBTITLE", group: "site", secret: false, defaultValue: DEFAULT_SITE_SUBTITLE },
  { key: "SITE_FOOTER", group: "site", secret: false, defaultValue: DEFAULT_SITE_FOOTER },
  { key: "CARD_BRAND", group: "site", secret: false, defaultValue: DEFAULT_CARD_BRAND },
  { key: "ADMIN_USER_IDS", group: "auth", secret: false, defaultValue: "" },
  { key: "LINUXDO_CLIENT_ID", group: "auth", secret: true },
  { key: "LINUXDO_CLIENT_SECRET", group: "auth", secret: true },
  { key: "SESSION_SECRET", group: "auth", secret: true },
  { key: "DEV_LOGIN", group: "auth", secret: false, defaultValue: "" },
  { key: "ALLOW_HTTP", group: "auth", secret: false, defaultValue: "" },
  { key: "LDC_CLIENT_ID", group: "ldc", secret: true },
  { key: "LDC_CLIENT_SECRET", group: "ldc", secret: true },
  { key: "LDC_API_BASE", group: "ldc", secret: false, defaultValue: DEFAULT_LDC_API_BASE },
  { key: "LDC_HOLD_GRACE_MINUTES", group: "ldc", secret: false, defaultValue: String(DEFAULT_LDC_HOLD_GRACE_MINUTES) },
] as const satisfies readonly WorkerConfigField[];

export const WORKER_CONFIG_KEYS = WORKER_CONFIG_FIELDS.map(
  (field) => field.key,
) as readonly WorkerConfigKey[];

export interface SiteConfig {
  name: string;
  subtitle: string;
  footer: string;
  cardBrand: string;
}

export interface PublicSiteConfig {
  name: string;
  subtitle: string;
  footer: string;
  card_brand: string;
}

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  devLogin: boolean;
  allowHttp: boolean;
  adminUserIds: Set<number>;
}

export interface LdcConfig {
  clientId: string;
  clientSecret: string;
  apiBase: string;
  configured: boolean;
  holdGraceMinutes: number;
  holdGraceMs: number;
}

export const DEFAULT_SITE_CONFIG: Readonly<SiteConfig> = {
  name: DEFAULT_SITE_NAME,
  subtitle: DEFAULT_SITE_SUBTITLE,
  footer: DEFAULT_SITE_FOOTER,
  cardBrand: DEFAULT_CARD_BRAND,
};

function clean(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function getSiteConfig(env: WorkerConfigInput): SiteConfig {
  return {
    name: clean(env.SITE_NAME) || DEFAULT_SITE_NAME,
    subtitle: clean(env.SITE_SUBTITLE) || DEFAULT_SITE_SUBTITLE,
    footer: clean(env.SITE_FOOTER) || DEFAULT_SITE_FOOTER,
    cardBrand: clean(env.CARD_BRAND) || DEFAULT_CARD_BRAND,
  };
}

export function serializeSiteConfig(site: SiteConfig): PublicSiteConfig {
  return {
    name: site.name,
    subtitle: site.subtitle,
    footer: site.footer,
    card_brand: site.cardBrand,
  };
}

export function parseAdminUserIds(configured: string | undefined): Set<number> {
  const ids = new Set<number>();
  for (const entry of (configured ?? "").split(",")) {
    const id = positiveInteger(entry.trim());
    if (id !== null) ids.add(id);
  }
  return ids;
}

export function isAdminUserId(userId: number, envOrIds: WorkerConfigInput | string | undefined): boolean {
  const configured = typeof envOrIds === "string" || envOrIds === undefined
    ? envOrIds
    : envOrIds.ADMIN_USER_IDS;
  return parseAdminUserIds(configured).has(userId);
}

export function isDevLoginEnabled(env: WorkerConfigInput): boolean {
  return clean(env.DEV_LOGIN) === "1";
}

export function isHttpAllowed(env: WorkerConfigInput): boolean {
  return clean(env.ALLOW_HTTP) === "1";
}

export function getAuthConfig(env: WorkerConfigInput): AuthConfig {
  return {
    clientId: clean(env.LINUXDO_CLIENT_ID),
    clientSecret: clean(env.LINUXDO_CLIENT_SECRET),
    sessionSecret: clean(env.SESSION_SECRET),
    devLogin: isDevLoginEnabled(env),
    allowHttp: isHttpAllowed(env),
    adminUserIds: parseAdminUserIds(env.ADMIN_USER_IDS),
  };
}

export function parseLdcHoldGraceMinutes(value: string | undefined): number {
  const parsed = positiveInteger(clean(value));
  if (parsed !== null && parsed >= LDC_HOLD_MIN_MINUTES && parsed <= LDC_HOLD_MAX_MINUTES) {
    return parsed;
  }
  return DEFAULT_LDC_HOLD_GRACE_MINUTES;
}

export function getLdcConfig(env: WorkerConfigInput): LdcConfig {
  const clientId = clean(env.LDC_CLIENT_ID);
  const clientSecret = clean(env.LDC_CLIENT_SECRET);
  const apiBase = clean(env.LDC_API_BASE).replace(/\/+$/, "") || DEFAULT_LDC_API_BASE;
  const holdGraceMinutes = parseLdcHoldGraceMinutes(env.LDC_HOLD_GRACE_MINUTES);
  return {
    clientId,
    clientSecret,
    apiBase,
    configured: Boolean(clientId && clientSecret),
    holdGraceMinutes,
    holdGraceMs: holdGraceMinutes * 60_000,
  };
}

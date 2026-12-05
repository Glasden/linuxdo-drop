import { DEFAULT_LDC_API_BASE, getLdcConfig } from "./config";
import { HttpError, isObject } from "./http";
import type {
  AmbiguousPayoutErrorCode,
  DefinitePayoutErrorCode,
  Env,
  LdcSplitMode,
  PayoutStatus,
} from "./types";

export { DEFAULT_LDC_API_BASE };
export const LDC_MIN_COUNT = 1;
export const LDC_MAX_COUNT = 1000;
export const LDC_MAX_TOTAL_CENTS = 100_000_000;
export const LDC_REQUEST_TIMEOUT_MS = 15_000;
export const STALE_PENDING_MS = 60_000;
export const USER_RETRY_COOLDOWN_MS = 10_000;

export const RECLAIMED_CENTS_SQL = `(
  COALESCE((
    SELECT SUM(s.amount_cents)
    FROM ldc_slots s
    WHERE s.campaign_id = campaigns.id
      AND NOT EXISTS (SELECT 1 FROM claims cl WHERE cl.ldc_slot_id = s.id)
  ), 0)
  +
  COALESCE((
    SELECT SUM(cl.ldc_amount_cents)
    FROM claims cl
    WHERE cl.campaign_id = campaigns.id
      AND cl.payout_status = 'cancelled'
  ), 0)
)`;

export function expiredHoldPredicate(alias: string, nowParam: string): string {
  return `(${alias}.payout_status = 'failed' AND ${alias}.payout_error_code = 'recipient_not_found' AND ${alias}.hold_exempt = 0 AND ${alias}.hold_expires_at IS NOT NULL AND ${alias}.hold_expires_at <= ${nowParam})`;
}

export function activeHoldPredicate(alias: string, nowParam: string): string {
  return `(${alias}.payout_status = 'failed' AND ${alias}.payout_error_code = 'recipient_not_found' AND ${alias}.hold_exempt = 0 AND ${alias}.hold_expires_at IS NOT NULL AND ${alias}.hold_expires_at > ${nowParam})`;
}

export interface ReleaseExpiredLdcHoldsResult {
  released: number;
  campaignIds: number[];
}

export interface ApplyPayoutOptions {
  now?: number;
  holdExpiresAt?: number | null;
  attempt?: number;
}

const encoder = new TextEncoder();

function base64Utf8(value: string): string {
  const bytes = encoder.encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function isLdcConfigured(env: Env): boolean {
  return getLdcConfig(env).configured;
}

export function ldcUnconfiguredError(): HttpError {
  return new HttpError(503, "ldc_unconfigured", "LDC 发放尚未配置，请联系管理员。");
}

export function formatLdcCents(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new RangeError("Invalid centi-LDC amount: " + cents);
  }
  const whole = Math.floor(cents / 100);
  const frac = cents % 100;
  return `${whole}.${String(frac).padStart(2, "0")}`;
}

export function formatLdcDisplay(cents: number): string {
  return formatLdcCents(cents) + " LDC";
}

function randomInt(min: number, max: number): number {
  if (min >= max) return min;
  const range = max - min + 1;
  const limit = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return min + (buf[0] % range);
  }
}

export function generateLdcSlots(mode: LdcSplitMode, totalCents: number, count: number): number[] {
  if (!Number.isInteger(count) || count < LDC_MIN_COUNT || count > LDC_MAX_COUNT) {
    throw new RangeError("Invalid LDC slot count");
  }
  if (!Number.isInteger(totalCents) || totalCents < count || totalCents > LDC_MAX_TOTAL_CENTS) {
    throw new RangeError("Invalid LDC total cents");
  }
  if (mode === "fixed") {
    if (totalCents % count !== 0) {
      throw new RangeError("Fixed LDC total must be divisible by count");
    }
    const unit = totalCents / count;
    return Array.from({ length: count }, () => unit);
  }

  const slots: number[] = [];
  let rem = totalCents;
  for (let i = 0; i < count - 1; i++) {
    const k = count - i;
    const hi = Math.min(rem - (k - 1), Math.max(1, Math.ceil((2 * rem) / k) - 1));
    const pick = randomInt(1, hi);
    slots.push(pick);
    rem -= pick;
  }
  slots.push(rem);

  for (let i = slots.length - 1; i > 0; i--) {
    const j = randomInt(0, i);
    const tmp = slots[i];
    slots[i] = slots[j];
    slots[j] = tmp;
  }
  return slots;
}

export function generateOutTradeNo(campaignId: number, userId: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const hex8 = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `hb_${campaignId}_${userId}_${hex8}`;
}

export function buildRemark(title: string): string {
  const clean = ("红包：" + title.trim()).replace(/[\r\n\t]+/g, " ");
  return [...clean].slice(0, 64).join("");
}

export interface DistributeParams {
  userId: number;
  username: string;
  amountCents: number;
  outTradeNo: string;
  remark: string;
}

export type DistributeResult =
  | { status: "paid"; tradeNo: string }
  | { status: "failed"; errorCode: DefinitePayoutErrorCode; detail: string }
  | { status: "uncertain"; errorCode: Exclude<AmbiguousPayoutErrorCode, "payout_timeout">; detail: string };

function sanitizeDetail(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 500);
}

function extractUpstreamMessage(parsed: Record<string, unknown> | null, rawText: string, status: number): string {
  if (parsed) {
    for (const key of ["msg", "error_msg", "message"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  const snippet = rawText.trim().slice(0, 200);
  return snippet || `HTTP ${status}`;
}

function classifyDefiniteError(status: number, message: string): DefinitePayoutErrorCode {
  if (status === 401) return "auth_failed";
  if (status === 400 && message === "收款人不存在") return "recipient_not_found";
  if (/username|用户名|不匹配|不一致|用户不存在|user[_\s-]?id.*match|mismatch/i.test(message)) {
    return "username_mismatch";
  }
  if (/余额不足|积分不足|insufficient|balance|not enough/i.test(message)) {
    return "insufficient_balance";
  }
  if (status === 403 || /unauthorized|auth|secret|client|凭证|密钥|认证|鉴权|权限/i.test(message)) {
    return "auth_failed";
  }
  return "upstream_rejected";
}

export function publicPayoutError(status: PayoutStatus, code: string | null): string | null {
  if (status === "paid" || status === "pending" || status === "cancelled") return null;
  switch (code) {
    case "recipient_not_found":
      return "积分站没找到你的账号。先用领红包的这个账号登录一次积分站，再回来点「重试领款」。青春版要到等级 3 才能登录。刚改过用户名的话，这里也重新登录一下。";
    case "username_mismatch":
      return "你的 LINUX DO 用户名可能已修改，请重新登录刷新用户名后点击重试领款。";
    case "insufficient_balance":
      return "发放方 LDC 余额不足，请稍后重试或联系管理员。";
    case "auth_failed":
      return "LDC 发放服务配置异常，请联系管理员处理。";
    case "upstream_rejected":
      return "LDC 发放被拒绝，请稍后重试或联系管理员。";
    case "network_uncertain":
      return "发放请求超时或网络异常，请勿重复操作，等待管理员核对到账状态。";
    case "upstream_5xx":
      return "LDC 服务暂时异常，结果待确认，请联系管理员核对到账状态。";
    case "invalid_response":
      return "LDC 返回结果异常，结果待确认，请联系管理员核对到账状态。";
    case "payout_timeout":
      return "发放超时未收到确认，结果待确认，请联系管理员核对到账状态。";
    default:
      return status === "failed"
        ? "发放失败，请稍后重试或联系管理员。"
        : "发放结果待确认，请联系管理员核对到账状态。";
  }
}

export async function distributeLdc(env: Env, params: DistributeParams): Promise<DistributeResult> {
  const { clientId, clientSecret, apiBase, configured } = getLdcConfig(env);
  if (!configured) throw ldcUnconfiguredError();

  if (!Number.isInteger(params.userId) || params.userId <= 0) {
    throw new RangeError("Invalid userId");
  }
  if (!params.username.trim()) {
    throw new RangeError("Empty username");
  }
  if (!Number.isInteger(params.amountCents) || params.amountCents < 1) {
    throw new RangeError("Invalid amountCents");
  }
  if (!params.outTradeNo.trim()) {
    throw new RangeError("Empty outTradeNo");
  }

  const url = `${apiBase}/lpay/distribute`;
  const payload = {
    user_id: params.userId,
    username: params.username,
    amount: Number(formatLdcCents(params.amountCents)),
    out_trade_no: params.outTradeNo,
    remark: params.remark,
  };

  let res: Response;
  let rawText: string;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(LDC_REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: "Basic " + base64Utf8(`${clientId}:${clientSecret}`),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    rawText = await res.text();
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { status: "uncertain", errorCode: "network_uncertain", detail: sanitizeDetail(detail) };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw: unknown = JSON.parse(rawText);
    if (isObject(raw)) parsed = raw;
  } catch {
    parsed = null;
  }
  const upstreamMsg = extractUpstreamMessage(parsed, rawText, res.status);

  if (res.status >= 500) {
    return {
      status: "uncertain",
      errorCode: "upstream_5xx",
      detail: sanitizeDetail(`HTTP ${res.status}: ${upstreamMsg}`),
    };
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("Location");
    return {
      status: "failed",
      errorCode: "upstream_rejected",
      detail: sanitizeDetail(`HTTP ${res.status} redirect${location ? ": " + location : ""}`),
    };
  }
  if (res.status >= 400 && res.status < 500) {
    return {
      status: "failed",
      errorCode: classifyDefiniteError(res.status, upstreamMsg),
      detail: sanitizeDetail(`HTTP ${res.status}: ${upstreamMsg}`),
    };
  }
  if (res.status < 200 || res.status >= 300) {
    return {
      status: "uncertain",
      errorCode: "invalid_response",
      detail: sanitizeDetail(`HTTP ${res.status}: ${upstreamMsg}`),
    };
  }

  if (!parsed) {
    return {
      status: "uncertain",
      errorCode: "invalid_response",
      detail: sanitizeDetail(`HTTP ${res.status} invalid JSON: ${rawText.slice(0, 200)}`),
    };
  }

  if (typeof parsed.error_msg === "string" && parsed.error_msg.trim()) {
    const msg = parsed.error_msg.trim();
    return {
      status: "failed",
      errorCode: classifyDefiniteError(res.status, msg),
      detail: sanitizeDetail(msg),
    };
  }

  const data = isObject(parsed.data) ? parsed.data : null;
  const isDistributionSuccess = parsed.code === undefined
    && parsed.error_msg === ""
    && data?.out_trade_no === params.outTradeNo;
  if (parsed.code === 1 || isDistributionSuccess) {
    const tradeNo = typeof data?.trade_no === "string" ? data.trade_no.trim() : "";
    if (tradeNo) {
      return { status: "paid", tradeNo };
    }
    return {
      status: "uncertain",
      errorCode: "invalid_response",
      detail: sanitizeDetail(`HTTP ${res.status} success payload missing trade_no`),
    };
  }

  if (typeof parsed.code === "number" && parsed.code !== 1) {
    return {
      status: "failed",
      errorCode: classifyDefiniteError(res.status, upstreamMsg),
      detail: sanitizeDetail(upstreamMsg),
    };
  }

  return {
    status: "uncertain",
    errorCode: "invalid_response",
    detail: sanitizeDetail(`HTTP ${res.status} unexpected payload: ${rawText.slice(0, 200)}`),
  };
}

export async function applyPayoutResult(
  db: D1Database,
  claimId: number,
  result: DistributeResult,
  nowOrOptions: number | ApplyPayoutOptions = Date.now(),
): Promise<boolean> {
  const options: ApplyPayoutOptions = typeof nowOrOptions === "number"
    ? { now: nowOrOptions }
    : nowOrOptions;
  const now = options.now ?? Date.now();
  const attempt = options.attempt ?? null;
  if (result.status === "paid") {
    const res = await db.prepare(`
      UPDATE claims
      SET payout_status = 'paid', ldc_trade_no = ?2, paid_at = ?3,
          payout_error = NULL, payout_error_code = NULL, hold_expires_at = NULL
      WHERE id = ?1 AND payout_status IN ('pending', 'uncertain')
        AND (?4 IS NULL OR payout_attempts = ?4)
    `).bind(claimId, result.tradeNo, now, attempt).run();
    return res.meta.changes > 0;
  }
  if (result.status === "failed" && result.errorCode === "recipient_not_found") {
    const holdExpiresAt = options.holdExpiresAt ?? null;
    const res = await db.prepare(`
      UPDATE claims
      SET payout_status = 'failed',
          payout_error = ?2,
          payout_error_code = 'recipient_not_found',
          hold_expires_at = CASE WHEN hold_exempt = 1 THEN NULL ELSE COALESCE(hold_expires_at, ?3) END
      WHERE id = ?1 AND payout_status = 'pending'
        AND (?4 IS NULL OR payout_attempts = ?4)
    `).bind(claimId, result.detail, holdExpiresAt, attempt).run();
    return res.meta.changes > 0;
  }
  // Keep any existing hold_expires_at intact across non-RNF failed and uncertain transitions
  // so a claim cannot escape or renew its original RNF deadline via retries or force-retries.
  const res = await db.prepare(`
    UPDATE claims
    SET payout_status = ?2, payout_error = ?3, payout_error_code = ?4
    WHERE id = ?1 AND payout_status = 'pending'
      AND (?5 IS NULL OR payout_attempts = ?5)
  `).bind(claimId, result.status, result.detail, result.errorCode, attempt).run();
  return res.meta.changes > 0;
}

export async function releaseExpiredLdcHolds(
  db: D1Database,
  now: number,
  campaignId?: number,
): Promise<ReleaseExpiredLdcHoldsResult> {
  if (campaignId !== undefined) {
    const [, deleted] = await db.batch([
      db.prepare(`
        INSERT INTO ldc_hold_releases (campaign_id, user_id, release_count, last_released_at)
        SELECT campaign_id, user_id, 1, ?2
        FROM claims
        WHERE campaign_id = ?1
          AND payout_status = 'failed'
          AND payout_error_code = 'recipient_not_found'
          AND hold_exempt = 0
          AND hold_expires_at IS NOT NULL
          AND hold_expires_at <= ?2
        ON CONFLICT (campaign_id, user_id) DO UPDATE SET
          release_count = release_count + 1,
          last_released_at = excluded.last_released_at
      `).bind(campaignId, now),
      db.prepare(`
        DELETE FROM claims
        WHERE campaign_id = ?1
          AND payout_status = 'failed'
          AND payout_error_code = 'recipient_not_found'
          AND hold_exempt = 0
          AND hold_expires_at IS NOT NULL
          AND hold_expires_at <= ?2
        RETURNING campaign_id
      `).bind(campaignId, now),
      db.prepare(`
        UPDATE campaigns
        SET reclaimed_cents = ${RECLAIMED_CENTS_SQL},
            updated_at = ?2,
            revision = revision + 1
        WHERE id = ?1
          AND reward_type = 'ldc'
          AND closed_at IS NOT NULL
          AND reclaimed_cents != ${RECLAIMED_CENTS_SQL}
      `).bind(campaignId, now),
    ]);
    const rows = deleted.results as Array<{ campaign_id: number }>;
    return {
      released: rows.length,
      campaignIds: rows.length > 0 ? [campaignId] : [],
    };
  }

  const [, deleted] = await db.batch([
    db.prepare(`
      INSERT INTO ldc_hold_releases (campaign_id, user_id, release_count, last_released_at)
      SELECT campaign_id, user_id, 1, ?1
      FROM claims
      WHERE payout_status = 'failed'
        AND payout_error_code = 'recipient_not_found'
        AND hold_exempt = 0
        AND hold_expires_at IS NOT NULL
        AND hold_expires_at <= ?1
      ON CONFLICT (campaign_id, user_id) DO UPDATE SET
        release_count = release_count + 1,
        last_released_at = excluded.last_released_at
    `).bind(now),
    db.prepare(`
      DELETE FROM claims
      WHERE payout_status = 'failed'
        AND payout_error_code = 'recipient_not_found'
        AND hold_exempt = 0
        AND hold_expires_at IS NOT NULL
        AND hold_expires_at <= ?1
      RETURNING campaign_id
    `).bind(now),
    db.prepare(`
      UPDATE campaigns
      SET reclaimed_cents = ${RECLAIMED_CENTS_SQL},
          updated_at = ?1,
          revision = revision + 1
      WHERE id IN (
          SELECT r.campaign_id FROM ldc_hold_releases r WHERE r.last_released_at = ?1
        )
        AND reward_type = 'ldc'
        AND closed_at IS NOT NULL
        AND reclaimed_cents != ${RECLAIMED_CENTS_SQL}
    `).bind(now),
  ]);
  const rows = deleted.results as Array<{ campaign_id: number }>;
  const campaignIds = [...new Set(rows.map((row) => row.campaign_id))];
  return { released: rows.length, campaignIds };
}

export async function releasePendingLdcClaim(
  db: D1Database,
  claimId: number,
  campaignId: number,
  expectedAttempt: number,
  now: number,
): Promise<boolean> {
  const [, deleted] = await db.batch([
    db.prepare(`
      INSERT INTO ldc_hold_releases (campaign_id, user_id, release_count, last_released_at)
      SELECT campaign_id, user_id, 1, ?3
      FROM claims
      WHERE id = ?1 AND payout_status = 'pending' AND payout_attempts = ?2 AND hold_exempt = 0
      ON CONFLICT (campaign_id, user_id) DO UPDATE SET
        release_count = release_count + 1,
        last_released_at = excluded.last_released_at
    `).bind(claimId, expectedAttempt, now),
    db.prepare(`
      DELETE FROM claims
      WHERE id = ?1 AND payout_status = 'pending' AND payout_attempts = ?2 AND hold_exempt = 0
      RETURNING id
    `).bind(claimId, expectedAttempt),
    db.prepare(`
      UPDATE campaigns
      SET reclaimed_cents = ${RECLAIMED_CENTS_SQL},
          updated_at = ?2,
          revision = revision + 1
      WHERE id = ?1
        AND reward_type = 'ldc'
        AND closed_at IS NOT NULL
        AND reclaimed_cents != ${RECLAIMED_CENTS_SQL}
    `).bind(campaignId, now),
  ]);
  return deleted.results.length > 0;
}

export async function releaseUserLdcHold(
  db: D1Database,
  campaignId: number,
  userId: number,
  now: number,
): Promise<boolean> {
  const [, deleted] = await db.batch([
    db.prepare(`
      INSERT INTO ldc_hold_releases (campaign_id, user_id, release_count, last_released_at)
      SELECT campaign_id, user_id, 1, ?3
      FROM claims
      WHERE campaign_id = ?1
        AND user_id = ?2
        AND payout_status = 'failed'
        AND payout_error_code = 'recipient_not_found'
        AND hold_exempt = 0
        AND hold_expires_at IS NOT NULL
      ON CONFLICT (campaign_id, user_id) DO UPDATE SET
        release_count = release_count + 1,
        last_released_at = excluded.last_released_at
    `).bind(campaignId, userId, now),
    db.prepare(`
      DELETE FROM claims
      WHERE campaign_id = ?1
        AND user_id = ?2
        AND payout_status = 'failed'
        AND payout_error_code = 'recipient_not_found'
        AND hold_exempt = 0
        AND hold_expires_at IS NOT NULL
      RETURNING id
    `).bind(campaignId, userId),
    db.prepare(`
      UPDATE campaigns
      SET reclaimed_cents = ${RECLAIMED_CENTS_SQL},
          updated_at = ?2,
          revision = revision + 1
      WHERE id = ?1
        AND reward_type = 'ldc'
        AND closed_at IS NOT NULL
        AND reclaimed_cents != ${RECLAIMED_CENTS_SQL}
    `).bind(campaignId, now),
  ]);
  return deleted.results.length > 0;
}

export async function markStalePendingClaim(
  db: D1Database,
  claimId: number,
  now: number,
): Promise<boolean> {
  const res = await db.prepare(`
    UPDATE claims
    SET payout_status = 'uncertain',
        payout_error_code = 'payout_timeout',
        payout_error = 'payout exceeded 60s timeout'
    WHERE id = ?1
      AND payout_status = 'pending'
      AND COALESCE(payout_started_at, claimed_at) <= ?2
  `).bind(claimId, now - STALE_PENDING_MS).run();
  return res.meta.changes > 0;
}

export async function settleExpiredLdcCampaigns(
  db: D1Database,
  now: number,
): Promise<{ released: number; closed: number; timedOut: number }> {
  const { released } = await releaseExpiredLdcHolds(db, now);
  const [closedRes, timedOutRes] = await db.batch([
    db.prepare(`
      UPDATE campaigns
      SET closed_at = ?1,
          close_reason = 'expired',
          reclaimed_cents = ${RECLAIMED_CENTS_SQL},
          updated_at = ?1,
          revision = revision + 1
      WHERE reward_type = 'ldc'
        AND published = 1
        AND closed_at IS NULL
        AND ends_at IS NOT NULL
        AND ends_at <= ?1
    `).bind(now),
    db.prepare(`
      UPDATE claims
      SET payout_status = 'uncertain',
          payout_error_code = 'payout_timeout',
          payout_error = 'payout exceeded 60s timeout'
      WHERE payout_status = 'pending'
        AND COALESCE(payout_started_at, claimed_at) <= ?1
    `).bind(now - STALE_PENDING_MS),
  ]);
  return { released, closed: closedRes.meta.changes, timedOut: timedOutRes.meta.changes };
}

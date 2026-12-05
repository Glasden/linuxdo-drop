import { currentUser, requireUser } from "./auth";
import { renderCard } from "./card";
import { DEFAULT_LDC_HOLD_GRACE_MINUTES, getLdcConfig } from "./config";
import { HttpError, invalidInput, isObject, json, notFound } from "./http";
import { normalizeAnswer, normalizeCode } from "./inputs";
import {
  STALE_PENDING_MS, USER_RETRY_COOLDOWN_MS, activeHoldPredicate, applyPayoutResult, buildRemark,
  distributeLdc, expiredHoldPredicate, formatLdcDisplay, generateOutTradeNo, isLdcConfigured,
  ldcUnconfiguredError, markStalePendingClaim, publicPayoutError, releaseExpiredLdcHolds,
  releasePendingLdcClaim, releaseUserLdcHold,
} from "./ldc";
import {
  campaignStatus, type CampaignRow, type Env, type PayoutStatus, type PublicClaim,
  type PublicLdcInfo, type RewardType,
} from "./types";

interface PublicCampaignRow extends Pick<CampaignRow,
  "id" | "slug" | "title" | "description" | "type" | "reward_type" | "style" | "question" |
  "min_trust_level" | "starts_at" | "ends_at" | "closed_at" | "created_at" |
  "ldc_split_mode" | "ldc_total_cents" | "ldc_count" | "ldc_hold_minutes"
> {
  total: number;
  claimed: number;
  ldc_held_count: number;
  ldc_next_release_at: number | null;
}

interface PublicClaimRow {
  id: number;
  reward_type: RewardType;
  prize_content: string | null;
  ldc_amount_cents: number | null;
  payout_status: PayoutStatus | null;
  out_trade_no: string | null;
  ldc_trade_no: string | null;
  payout_error_code: string | null;
  payout_started_at: number | null;
  hold_expires_at: number | null;
  hold_exempt: 0 | 1;
  claimed_at: number;
  paid_at: number | null;
}

interface MyClaimRow extends PublicClaimRow {
  campaign_slug: string;
  campaign_title: string;
}

interface RetryClaimRow extends PublicClaimRow {
  campaign_id: number;
  campaign_title: string;
  ldc_hold_minutes: number | null;
}

interface InsertedPrizeClaim {
  id: number;
  content: string;
  claimed_at: number;
}

interface InsertedLdcClaim {
  id: number;
  ldc_amount_cents: number;
  payout_status: PayoutStatus;
  out_trade_no: string;
  payout_attempts: number;
  claimed_at: number;
}

const CAMPAIGN_ROWS = `
  SELECT c.id, c.slug, c.title, c.description, c.type, c.reward_type, c.style, c.question,
    c.min_trust_level, c.starts_at, c.ends_at, c.closed_at, c.created_at,
    c.ldc_split_mode, c.ldc_total_cents, c.ldc_count, c.ldc_hold_minutes,
    CASE WHEN c.reward_type = 'ldc' THEN c.ldc_count
         ELSE (SELECT COUNT(*) FROM prizes p WHERE p.campaign_id = c.id)
    END AS total,
    (SELECT COUNT(*) FROM claims cl WHERE cl.campaign_id = c.id
       AND NOT ${expiredHoldPredicate("cl", "?1")}
    ) AS claimed,
    (SELECT COUNT(*) FROM claims cl WHERE cl.campaign_id = c.id
       AND ${activeHoldPredicate("cl", "?1")}
    ) AS ldc_held_count,
    (SELECT MIN(cl.hold_expires_at) FROM claims cl WHERE cl.campaign_id = c.id
       AND ${activeHoldPredicate("cl", "?1")}
    ) AS ldc_next_release_at
  FROM campaigns c
`;
const PUBLIC_CAMPAIGNS = CAMPAIGN_ROWS + "  WHERE c.published = 1\n";
const TEN_MINUTES = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const CDK_LOOKUP = `
  SELECT k.id, cl.user_id FROM cdks k LEFT JOIN claims cl ON cl.cdk_id = k.id
  WHERE k.campaign_id = ?
`;

interface CdkState {
  id: number;
  user_id: number | null;
}

type CampaignWindow = Pick<CampaignRow, "starts_at" | "ends_at" | "closed_at">;

function publicLdcInfo(
  row: Pick<
    PublicCampaignRow,
    "reward_type" | "ldc_split_mode" | "ldc_total_cents" | "ldc_count" | "ldc_hold_minutes" | "ldc_held_count" | "ldc_next_release_at"
  >,
  defaultHoldMinutes: number,
): PublicLdcInfo | null {
  if (row.reward_type !== "ldc") return null;
  return {
    split_mode: row.ldc_split_mode!,
    total_cents: row.ldc_total_cents!,
    unit_cents: row.ldc_split_mode === "fixed" ? row.ldc_total_cents! / row.ldc_count! : null,
    hold_minutes: row.ldc_hold_minutes ?? defaultHoldMinutes,
    held_count: row.ldc_held_count,
    next_release_at: row.ldc_next_release_at,
  };
}

function summary(row: PublicCampaignRow, now: number, defaultHoldMinutes: number) {
  return {
    slug: row.slug,
    title: row.title,
    type: row.type,
    reward_type: row.reward_type,
    style: row.style,
    status: campaignStatus(row, now),
    min_trust_level: row.min_trust_level,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    closed_at: row.closed_at,
    total: row.total,
    remaining: Math.max(0, row.total - row.claimed),
    created_at: row.created_at,
    ldc: publicLdcInfo(row, defaultHoldMinutes),
  };
}

function shouldMaskLdcAmount(status: PayoutStatus): boolean {
  return status === "pending" || status === "failed";
}

function formatPublicClaim(row: PublicClaimRow): PublicClaim {
  if (row.reward_type === "ldc") {
    const status = row.payout_status!;
    const masked = shouldMaskLdcAmount(status);
    return {
      id: row.id,
      reward_type: "ldc",
      content: masked ? null : formatLdcDisplay(row.ldc_amount_cents!),
      amount_cents: masked ? null : row.ldc_amount_cents!,
      payout_status: status,
      out_trade_no: row.out_trade_no!,
      trade_no: row.ldc_trade_no,
      payout_error: publicPayoutError(status, row.payout_error_code),
      payout_error_code: row.payout_error_code,
      hold_expires_at: status === "failed" && row.payout_error_code === "recipient_not_found" && row.hold_exempt === 0
        ? row.hold_expires_at
        : null,
      claimed_at: row.claimed_at,
      paid_at: row.paid_at,
    };
  }
  return {
    id: row.id,
    reward_type: "prize",
    content: row.prize_content!,
    claimed_at: row.claimed_at,
  };
}

export async function listCampaigns(env: Env): Promise<Response> {
  const now = Date.now();
  const defaultHoldMinutes = getLdcConfig(env).holdGraceMinutes;
  const { results } = await env.DB.prepare(
    PUBLIC_CAMPAIGNS + " AND c.listed = 1 ORDER BY c.created_at DESC, c.id DESC LIMIT 100",
  ).bind(now).all<PublicCampaignRow>();
  return json({ campaigns: results.map((row) => summary(row, now, defaultHoldMinutes)) });
}

const PUBLIC_CLAIM_COLUMNS = `
  cl.id, c.reward_type, p.content AS prize_content,
  cl.ldc_amount_cents, cl.payout_status, cl.out_trade_no, cl.ldc_trade_no,
  CASE WHEN cl.payout_status = 'failed' AND cl.payout_error_code = 'upstream_rejected'
    AND cl.payout_error = 'HTTP 400: 收款人不存在'
    THEN 'recipient_not_found' ELSE cl.payout_error_code END AS payout_error_code,
  cl.payout_started_at, cl.hold_expires_at, cl.hold_exempt, cl.claimed_at, cl.paid_at
`;

async function findClaim(
  db: D1Database,
  campaignId: number,
  userId: number,
  now = Date.now(),
): Promise<PublicClaim | null> {
  const row = await db.prepare(`
    SELECT ${PUBLIC_CLAIM_COLUMNS}
    FROM claims cl
    JOIN campaigns c ON c.id = cl.campaign_id
    LEFT JOIN prizes p ON p.id = cl.prize_id
    WHERE cl.campaign_id = ?1 AND cl.user_id = ?2
      AND NOT ${expiredHoldPredicate("cl", "?3")}
  `).bind(campaignId, userId, now).first<PublicClaimRow>();
  return row ? formatPublicClaim(row) : null;
}

async function findClaimById(db: D1Database, claimId: number): Promise<PublicClaim | null> {
  const row = await db.prepare(`
    SELECT ${PUBLIC_CLAIM_COLUMNS}
    FROM claims cl
    JOIN campaigns c ON c.id = cl.campaign_id
    LEFT JOIN prizes p ON p.id = cl.prize_id
    WHERE cl.id = ?
  `).bind(claimId).first<PublicClaimRow>();
  return row ? formatPublicClaim(row) : null;
}

async function publicCampaign(db: D1Database, slug: string, now: number): Promise<PublicCampaignRow> {
  const row = await db.prepare(PUBLIC_CAMPAIGNS + " AND c.slug = ?2").bind(now, slug)
    .first<PublicCampaignRow>();
  if (!row) throw notFound();
  return row;
}

export async function renderCampaignCard(
  db: D1Database,
  slug: string,
  cardBrand?: string,
  defaultHoldMinutes = DEFAULT_LDC_HOLD_GRACE_MINUTES,
): Promise<string> {
  const now = Date.now();
  const row = await publicCampaign(db, slug, now);
  return renderCard({ ...summary(row, now, defaultHoldMinutes), brand: cardBrand }, now);
}

/** 后台的卡片预览：草稿也画（路由只对管理员开放，见 index.ts 的 adminRoute） */
export async function renderCampaignCardPreview(
  db: D1Database,
  id: number,
  cardBrand?: string,
  defaultHoldMinutes = DEFAULT_LDC_HOLD_GRACE_MINUTES,
): Promise<string> {
  const now = Date.now();
  const row = await db.prepare(CAMPAIGN_ROWS + "  WHERE c.id = ?2").bind(now, id).first<PublicCampaignRow>();
  if (!row) throw notFound();
  return renderCard({ ...summary(row, now, defaultHoldMinutes), brand: cardBrand }, now);
}

export async function campaignDetail(request: Request, env: Env, slug: string): Promise<Response> {
  const now = Date.now();
  const row = await publicCampaign(env.DB, slug, now);
  const campaign = summary(row, now, getLdcConfig(env).holdGraceMinutes);
  const user = await currentUser(request, env);
  return json({
    campaign: {
      ...campaign,
      description: row.description,
      question: row.type === "riddle" && campaign.status !== "upcoming" ? row.question : null,
    },
    my_claim: user ? await findClaim(env.DB, row.id, user.id, now) : null,
  });
}

export async function myClaims(request: Request, env: Env): Promise<Response> {
  const user = requireUser(await currentUser(request, env));
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT c.slug AS campaign_slug, c.title AS campaign_title, ${PUBLIC_CLAIM_COLUMNS}
    FROM claims cl
    JOIN campaigns c ON c.id = cl.campaign_id
    LEFT JOIN prizes p ON p.id = cl.prize_id
    WHERE cl.user_id = ?1
      AND NOT ${expiredHoldPredicate("cl", "?2")}
    ORDER BY cl.claimed_at DESC, cl.id DESC LIMIT 5000
  `).bind(user.id, now).all<MyClaimRow>();
  return json({
    claims: results.map((row) => ({
      campaign_slug: row.campaign_slug,
      campaign_title: row.campaign_title,
      ...formatPublicClaim(row),
    })),
  });
}

async function retryAfter(
  db: D1Database, campaignId: number, userId: number, ip: string | null, now: number,
): Promise<number> {
  // The oldest attempt that still meets each threshold determines when it lifts.
  const blocked = await db.prepare(`
    SELECT max(coalesce((
      SELECT created_at FROM attempts WHERE campaign_id = ?1 AND user_id = ?2 AND created_at > ?4
      ORDER BY created_at DESC LIMIT 1 OFFSET 9
    ), ?4), coalesce((
      SELECT created_at FROM attempts WHERE ip = ?3 AND created_at > ?4
      ORDER BY created_at DESC LIMIT 1 OFFSET 29
    ), ?4)) AS blocked_at
  `).bind(campaignId, userId, ip, now - TEN_MINUTES).first<number>("blocked_at");
  return Math.ceil(((blocked ?? now - TEN_MINUTES) + TEN_MINUTES - now) / 1000);
}

async function recordFailure(
  db: D1Database, campaignId: number, userId: number, ip: string | null, now: number,
): Promise<void> {
  await db.batch([
    db.prepare(`
      INSERT INTO attempts (campaign_id, user_id, ip, created_at)
      SELECT id, ?2, ?3, ?4 FROM campaigns WHERE id = ?1
    `).bind(campaignId, userId, ip, now),
    db.prepare("DELETE FROM attempts WHERE created_at < ?").bind(now - DAY),
  ]);
}

function insertPrizeClaim(
  db: D1Database,
  campaignId: number,
  userId: number,
  cdkId: number | null,
  ip: string | null,
  now: number,
): Promise<InsertedPrizeClaim | null> {
  // Check the current campaign and select inventory in the same statement as the insert.
  return db.prepare(`
    INSERT INTO claims (campaign_id, user_id, prize_id, cdk_id, ip, claimed_at)
    SELECT ?1, ?2, p.id, ?3, ?4, ?5 FROM prizes p
    JOIN campaigns c ON c.id = p.campaign_id
    WHERE p.campaign_id = ?1
      AND c.published = 1 AND c.closed_at IS NULL
      AND (c.starts_at IS NULL OR c.starts_at <= ?5)
      AND (c.ends_at IS NULL OR c.ends_at > ?5)
      AND NOT EXISTS (SELECT 1 FROM claims cl WHERE cl.prize_id = p.id)
      AND (?3 IS NULL OR EXISTS (SELECT 1 FROM cdks WHERE campaign_id = ?1 AND id = ?3))
    ORDER BY p.id LIMIT 1
    ON CONFLICT DO NOTHING
    RETURNING id, (SELECT content FROM prizes WHERE id = claims.prize_id) AS content, claimed_at
  `).bind(campaignId, userId, cdkId, ip, now).first<InsertedPrizeClaim>();
}

function insertLdcClaim(
  db: D1Database,
  campaignId: number,
  userId: number,
  cdkId: number | null,
  ip: string | null,
  now: number,
  outTradeNo: string,
): Promise<InsertedLdcClaim | null> {
  return db.prepare(`
    INSERT INTO claims (
      campaign_id, user_id, prize_id, ldc_slot_id, cdk_id, ip, claimed_at,
      ldc_amount_cents, payout_status, out_trade_no, payout_attempts, payout_started_at
    )
    SELECT ?1, ?2, NULL, s.id, ?3, ?4, ?5, s.amount_cents, 'pending', ?6, 1, ?5
    FROM ldc_slots s
    JOIN campaigns c ON c.id = s.campaign_id
    WHERE s.campaign_id = ?1
      AND c.published = 1 AND c.closed_at IS NULL
      AND (c.starts_at IS NULL OR c.starts_at <= ?5)
      AND (c.ends_at IS NULL OR c.ends_at > ?5)
      AND NOT EXISTS (SELECT 1 FROM claims cl WHERE cl.ldc_slot_id = s.id)
      AND (?3 IS NULL OR EXISTS (SELECT 1 FROM cdks WHERE campaign_id = ?1 AND id = ?3))
    ORDER BY s.id LIMIT 1
    ON CONFLICT DO NOTHING
    RETURNING id, ldc_amount_cents, payout_status, out_trade_no, payout_attempts, claimed_at
  `).bind(campaignId, userId, cdkId, ip, now, outTradeNo).first<InsertedLdcClaim>();
}

function codeUsed(): HttpError {
  return new HttpError(409, "code_used", "该 CDK 已被使用。");
}

function requireActiveCampaign(campaign: CampaignWindow, now: number): void {
  const status = campaignStatus(campaign, now);
  if (status === "upcoming") throw new HttpError(403, "not_started", "活动尚未开始。");
  if (status === "ended") throw new HttpError(403, "ended", "活动已结束。");
}

function claimResponse(prize: PublicClaim, already: boolean): Response {
  return json({ prize, already });
}

function holdExpiredError(): HttpError {
  return new HttpError(
    409,
    "hold_expired",
    "预留已超时，名额已退回奖池；激活积分账户后若仍有余量可重新领取。",
  );
}

export async function claimPrize(
  request: Request, env: Env, slug: string, body: unknown,
): Promise<Response> {
  const db = env.DB;
  const campaign = await db.prepare("SELECT * FROM campaigns WHERE slug = ? AND published = 1")
    .bind(slug).first<CampaignRow>();
  if (!campaign) throw notFound();
  const user = requireUser(await currentUser(request, env));
  const now = Date.now();
  if (campaign.reward_type === "ldc") {
    await releaseExpiredLdcHolds(db, now, campaign.id);
  }
  const existing = await findClaim(db, campaign.id, user.id, now);
  if (existing) return claimResponse(existing, true);

  requireActiveCampaign(campaign, now);
  if (!user.active || user.silenced) {
    throw new HttpError(403, "account_restricted", "当前账号状态无法参与活动。");
  }
  if (user.trust_level < campaign.min_trust_level) {
    throw new HttpError(
      403, "trust_level_too_low", "参加此活动需要信任等级 " + campaign.min_trust_level + " 或以上。",
    );
  }
  if (campaign.reward_type === "ldc" && !isLdcConfigured(env)) {
    throw ldcUnconfiguredError();
  }

  const ip = request.headers.get("CF-Connecting-IP") || null;
  const waitSeconds = await retryAfter(db, campaign.id, user.id, ip, now);
  if (waitSeconds > 0) {
    return json(
      { error: { code: "rate_limited", message: "尝试次数过多，请稍后再试。" }, retry_after: waitSeconds },
      429,
      { "Retry-After": String(waitSeconds) },
    );
  }

  const invalidCode = async (): Promise<never> => {
    await recordFailure(db, campaign.id, user.id, ip, now);
    throw new HttpError(400, "invalid_code", "此活动没有该 CDK，请检查输入。");
  };
  let cdkId: number | null = null;
  if (campaign.type === "direct") {
    if (body !== undefined && !isObject(body)) {
      throw invalidInput("body", "请提交 JSON 对象。");
    }
  } else {
    const field = campaign.type === "riddle" ? "answer" : "code";
    const input = isObject(body) ? body[field] : undefined;
    if (typeof input !== "string") throw invalidInput(field, "请输入有效内容。");
    if (campaign.type === "riddle") {
      const answer = normalizeAnswer(input);
      if (!answer) throw invalidInput(field, "请输入谜题答案。");
      const answers: string[] = JSON.parse(campaign.answers);
      if (!answers.some((valid) => normalizeAnswer(valid) === answer)) {
        await recordFailure(db, campaign.id, user.id, ip, now);
        throw new HttpError(400, "wrong_answer", "答案不正确，请再试一次。");
      }
    } else {
      const code = normalizeCode(input);
      if (!code) throw invalidInput(field, "请输入 CDK。");
      const cdk = await db.prepare(CDK_LOOKUP + " AND k.code = ?").bind(campaign.id, code).first<CdkState>();
      if (!cdk) return invalidCode();
      if (cdk.user_id !== null) {
        const prior = await findClaim(db, campaign.id, user.id);
        if (prior) return claimResponse(prior, true);
        throw codeUsed();
      }
      cdkId = cdk.id;
    }
  }

  const claimedAt = Date.now();
  if (campaign.reward_type === "ldc") {
    const outTradeNo = generateOutTradeNo(campaign.id, user.id);
    const inserted = await insertLdcClaim(db, campaign.id, user.id, cdkId, ip, claimedAt, outTradeNo);
    if (inserted) {
      const result = await distributeLdc(env, {
        userId: user.id,
        username: user.username,
        amountCents: inserted.ldc_amount_cents,
        outTradeNo: inserted.out_trade_no,
        remark: buildRemark(campaign.title),
      });
      const settledAt = Date.now();
      if (result.status === "failed" && result.errorCode === "recipient_not_found") {
        const priorRelease = await db.prepare(
          "SELECT release_count FROM ldc_hold_releases WHERE campaign_id = ?1 AND user_id = ?2",
        ).bind(campaign.id, user.id).first<{ release_count: number }>();
        if (priorRelease !== null) {
          const released = await releasePendingLdcClaim(
            db, inserted.id, campaign.id, inserted.payout_attempts, settledAt,
          );
          if (released) {
            await recordFailure(db, campaign.id, user.id, ip, settledAt);
            throw new HttpError(
              409,
              "recipient_not_found",
              "未找到你的 LINUX DO Credit 账户，请先登录 credit.linux.do 激活后再试（已使用过本活动名额预留机会）。",
            );
          }
        }
        const holdMinutes = campaign.ldc_hold_minutes ?? getLdcConfig(env).holdGraceMinutes;
        await applyPayoutResult(db, inserted.id, result, {
          now: settledAt,
          holdExpiresAt: claimedAt + holdMinutes * 60_000,
          attempt: inserted.payout_attempts,
        });
      } else {
        await applyPayoutResult(db, inserted.id, result, {
          now: settledAt,
          holdExpiresAt: null,
          attempt: inserted.payout_attempts,
        });
      }
      const updated = await findClaimById(db, inserted.id);
      if (!updated) throw holdExpiredError();
      return claimResponse(updated, false);
    }
  } else {
    const inserted = await insertPrizeClaim(db, campaign.id, user.id, cdkId, ip, claimedAt);
    if (inserted) {
      return claimResponse({
        id: inserted.id,
        reward_type: "prize",
        content: inserted.content,
        claimed_at: inserted.claimed_at,
      }, false);
    }
  }

  const prior = await findClaim(db, campaign.id, user.id);
  if (prior) return claimResponse(prior, true);
  const current = await db.prepare("SELECT starts_at, ends_at, closed_at FROM campaigns WHERE id = ? AND published = 1")
    .bind(campaign.id).first<CampaignWindow>();
  if (!current) throw notFound();
  requireActiveCampaign(current, claimedAt);
  if (cdkId !== null) {
    const cdk = await db.prepare(CDK_LOOKUP + " AND k.id = ?").bind(campaign.id, cdkId).first<CdkState>();
    if (!cdk) return invalidCode();
    if (cdk.user_id !== null) throw codeUsed();
  }
  throw new HttpError(410, "sold_out", campaign.reward_type === "ldc" ? "此活动的红包已领完。" : "此活动的奖品已领完。");
}

function loadUserRetryClaim(db: D1Database, slug: string, userId: number): Promise<RetryClaimRow | null> {
  return db.prepare(`
    SELECT c.id AS campaign_id, c.title AS campaign_title, c.ldc_hold_minutes, ${PUBLIC_CLAIM_COLUMNS}
    FROM claims cl
    JOIN campaigns c ON c.id = cl.campaign_id
    LEFT JOIN prizes p ON p.id = cl.prize_id
    WHERE c.slug = ? AND cl.user_id = ?
  `).bind(slug, userId).first<RetryClaimRow>();
}

function cooldownResponse(waitSeconds: number): Response {
  return json(
    { error: { code: "rate_limited", message: "操作过于频繁，请稍后再试。" }, retry_after: waitSeconds },
    429,
    { "Retry-After": String(waitSeconds) },
  );
}

async function resolveNonFailedRetry(db: D1Database, row: RetryClaimRow, now: number): Promise<Response> {
  if (row.payout_status === "paid") {
    return json({ prize: formatPublicClaim(row), already_paid: true });
  }
  if (row.payout_status === "cancelled") {
    throw new HttpError(409, "payout_cancelled", "该笔领款已被管理员取消。");
  }
  if (row.payout_status === "uncertain") {
    throw new HttpError(409, "payout_uncertain", "该笔领款状态待确认，为防止重复发放请联系管理员处理。");
  }
  const startedAt = row.payout_started_at ?? row.claimed_at;
  if (now - startedAt >= STALE_PENDING_MS) {
    await markStalePendingClaim(db, row.id, now);
    const fresh = await findClaimById(db, row.id);
    if (fresh && fresh.reward_type === "ldc" && fresh.payout_status === "paid") {
      return json({ prize: fresh, already_paid: true });
    }
    throw new HttpError(409, "payout_uncertain", "该笔领款超时未确认，请联系管理员核对到账状态。");
  }
  throw new HttpError(409, "payout_in_progress", "正在发放中，请稍候查看结果。");
}

export async function retryClaimPayout(
  request: Request, env: Env, slug: string, body: unknown,
): Promise<Response> {
  if (body !== undefined && !isObject(body)) {
    throw invalidInput("body", "请提交 JSON 对象。");
  }
  const user = requireUser(await currentUser(request, env));
  const db = env.DB;
  const campaign = await db.prepare("SELECT id, reward_type FROM campaigns WHERE slug = ?")
    .bind(slug).first<{ id: number; reward_type: RewardType }>();
  if (!campaign || campaign.reward_type !== "ldc") throw notFound();

  const now = Date.now();
  await releaseExpiredLdcHolds(db, now, campaign.id);

  const row = await loadUserRetryClaim(db, slug, user.id);
  if (!row) {
    const released = await db.prepare(
      "SELECT 1 AS hit FROM ldc_hold_releases WHERE campaign_id = ?1 AND user_id = ?2",
    ).bind(campaign.id, user.id).first<{ hit: number }>();
    if (released) throw holdExpiredError();
    throw notFound();
  }

  if (row.payout_status !== "failed") {
    return resolveNonFailedRetry(db, row, now);
  }
  if (!isLdcConfigured(env)) {
    throw ldcUnconfiguredError();
  }
  const isHoldExempt = row.hold_exempt === 1;
  if (!isHoldExempt && row.payout_error_code === "recipient_not_found" && row.hold_expires_at !== null && row.hold_expires_at <= now) {
    await releaseExpiredLdcHolds(db, now, campaign.id);
    throw holdExpiredError();
  }

  const lastAt = row.payout_started_at ?? row.claimed_at;
  const elapsed = now - lastAt;
  if (elapsed < USER_RETRY_COOLDOWN_MS) {
    return cooldownResponse(Math.max(1, Math.ceil((USER_RETRY_COOLDOWN_MS - elapsed) / 1000)));
  }

  const prevHoldExpiresAt = row.hold_expires_at;

  const attempt = await db.prepare(`
    UPDATE claims
    SET payout_status = 'pending',
        payout_attempts = payout_attempts + 1,
        payout_started_at = ?2,
        payout_error = NULL,
        payout_error_code = NULL
    WHERE id = ?1
      AND payout_status = 'failed'
      AND COALESCE(payout_started_at, claimed_at) <= ?3
      AND (payout_error_code IS NOT 'recipient_not_found' OR hold_exempt = 1 OR hold_expires_at IS NULL OR hold_expires_at > ?2)
    RETURNING payout_attempts
  `).bind(row.id, now, now - USER_RETRY_COOLDOWN_MS).first<number>("payout_attempts");

  if (attempt === null) {
    const fresh = await loadUserRetryClaim(db, slug, user.id);
    if (!fresh) throw holdExpiredError();
    if (fresh.reward_type !== "ldc") throw notFound();
    const freshNow = Date.now();
    if (fresh.payout_status !== "failed") return resolveNonFailedRetry(db, fresh, freshNow);
    if (
      fresh.hold_exempt === 0 &&
      fresh.payout_error_code === "recipient_not_found" &&
      fresh.hold_expires_at !== null &&
      fresh.hold_expires_at <= freshNow
    ) {
      await releaseExpiredLdcHolds(db, freshNow, campaign.id);
      throw holdExpiredError();
    }
    const freshElapsed = freshNow - (fresh.payout_started_at ?? fresh.claimed_at);
    return cooldownResponse(Math.max(1, Math.ceil((USER_RETRY_COOLDOWN_MS - freshElapsed) / 1000)));
  }

  const result = await distributeLdc(env, {
    userId: user.id,
    username: user.username,
    amountCents: row.ldc_amount_cents!,
    outTradeNo: row.out_trade_no!,
    remark: buildRemark(row.campaign_title),
  });
  const finishedAt = Date.now();
  let holdExpiresAt: number | null = null;
  if (result.status === "failed" && result.errorCode === "recipient_not_found" && !isHoldExempt) {
    if (prevHoldExpiresAt !== null && finishedAt >= prevHoldExpiresAt) {
      const released = await releasePendingLdcClaim(db, row.id, campaign.id, attempt, finishedAt);
      if (released) throw holdExpiredError();
    }
    if (prevHoldExpiresAt === null) {
      const priorRelease = await db.prepare(
        "SELECT release_count FROM ldc_hold_releases WHERE campaign_id = ?1 AND user_id = ?2",
      ).bind(campaign.id, user.id).first<{ release_count: number }>();
      if (priorRelease !== null) {
        const released = await releasePendingLdcClaim(db, row.id, campaign.id, attempt, finishedAt);
        if (released) {
          const ip = request.headers.get("CF-Connecting-IP") || null;
          await recordFailure(db, campaign.id, user.id, ip, finishedAt);
          throw holdExpiredError();
        }
      }
    }
    const holdMinutes = row.ldc_hold_minutes ?? getLdcConfig(env).holdGraceMinutes;
    holdExpiresAt = prevHoldExpiresAt ?? (finishedAt + holdMinutes * 60_000);
  }
  const applied = await applyPayoutResult(db, row.id, result, { now: finishedAt, holdExpiresAt, attempt });
  const updated = await findClaimById(db, row.id);
  if (!updated) throw holdExpiredError();
  return json({
    prize: updated,
    already_paid: !applied && updated.reward_type === "ldc" && updated.payout_status === "paid",
  });
}

export async function releaseClaimHold(
  request: Request, env: Env, slug: string, body: unknown,
): Promise<Response> {
  if (body !== undefined && !isObject(body)) {
    throw invalidInput("body", "请提交 JSON 对象。");
  }
  const user = requireUser(await currentUser(request, env));
  const db = env.DB;
  const campaign = await db.prepare("SELECT id, reward_type FROM campaigns WHERE slug = ?")
    .bind(slug).first<{ id: number; reward_type: RewardType }>();
  if (!campaign || campaign.reward_type !== "ldc") throw notFound();

  const released = await releaseUserLdcHold(db, campaign.id, user.id, Date.now());
  if (!released) {
    throw new HttpError(409, "no_active_hold", "当前没有可释放的预留名额。");
  }
  return json({ ok: true, released: true });
}

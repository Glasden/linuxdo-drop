import { LDC_HOLD_MAX_MINUTES, LDC_HOLD_MIN_MINUTES, getLdcConfig } from "./config";
import { HttpError, empty, invalidInput, isObject, json, notFound, requireObject } from "./http";
import { formatCode, normalizeAnswer, randomCode, randomSlug } from "./inputs";
import {
  LDC_MAX_COUNT, LDC_MAX_TOTAL_CENTS, LDC_MIN_COUNT, RECLAIMED_CENTS_SQL, STALE_PENDING_MS,
  activeHoldPredicate, applyPayoutResult, buildRemark, distributeLdc, expiredHoldPredicate,
  formatLdcDisplay, generateLdcSlots, isLdcConfigured, ldcUnconfiguredError,
  markStalePendingClaim, releaseExpiredLdcHolds, releasePendingLdcClaim,
} from "./ldc";
import {
  campaignStatus, type CampaignRow, type CampaignStyle, type CampaignType, type Env,
  type LdcSplitMode, type PayoutStatus, type RewardType,
} from "./types";

interface AdminCampaignRow extends CampaignRow {
  prizes_total: number;
  prizes_claimed: number;
  cdks_total: number;
  cdks_used: number;
  claims_total: number;
  ldc_paid_cents: number;
  ldc_paid_count: number;
  ldc_pending_cents: number;
  ldc_pending_count: number;
  ldc_failed_cents: number;
  ldc_failed_count: number;
  ldc_uncertain_cents: number;
  ldc_uncertain_count: number;
  ldc_cancelled_cents: number;
  ldc_cancelled_count: number;
  ldc_held_count: number;
}

interface CampaignInput {
  slug: string;
  title: string;
  description: string;
  type: CampaignType;
  style: CampaignStyle;
  reward_type: RewardType;
  ldc_split_mode: LdcSplitMode | null;
  ldc_total_cents: number | null;
  ldc_count: number | null;
  ldc_hold_minutes: number | null;
  question: string | null;
  answers: string[];
  min_trust_level: number;
  starts_at: number | null;
  ends_at: number | null;
  published: boolean;
  listed: boolean;
}

const ADMIN_CAMPAIGNS = `
  SELECT c.*,
    (SELECT COUNT(*) FROM prizes p WHERE p.campaign_id = c.id) AS prizes_total,
    (SELECT COUNT(*) FROM cdks k WHERE k.campaign_id = c.id) AS cdks_total,
    COALESCE(cl.claims_total, 0) AS claims_total,
    COALESCE(cl.prizes_claimed, 0) AS prizes_claimed,
    COALESCE(cl.cdks_used, 0) AS cdks_used,
    COALESCE(cl.ldc_paid_cents, 0) AS ldc_paid_cents,
    COALESCE(cl.ldc_paid_count, 0) AS ldc_paid_count,
    COALESCE(cl.ldc_pending_cents, 0) AS ldc_pending_cents,
    COALESCE(cl.ldc_pending_count, 0) AS ldc_pending_count,
    COALESCE(cl.ldc_failed_cents, 0) AS ldc_failed_cents,
    COALESCE(cl.ldc_failed_count, 0) AS ldc_failed_count,
    COALESCE(cl.ldc_uncertain_cents, 0) AS ldc_uncertain_cents,
    COALESCE(cl.ldc_uncertain_count, 0) AS ldc_uncertain_count,
    COALESCE(cl.ldc_cancelled_cents, 0) AS ldc_cancelled_cents,
    COALESCE(cl.ldc_cancelled_count, 0) AS ldc_cancelled_count,
    COALESCE(cl.ldc_held_count, 0) AS ldc_held_count
  FROM campaigns c
  LEFT JOIN (
    SELECT c2.campaign_id,
      COUNT(*) AS claims_total,
      SUM(CASE WHEN c2.prize_id IS NOT NULL THEN 1 ELSE 0 END) AS prizes_claimed,
      SUM(CASE WHEN c2.cdk_id IS NOT NULL THEN 1 ELSE 0 END) AS cdks_used,
      SUM(CASE WHEN c2.payout_status = 'paid' THEN c2.ldc_amount_cents ELSE 0 END) AS ldc_paid_cents,
      SUM(CASE WHEN c2.payout_status = 'paid' THEN 1 ELSE 0 END) AS ldc_paid_count,
      SUM(CASE WHEN c2.payout_status = 'pending' THEN c2.ldc_amount_cents ELSE 0 END) AS ldc_pending_cents,
      SUM(CASE WHEN c2.payout_status = 'pending' THEN 1 ELSE 0 END) AS ldc_pending_count,
      SUM(CASE WHEN c2.payout_status = 'failed' THEN c2.ldc_amount_cents ELSE 0 END) AS ldc_failed_cents,
      SUM(CASE WHEN c2.payout_status = 'failed' THEN 1 ELSE 0 END) AS ldc_failed_count,
      SUM(CASE WHEN c2.payout_status = 'uncertain' THEN c2.ldc_amount_cents ELSE 0 END) AS ldc_uncertain_cents,
      SUM(CASE WHEN c2.payout_status = 'uncertain' THEN 1 ELSE 0 END) AS ldc_uncertain_count,
      SUM(CASE WHEN c2.payout_status = 'cancelled' THEN c2.ldc_amount_cents ELSE 0 END) AS ldc_cancelled_cents,
      SUM(CASE WHEN c2.payout_status = 'cancelled' THEN 1 ELSE 0 END) AS ldc_cancelled_count,
      SUM(CASE WHEN ${activeHoldPredicate("c2", "?1")} THEN 1 ELSE 0 END) AS ldc_held_count
    FROM claims c2
    WHERE NOT ${expiredHoldPredicate("c2", "?1")}
    GROUP BY c2.campaign_id
  ) cl ON cl.campaign_id = c.id
`;

function campaignInput(row: CampaignRow): CampaignInput {
  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    type: row.type,
    style: row.style,
    reward_type: row.reward_type,
    ldc_split_mode: row.ldc_split_mode,
    ldc_total_cents: row.ldc_total_cents,
    ldc_count: row.ldc_count,
    ldc_hold_minutes: row.ldc_hold_minutes,
    question: row.question,
    answers: JSON.parse(row.answers) as string[],
    min_trust_level: row.min_trust_level,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    published: row.published === 1,
    listed: row.listed === 1,
  };
}

function adminCampaign(row: AdminCampaignRow, now: number, defaultHoldMinutes: number) {
  const isLdc = row.reward_type === "ldc";
  const claimedCents =
    row.ldc_paid_cents +
    row.ldc_pending_cents +
    row.ldc_failed_cents +
    row.ldc_uncertain_cents +
    row.ldc_cancelled_cents;
  const unclaimedCents = isLdc ? Math.max(0, row.ldc_total_cents! - claimedCents) : 0;
  const effectiveReclaimedCents = isLdc && row.closed_at !== null
    ? unclaimedCents + row.ldc_cancelled_cents
    : row.reclaimed_cents;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    type: row.type,
    reward_type: row.reward_type,
    style: row.style,
    question: row.question,
    answers: JSON.parse(row.answers) as string[],
    min_trust_level: row.min_trust_level,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    closed_at: row.closed_at,
    close_reason: row.close_reason,
    published: row.published === 1,
    listed: row.listed === 1,
    status: campaignStatus(row, now),
    created_at: row.created_at,
    updated_at: row.updated_at,
    ldc_hold_minutes: isLdc ? row.ldc_hold_minutes : null,
    ldc_effective_hold_minutes: isLdc ? (row.ldc_hold_minutes ?? defaultHoldMinutes) : null,
    ldc_held_count: isLdc ? row.ldc_held_count : 0,
    ldc: isLdc
      ? {
        split_mode: row.ldc_split_mode!,
        total_cents: row.ldc_total_cents!,
        count: row.ldc_count!,
        unit_cents: row.ldc_split_mode === "fixed" ? row.ldc_total_cents! / row.ldc_count! : null,
      }
      : null,
    stats: {
      prizes_total: row.prizes_total,
      prizes_claimed: row.prizes_claimed,
      cdks_total: row.cdks_total,
      cdks_used: row.cdks_used,
      claims: row.claims_total,
      ldc: isLdc
        ? {
          total_cents: row.ldc_total_cents!,
          paid_cents: row.ldc_paid_cents,
          paid_count: row.ldc_paid_count,
          pending_cents: row.ldc_pending_cents,
          pending_count: row.ldc_pending_count,
          failed_cents: row.ldc_failed_cents,
          failed_count: row.ldc_failed_count,
          uncertain_cents: row.ldc_uncertain_cents,
          uncertain_count: row.ldc_uncertain_count,
          cancelled_cents: row.ldc_cancelled_cents,
          cancelled_count: row.ldc_cancelled_count,
          unclaimed_cents: unclaimedCents,
          reclaimed_cents: effectiveReclaimedCents,
        }
        : null,
    },
  };
}

function textField(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || (value.length > max && [...value].length > max)) {
    throw invalidInput(field, "请输入不超过 " + max + " 字的文本。");
  }
  return value;
}

function timeField(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw invalidInput(field, "请输入毫秒时间戳整数或 null。");
  }
  return value;
}

function booleanField(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw invalidInput(field, "请输入布尔值。");
  return value;
}

function validateCampaign(body: Record<string, unknown>): CampaignInput {
  const slug = body.slug === undefined ? "" : body.slug;
  if (typeof slug !== "string" || (slug !== "" && !/^[a-z0-9][a-z0-9-]{1,39}$/.test(slug))) {
    throw invalidInput("slug", "请输入 2 至 40 位小写字母、数字或连字符，首位须为字母或数字。");
  }
  const title = textField(body.title, "title", 100).trim();
  if (!title) throw invalidInput("title", "请输入活动标题。");
  const type = body.type;
  if (type !== "riddle" && type !== "cdk" && type !== "direct") {
    throw invalidInput("type", "请选择 riddle、cdk 或 direct。");
  }
  const style = body.style === undefined ? "pool" : body.style;
  if (style !== "pool" && style !== "gacha") {
    throw invalidInput("style", "请选择 pool 或 gacha。");
  }
  const rewardType = body.reward_type === undefined ? "prize" : body.reward_type;
  if (rewardType !== "prize" && rewardType !== "ldc") {
    throw invalidInput("reward_type", "请选择 prize 或 ldc。");
  }

  let ldcSplitMode: LdcSplitMode | null = null;
  let ldcTotalCents: number | null = null;
  let ldcCount: number | null = null;
  let ldcHoldMinutes: number | null = null;
  if (rewardType === "ldc") {
    if (body.ldc_split_mode !== "fixed" && body.ldc_split_mode !== "random") {
      throw invalidInput("ldc_split_mode", "请选择 fixed 或 random。");
    }
    if (typeof body.ldc_count !== "number" || !Number.isInteger(body.ldc_count) ||
        body.ldc_count < LDC_MIN_COUNT || body.ldc_count > LDC_MAX_COUNT) {
      throw invalidInput("ldc_count", `请输入 ${LDC_MIN_COUNT} 至 ${LDC_MAX_COUNT} 的整数。`);
    }
    if (typeof body.ldc_total_cents !== "number" || !Number.isInteger(body.ldc_total_cents) ||
        body.ldc_total_cents < body.ldc_count || body.ldc_total_cents > LDC_MAX_TOTAL_CENTS) {
      throw invalidInput("ldc_total_cents", `总金额须至少为每份 0.01 LDC 且不超过 1,000,000.00 LDC。`);
    }
    if (body.ldc_split_mode === "fixed" && body.ldc_total_cents % body.ldc_count !== 0) {
      throw invalidInput("ldc_total_cents", "定额红包总金额必须能被份数整除。");
    }
    if (body.ldc_hold_minutes !== undefined && body.ldc_hold_minutes !== null && body.ldc_hold_minutes !== "") {
      if (
        typeof body.ldc_hold_minutes !== "number" ||
        !Number.isInteger(body.ldc_hold_minutes) ||
        body.ldc_hold_minutes < LDC_HOLD_MIN_MINUTES ||
        body.ldc_hold_minutes > LDC_HOLD_MAX_MINUTES
      ) {
        throw invalidInput(
          "ldc_hold_minutes",
          `请输入 ${LDC_HOLD_MIN_MINUTES} 至 ${LDC_HOLD_MAX_MINUTES} 的整数，或留空使用默认宽限期。`,
        );
      }
      ldcHoldMinutes = body.ldc_hold_minutes;
    }
    ldcSplitMode = body.ldc_split_mode;
    ldcTotalCents = body.ldc_total_cents;
    ldcCount = body.ldc_count;
  } else {
    if (body.ldc_split_mode !== undefined && body.ldc_split_mode !== null) {
      throw invalidInput("ldc_split_mode", "奖品池活动不能设置 LDC 红包参数。");
    }
    if (body.ldc_total_cents !== undefined && body.ldc_total_cents !== null) {
      throw invalidInput("ldc_total_cents", "奖品池活动不能设置 LDC 红包参数。");
    }
    if (body.ldc_count !== undefined && body.ldc_count !== null) {
      throw invalidInput("ldc_count", "奖品池活动不能设置 LDC 红包参数。");
    }
    if (body.ldc_hold_minutes !== undefined && body.ldc_hold_minutes !== null) {
      throw invalidInput("ldc_hold_minutes", "奖品池活动不能设置 LDC 红包参数。");
    }
  }

  const description = textField(body.description === undefined ? "" : body.description, "description", 5000);
  const question = body.question === undefined || body.question === null
    ? null
    : textField(body.question, "question", 2000);
  if (type === "riddle" && !question?.trim()) throw invalidInput("question", "请输入谜题。");

  const rawAnswers = body.answers === undefined ? [] : body.answers;
  if (!Array.isArray(rawAnswers) || rawAnswers.length > 50) {
    throw invalidInput("answers", "请提交最多 50 个答案。");
  }
  const answers = rawAnswers.map((answer) => textField(answer, "answers", 200));
  if (type === "riddle" && !answers.some((answer) => normalizeAnswer(answer))) {
    throw invalidInput("answers", "至少填写一个规范化后非空的答案。");
  }

  const minTrust = body.min_trust_level === undefined ? 0 : body.min_trust_level;
  if (typeof minTrust !== "number" || !Number.isInteger(minTrust) || minTrust < 0 || minTrust > 4) {
    throw invalidInput("min_trust_level", "请输入 0 至 4 的整数。");
  }
  const starts = timeField(body.starts_at, "starts_at");
  const ends = timeField(body.ends_at, "ends_at");
  if (starts !== null && ends !== null && ends <= starts) {
    throw invalidInput("ends_at", "结束时间必须晚于开始时间。");
  }

  return {
    slug, title, description, type, style, reward_type: rewardType,
    ldc_split_mode: ldcSplitMode, ldc_total_cents: ldcTotalCents, ldc_count: ldcCount,
    ldc_hold_minutes: ldcHoldMinutes,
    question, answers, min_trust_level: minTrust,
    starts_at: starts, ends_at: ends,
    published: booleanField(body.published, "published", false),
    listed: booleanField(body.listed, "listed", true),
  };
}

function inputBindings(input: CampaignInput, slug: string) {
  return [
    slug, input.title, input.description, input.type, input.style, input.reward_type,
    input.ldc_split_mode, input.ldc_total_cents, input.ldc_count,
    input.question, JSON.stringify(input.answers),
    input.min_trust_level, input.starts_at, input.ends_at,
    Number(input.published), Number(input.listed), input.ldc_hold_minutes,
  ];
}

function slugTaken(): HttpError {
  return new HttpError(409, "slug_taken", "此 slug 已被使用。");
}

function uniqueConflict(error: unknown, column: string): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed: " + column);
}

async function baseCampaign(db: D1Database, id: number): Promise<CampaignRow> {
  const row = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first<CampaignRow>();
  if (!row) throw notFound();
  return row;
}

function loadAdminCampaignRow(db: D1Database, id: number, now = Date.now()): Promise<AdminCampaignRow | null> {
  return db.prepare(ADMIN_CAMPAIGNS + " WHERE c.id = ?2").bind(now, id).first<AdminCampaignRow>();
}

export async function listAdminCampaigns(env: Env): Promise<Response> {
  const now = Date.now();
  const defaultHoldMinutes = getLdcConfig(env).holdGraceMinutes;
  const { results } = await env.DB.prepare(
    ADMIN_CAMPAIGNS + " ORDER BY c.created_at DESC, c.id DESC LIMIT 5000",
  ).bind(now).all<AdminCampaignRow>();
  return json({
    campaigns: results.map((row) => adminCampaign(row, now, defaultHoldMinutes)),
    ldc_configured: isLdcConfigured(env),
    default_ldc_hold_minutes: defaultHoldMinutes,
  });
}

export async function getAdminCampaign(env: Env, id: number, status = 200): Promise<Response> {
  const now = Date.now();
  const row = await loadAdminCampaignRow(env.DB, id, now);
  if (!row) throw notFound();
  const defaultHoldMinutes = getLdcConfig(env).holdGraceMinutes;
  return json({
    campaign: adminCampaign(row, now, defaultHoldMinutes),
    ldc_configured: isLdcConfigured(env),
    default_ldc_hold_minutes: defaultHoldMinutes,
  }, status);
}

export async function createCampaign(env: Env, body: unknown): Promise<Response> {
  const db = env.DB;
  const input = validateCampaign(requireObject(body));
  const now = Date.now();

  if (input.reward_type === "ldc") {
    const slots = generateLdcSlots(input.ldc_split_mode!, input.ldc_total_cents!, input.ldc_count!);
    const slotsJson = JSON.stringify(slots);
    while (true) {
      const slug = input.slug || randomSlug();
      try {
        const [insertRes, slotsRes] = await db.batch([
          db.prepare(`
            INSERT INTO campaigns (
              slug, title, description, type, style, reward_type,
              ldc_split_mode, ldc_total_cents, ldc_count,
              question, answers, min_trust_level, starts_at, ends_at,
              published, listed, ldc_hold_minutes, created_at, updated_at
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)
            RETURNING id
          `).bind(...inputBindings(input, slug), now),
          db.prepare(`
            INSERT INTO ldc_slots (campaign_id, seq, amount_cents)
            SELECT c.id, CAST(item.key AS INTEGER) + 1, CAST(item.value AS INTEGER)
            FROM campaigns c, json_each(?2) item
            WHERE c.slug = ?1
          `).bind(slug, slotsJson),
        ]);
        const inserted = insertRes.results[0] as { id: number } | undefined;
        if (inserted && typeof inserted.id === "number" && slotsRes.meta.changes === slots.length) {
          return getAdminCampaign(env, inserted.id, 201);
        }
        throw new Error("Failed to insert LDC campaign slots");
      } catch (error) {
        if (!uniqueConflict(error, "campaigns.slug")) throw error;
        if (input.slug) throw slugTaken();
      }
    }
  }

  while (true) {
    const slug = input.slug || randomSlug();
    const id = await db.prepare(`
      INSERT INTO campaigns (
        slug, title, description, type, style, reward_type,
        ldc_split_mode, ldc_total_cents, ldc_count,
        question, answers, min_trust_level, starts_at, ends_at,
        published, listed, ldc_hold_minutes, created_at, updated_at
      )
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)
      ON CONFLICT (slug) DO NOTHING RETURNING id
    `).bind(...inputBindings(input, slug), now).first<number>("id");
    if (id !== null) return getAdminCampaign(env, id, 201);
    if (input.slug) throw slugTaken();
  }
}

export async function updateCampaign(env: Env, id: number, body: unknown): Promise<Response> {
  const db = env.DB;
  const patch = requireObject(body);
  while (true) {
    const stored = await baseCampaign(db, id);
    if ("type" in patch && patch.type !== stored.type) {
      throw new HttpError(400, "type_immutable", "活动类型创建后不能修改。");
    }
    if ("reward_type" in patch && patch.reward_type !== stored.reward_type) {
      throw new HttpError(400, "reward_type_immutable", "奖励类型创建后不能修改。");
    }

    const ldcChanged =
      ("ldc_split_mode" in patch && patch.ldc_split_mode !== stored.ldc_split_mode) ||
      ("ldc_total_cents" in patch && patch.ldc_total_cents !== stored.ldc_total_cents) ||
      ("ldc_count" in patch && patch.ldc_count !== stored.ldc_count);
    const startsChanged = "starts_at" in patch && patch.starts_at !== stored.starts_at;
    const endsChanged = "ends_at" in patch && patch.ends_at !== stored.ends_at;
    const republishing = "published" in patch && patch.published === true && stored.published !== 1;

    if (stored.closed_at !== null && (startsChanged || endsChanged || ldcChanged || republishing)) {
      throw new HttpError(409, "campaign_closed", "活动已结束收回，不能再修改时间、红包配置或重新发布。");
    }

    if (stored.reward_type === "ldc" && ldcChanged) {
      let claimsCount = await db.prepare("SELECT COUNT(*) AS n FROM claims WHERE campaign_id = ?")
        .bind(id).first<number>("n");
      if ((claimsCount ?? 0) > 0) {
        await releaseExpiredLdcHolds(db, Date.now(), id);
        claimsCount = await db.prepare("SELECT COUNT(*) AS n FROM claims WHERE campaign_id = ?")
          .bind(id).first<number>("n");
        if ((claimsCount ?? 0) > 0) {
          throw new HttpError(409, "ldc_config_locked", "已有用户领取，红包金额与份数配置已锁定。");
        }
      }
    }

    const input = validateCampaign({ ...campaignInput(stored), ...patch });
    const slug = input.slug || randomSlug();
    const now = Date.now();

    try {
      if (stored.reward_type === "ldc" && ldcChanged) {
        const slots = generateLdcSlots(input.ldc_split_mode!, input.ldc_total_cents!, input.ldc_count!);
        const slotsJson = JSON.stringify(slots);
        // Guard every statement in db.batch() so a concurrent claim, close, or revision bump
        // leaves all existing ldc_slots untouched.
        const [, , updateRes] = await db.batch([
          db.prepare(`
            DELETE FROM ldc_slots
            WHERE campaign_id = ?1
              AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)
              AND EXISTS (SELECT 1 FROM campaigns WHERE id = ?1 AND revision = ?2 AND closed_at IS NULL)
          `).bind(id, stored.revision),
          db.prepare(`
            INSERT INTO ldc_slots (campaign_id, seq, amount_cents)
            SELECT c.id, CAST(item.key AS INTEGER) + 1, CAST(item.value AS INTEGER)
            FROM campaigns c, json_each(?3) item
            WHERE c.id = ?1 AND c.revision = ?2 AND c.closed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)
          `).bind(id, stored.revision, slotsJson),
          db.prepare(`
            UPDATE campaigns SET slug = ?1, title = ?2, description = ?3, type = ?4, style = ?5,
              reward_type = ?6, ldc_split_mode = ?7, ldc_total_cents = ?8, ldc_count = ?9,
              question = ?10, answers = ?11, min_trust_level = ?12, starts_at = ?13, ends_at = ?14,
              published = ?15, listed = ?16, ldc_hold_minutes = ?17, updated_at = ?18, revision = revision + 1
            WHERE id = ?19 AND revision = ?20 AND closed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?19)
            RETURNING id
          `).bind(...inputBindings(input, slug), now, id, stored.revision),
        ]);
        if (updateRes.results.length === 1) return getAdminCampaign(env, id);
      } else {
        const requireOpen = startsChanged || endsChanged || republishing;
        const openClause = requireOpen ? " AND closed_at IS NULL" : "";
        // Merge again if another PATCH changed the row after it was read.
        const updated = await db.prepare(`
          UPDATE campaigns SET slug = ?1, title = ?2, description = ?3, type = ?4, style = ?5,
            reward_type = ?6, ldc_split_mode = ?7, ldc_total_cents = ?8, ldc_count = ?9,
            question = ?10, answers = ?11, min_trust_level = ?12, starts_at = ?13, ends_at = ?14,
            published = ?15, listed = ?16, ldc_hold_minutes = ?17, updated_at = ?18, revision = revision + 1
          WHERE id = ?19 AND revision = ?20${openClause}
          RETURNING id
        `).bind(...inputBindings(input, slug), now, id, stored.revision).first<number>("id");
        if (updated !== null) return getAdminCampaign(env, id);
      }
    } catch (error) {
      if (!uniqueConflict(error, "campaigns.slug")) throw error;
      if (input.slug) throw slugTaken();
    }
  }
}

export async function deleteCampaign(db: D1Database, id: number): Promise<Response> {
  const stored = await baseCampaign(db, id);
  if (stored.reward_type === "ldc") {
    const runDelete = () => db.batch([
      db.prepare("DELETE FROM attempts WHERE campaign_id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
      db.prepare("DELETE FROM prizes WHERE campaign_id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
      db.prepare("DELETE FROM cdks WHERE campaign_id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
      db.prepare("DELETE FROM ldc_slots WHERE campaign_id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
      db.prepare("DELETE FROM ldc_hold_releases WHERE campaign_id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
      db.prepare("DELETE FROM campaigns WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM claims WHERE campaign_id = ?1)").bind(id),
    ]);
    let [, , , , , deleted] = await runDelete();
    if (deleted.meta.changes === 0) {
      await releaseExpiredLdcHolds(db, Date.now(), id);
      [, , , , , deleted] = await runDelete();
    }
    if (deleted.meta.changes === 0) {
      const stillThere = await db.prepare("SELECT id FROM campaigns WHERE id = ?").bind(id).first();
      if (stillThere) {
        throw new HttpError(409, "ldc_has_claims", "已有领取记录的 LDC 红包活动不能删除，请改为结束并收回余量。");
      }
      throw notFound();
    }
    return empty();
  }

  const [, , , , , , deleted] = await db.batch([
    db.prepare("DELETE FROM claims WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM attempts WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM prizes WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM cdks WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM ldc_slots WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM ldc_hold_releases WHERE campaign_id = ?").bind(id),
    db.prepare("DELETE FROM campaigns WHERE id = ?").bind(id),
  ]);
  if (deleted.meta.changes === 0) throw notFound();
  return empty();
}

export async function closeCampaign(env: Env, id: number): Promise<Response> {
  const db = env.DB;
  const stored = await baseCampaign(db, id);
  if (stored.reward_type !== "ldc") {
    throw new HttpError(400, "wrong_reward_type", "只有 LDC 红包活动支持结束并收回余量。");
  }
  const now = Date.now();
  const defaultHoldMinutes = getLdcConfig(env).holdGraceMinutes;
  await releaseExpiredLdcHolds(db, now, id);
  if (stored.closed_at !== null) {
    const row = await loadAdminCampaignRow(db, id, now);
    if (!row) throw notFound();
    return json({
      campaign: adminCampaign(row, now, defaultHoldMinutes),
      reclaimed_cents: row.reclaimed_cents,
      already_closed: true,
    });
  }

  const closed = await db.prepare(`
    UPDATE campaigns
    SET closed_at = ?2,
        close_reason = 'manual',
        reclaimed_cents = ${RECLAIMED_CENTS_SQL},
        updated_at = ?2,
        revision = revision + 1
    WHERE id = ?1 AND reward_type = 'ldc' AND closed_at IS NULL
    RETURNING reclaimed_cents
  `).bind(id, now).first<{ reclaimed_cents: number }>();

  const row = await loadAdminCampaignRow(db, id, now);
  if (!row) throw notFound();
  return json({
    campaign: adminCampaign(row, now, defaultHoldMinutes),
    reclaimed_cents: row.reclaimed_cents,
    already_closed: closed === null,
  });
}

interface PrizeRow {
  id: number;
  content: string;
  claimed_at: number | null;
  user_id: number | null;
  username: string | null;
}

async function requirePrizeCampaign(db: D1Database, campaignId: number): Promise<CampaignRow> {
  const campaign = await baseCampaign(db, campaignId);
  if (campaign.reward_type !== "prize") {
    throw new HttpError(400, "wrong_reward_type", "LDC 红包活动不使用奖品池。");
  }
  return campaign;
}

export async function listPrizes(db: D1Database, campaignId: number): Promise<Response> {
  await requirePrizeCampaign(db, campaignId);
  const { results } = await db.prepare(`
    SELECT p.id, p.content, cl.claimed_at, u.id AS user_id, u.username
    FROM prizes p LEFT JOIN claims cl ON cl.prize_id = p.id LEFT JOIN users u ON u.id = cl.user_id
    WHERE p.campaign_id = ? ORDER BY p.id LIMIT 5000
  `).bind(campaignId).all<PrizeRow>();
  return json({
    prizes: results.map((row) => ({
      id: row.id,
      content: row.content,
      claimed: row.claimed_at !== null,
      claimed_at: row.claimed_at,
      claimed_by: row.user_id === null ? null : { id: row.user_id, username: row.username },
    })),
  });
}

export async function addPrizes(db: D1Database, campaignId: number, body: unknown): Promise<Response> {
  await requirePrizeCampaign(db, campaignId);
  const { contents } = requireObject(body);
  if (!Array.isArray(contents) || contents.length > 1000) {
    throw invalidInput("contents", "请提交最多 1000 项奖品。");
  }
  const prizes = contents.map((value) => {
    if (typeof value !== "string") throw invalidInput("contents", "每项奖品必须为文本。");
    return textField(value.trim(), "contents", 2000);
  }).filter(Boolean);
  if (prizes.length === 0) return json({ added: 0 }, 201);

  // Keep each statement within D1's 100 bound parameters and import atomically.
  const statements: D1PreparedStatement[] = [];
  for (let start = 0; start < prizes.length; start += 99) {
    const chunk = prizes.slice(start, start + 99);
    const placeholders = chunk.map(() => "(?)").join(", ");
    statements.push(db.prepare(`
      WITH target AS (SELECT id FROM campaigns WHERE id = ? AND reward_type = 'prize'),
           items(content) AS (VALUES ${placeholders})
      INSERT INTO prizes (campaign_id, content) SELECT target.id, items.content FROM target, items
    `).bind(campaignId, ...chunk));
  }
  const results = await db.batch(statements);
  const added = results.reduce((total, result) => total + result.meta.changes, 0);
  if (added === 0) throw notFound();
  return json({ added }, 201);
}

export async function deletePrize(db: D1Database, campaignId: number, prizeId: number): Promise<Response> {
  await requirePrizeCampaign(db, campaignId);
  const deleted = await db.prepare(`
    DELETE FROM prizes WHERE campaign_id = ? AND id = ?
      AND NOT EXISTS (SELECT 1 FROM claims WHERE prize_id = prizes.id)
  `).bind(campaignId, prizeId).run();
  if (deleted.meta.changes === 0) {
    const claimed = await db.prepare("SELECT id FROM claims WHERE campaign_id = ? AND prize_id = ?")
      .bind(campaignId, prizeId).first();
    if (claimed) throw new HttpError(409, "prize_claimed", "已领取的奖品不能删除。");
  }
  return empty();
}

interface CdkRow {
  id: number;
  code: string;
  used_at: number | null;
  user_id: number | null;
  username: string | null;
}

export async function listCdks(db: D1Database, campaignId: number): Promise<Response> {
  await baseCampaign(db, campaignId);
  const now = Date.now();
  const { results } = await db.prepare(`
    SELECT k.id, k.code, cl.claimed_at AS used_at, u.id AS user_id, u.username
    FROM cdks k
    LEFT JOIN claims cl ON cl.cdk_id = k.id AND NOT ${expiredHoldPredicate("cl", "?2")}
    LEFT JOIN users u ON u.id = cl.user_id
    WHERE k.campaign_id = ?1 ORDER BY k.id LIMIT 5000
  `).bind(campaignId, now).all<CdkRow>();
  return json({
    cdks: results.map((row) => ({
      id: row.id,
      code: formatCode(row.code),
      used: row.used_at !== null,
      used_at: row.used_at,
      used_by: row.user_id === null ? null : { id: row.user_id, username: row.username },
    })),
  });
}

export async function addCdks(db: D1Database, campaignId: number, body: unknown): Promise<Response> {
  const campaign = await baseCampaign(db, campaignId);
  if (campaign.type !== "cdk") throw new HttpError(400, "wrong_type", "只有 CDK 活动可以生成 CDK。");
  const { count } = requireObject(body);
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 1000) {
    throw invalidInput("count", "请输入 1 至 1000 的整数。");
  }

  while (true) {
    const codes = new Set<string>();
    while (codes.size < count) codes.add(randomCode());
    try {
      const result = await db.prepare(`
        INSERT INTO cdks (campaign_id, code)
        SELECT c.id, item.value FROM campaigns c, json_each(?2) item WHERE c.id = ?1
      `).bind(campaignId, JSON.stringify([...codes])).run();
      if (result.meta.changes === 0) throw notFound();
      return json({ codes: Array.from(codes, formatCode) }, 201);
    } catch (error) {
      if (!uniqueConflict(error, "cdks.code")) throw error;
    }
  }
}

export async function deleteCdk(db: D1Database, campaignId: number, cdkId: number): Promise<Response> {
  const campaign = await baseCampaign(db, campaignId);
  const runDelete = () => db.prepare(`
    DELETE FROM cdks WHERE campaign_id = ? AND id = ?
      AND NOT EXISTS (SELECT 1 FROM claims WHERE cdk_id = cdks.id)
  `).bind(campaignId, cdkId).run();
  let deleted = await runDelete();
  if (deleted.meta.changes === 0 && campaign.reward_type === "ldc") {
    await releaseExpiredLdcHolds(db, Date.now(), campaignId);
    deleted = await runDelete();
  }
  if (deleted.meta.changes === 0) {
    const used = await db.prepare("SELECT id FROM claims WHERE campaign_id = ? AND cdk_id = ?")
      .bind(campaignId, cdkId).first();
    if (used) throw new HttpError(409, "code_used", "已使用的 CDK 不能删除。");
    deleted = await runDelete();
    if (deleted.meta.changes === 0) {
      const stillUsed = await db.prepare("SELECT id FROM claims WHERE campaign_id = ? AND cdk_id = ?")
        .bind(campaignId, cdkId).first();
      if (stillUsed) throw new HttpError(409, "code_used", "已使用的 CDK 不能删除。");
    }
  }
  return empty();
}

interface AdminClaimRow {
  id: number;
  campaign_id: number;
  campaign_title: string;
  reward_type: RewardType;
  ldc_hold_minutes: number | null;
  user_id: number;
  username: string;
  name: string;
  trust_level: number;
  prize_content: string | null;
  ldc_amount_cents: number | null;
  payout_status: PayoutStatus | null;
  out_trade_no: string | null;
  ldc_trade_no: string | null;
  payout_error: string | null;
  payout_error_code: string | null;
  payout_attempts: number;
  payout_started_at: number | null;
  hold_expires_at: number | null;
  hold_exempt: 0 | 1;
  paid_at: number | null;
  cdk_code: string | null;
  ip: string | null;
  claimed_at: number;
}

const ADMIN_CLAIM_SELECT = `
  SELECT cl.id, cl.campaign_id, c.title AS campaign_title, c.reward_type, c.ldc_hold_minutes,
    u.id AS user_id, u.username, u.name, u.trust_level,
    p.content AS prize_content, cl.ldc_amount_cents, cl.payout_status,
    cl.out_trade_no, cl.ldc_trade_no, cl.payout_error, cl.payout_error_code,
    cl.payout_attempts, cl.payout_started_at, cl.hold_expires_at, cl.hold_exempt, cl.paid_at,
    k.code AS cdk_code, cl.ip, cl.claimed_at
  FROM claims cl
  JOIN campaigns c ON c.id = cl.campaign_id
  JOIN users u ON u.id = cl.user_id
  LEFT JOIN prizes p ON p.id = cl.prize_id
  LEFT JOIN cdks k ON k.id = cl.cdk_id
`;

function formatAdminClaim(row: AdminClaimRow) {
  const isLdc = row.reward_type === "ldc";
  return {
    id: row.id,
    user: { id: row.user_id, username: row.username, name: row.name, trust_level: row.trust_level },
    reward_type: row.reward_type,
    prize_content: isLdc ? formatLdcDisplay(row.ldc_amount_cents!) : row.prize_content!,
    amount_cents: isLdc ? row.ldc_amount_cents! : null,
    payout_status: isLdc ? row.payout_status! : null,
    out_trade_no: isLdc ? row.out_trade_no! : null,
    trade_no: isLdc ? row.ldc_trade_no : null,
    payout_error: isLdc ? row.payout_error : null,
    payout_error_code: isLdc ? row.payout_error_code : null,
    payout_attempts: row.payout_attempts,
    hold_expires_at:
      isLdc &&
      row.payout_status === "failed" &&
      row.payout_error_code === "recipient_not_found" &&
      row.hold_exempt === 0
        ? row.hold_expires_at
        : null,
    paid_at: isLdc ? row.paid_at : null,
    cdk_code: row.cdk_code === null ? null : formatCode(row.cdk_code),
    ip: row.ip,
    claimed_at: row.claimed_at,
  };
}

function loadAdminClaim(db: D1Database, claimId: number): Promise<AdminClaimRow | null> {
  return db.prepare(ADMIN_CLAIM_SELECT + " WHERE cl.id = ?").bind(claimId).first<AdminClaimRow>();
}

export async function listAdminClaims(db: D1Database, campaignId: number): Promise<Response> {
  await baseCampaign(db, campaignId);
  const now = Date.now();
  const { results } = await db.prepare(
    ADMIN_CLAIM_SELECT +
    ` WHERE cl.campaign_id = ?1 AND NOT ${expiredHoldPredicate("cl", "?2")} ORDER BY cl.claimed_at DESC, cl.id DESC LIMIT 5000`,
  ).bind(campaignId, now).all<AdminClaimRow>();
  return json({ claims: results.map(formatAdminClaim) });
}

function adminHoldExpiredError(): HttpError {
  return new HttpError(409, "hold_expired", "该笔预留已超时并释放回奖池。");
}

export async function retryAdminClaimPayout(env: Env, claimId: number, body: unknown): Promise<Response> {
  let force = false;
  if (body !== undefined) {
    const obj = requireObject(body);
    if ("force" in obj) {
      if (typeof obj.force !== "boolean") throw invalidInput("force", "请输入布尔值。");
      force = obj.force;
    }
  }

  const db = env.DB;
  let row = await loadAdminClaim(db, claimId);
  if (!row) throw notFound();
  if (row.reward_type !== "ldc") {
    throw new HttpError(400, "wrong_reward_type", "只有 LDC 红包领取记录支持重试发放。");
  }

  const now = Date.now();
  await releaseExpiredLdcHolds(db, now, row.campaign_id);
  row = await loadAdminClaim(db, claimId);
  if (!row) throw adminHoldExpiredError();

  if (row.payout_status === "pending") {
    const startedAt = row.payout_started_at ?? row.claimed_at;
    if (now - startedAt >= STALE_PENDING_MS) {
      await markStalePendingClaim(db, row.id, now);
      row = await loadAdminClaim(db, claimId);
      if (!row) throw notFound();
    }
  }

  const handleBlockedStatus = (current: AdminClaimRow): Response => {
    if (current.payout_status === "paid") {
      return json({ claim: formatAdminClaim(current), already_paid: true });
    }
    if (current.payout_status === "cancelled") {
      throw new HttpError(409, "payout_cancelled", "该笔领款已取消，不能重试。");
    }
    if (current.payout_status === "pending") {
      throw new HttpError(409, "payout_in_progress", "正在发放中，请稍候查看结果。");
    }
    throw new HttpError(409, "payout_uncertain", "该笔领款状态待确认，核实未到账后请使用强制重试。");
  };

  if (row.payout_status !== "failed" && !(row.payout_status === "uncertain" && force)) {
    return handleBlockedStatus(row);
  }
  if (!isLdcConfigured(env)) {
    throw ldcUnconfiguredError();
  }

  const isHoldExempt = row.hold_exempt === 1;
  const prevHoldExpiresAt = row.hold_expires_at;

  const attempt = await db.prepare(`
    UPDATE claims
    SET payout_status = 'pending',
        payout_attempts = payout_attempts + 1,
        payout_started_at = ?2,
        payout_error = NULL,
        payout_error_code = NULL
    WHERE id = ?1
      AND payout_status IN ('failed', ?3)
      AND (payout_status = 'uncertain' OR payout_error_code IS NOT 'recipient_not_found' OR hold_exempt = 1 OR hold_expires_at IS NULL OR hold_expires_at > ?2)
    RETURNING payout_attempts
  `).bind(row.id, now, force ? "uncertain" : "failed").first<number>("payout_attempts");

  if (attempt === null) {
    const fresh = await loadAdminClaim(db, claimId);
    if (!fresh) throw adminHoldExpiredError();
    if (
      fresh.hold_exempt === 0 &&
      fresh.payout_status === "failed" &&
      fresh.payout_error_code === "recipient_not_found" &&
      fresh.hold_expires_at !== null &&
      fresh.hold_expires_at <= Date.now()
    ) {
      await releaseExpiredLdcHolds(db, Date.now(), fresh.campaign_id);
      throw adminHoldExpiredError();
    }
    return handleBlockedStatus(fresh);
  }

  const result = await distributeLdc(env, {
    userId: row.user_id,
    username: row.username,
    amountCents: row.ldc_amount_cents!,
    outTradeNo: row.out_trade_no!,
    remark: buildRemark(row.campaign_title),
  });
  const finishedAt = Date.now();
  let holdExpiresAt: number | null = null;
  if (result.status === "failed" && result.errorCode === "recipient_not_found" && !isHoldExempt) {
    if (prevHoldExpiresAt !== null && finishedAt >= prevHoldExpiresAt) {
      const released = await releasePendingLdcClaim(db, row.id, row.campaign_id, attempt, finishedAt);
      if (released) throw adminHoldExpiredError();
    }
    if (prevHoldExpiresAt === null) {
      const priorRelease = await db.prepare(
        "SELECT release_count FROM ldc_hold_releases WHERE campaign_id = ?1 AND user_id = ?2",
      ).bind(row.campaign_id, row.user_id).first<{ release_count: number }>();
      if (priorRelease !== null) {
        const released = await releasePendingLdcClaim(db, row.id, row.campaign_id, attempt, finishedAt);
        if (released) throw adminHoldExpiredError();
      }
    }
    const holdMinutes = row.ldc_hold_minutes ?? getLdcConfig(env).holdGraceMinutes;
    holdExpiresAt = prevHoldExpiresAt ?? (finishedAt + holdMinutes * 60_000);
  }
  const applied = await applyPayoutResult(db, row.id, result, { now: finishedAt, holdExpiresAt, attempt });
  const updated = await loadAdminClaim(db, claimId);
  if (!updated) throw adminHoldExpiredError();
  return json({
    claim: formatAdminClaim(updated),
    already_paid: !applied && updated.payout_status === "paid",
  });
}

export async function resolveAdminClaim(db: D1Database, claimId: number, body: unknown): Promise<Response> {
  const obj = requireObject(body);
  const action = obj.action;
  if (action !== "mark_paid" && action !== "cancel") {
    throw invalidInput("action", "请选择 mark_paid 或 cancel。");
  }

  let tradeNo: string | null = null;
  if (action === "mark_paid" && obj.trade_no !== undefined && obj.trade_no !== null) {
    if (typeof obj.trade_no !== "string") throw invalidInput("trade_no", "请输入文本。");
    const trimmed = obj.trade_no.trim();
    if ([...trimmed].length > 128) throw invalidInput("trade_no", "交易单号不能超过 128 字。");
    tradeNo = trimmed || null;
  }

  let row = await loadAdminClaim(db, claimId);
  if (!row) throw notFound();
  if (row.reward_type !== "ldc") {
    throw new HttpError(400, "wrong_reward_type", "只有 LDC 红包领取记录支持此操作。");
  }

  const now = Date.now();
  await releaseExpiredLdcHolds(db, now, row.campaign_id);
  row = await loadAdminClaim(db, claimId);
  if (!row) throw adminHoldExpiredError();

  if (row.payout_status === "pending") {
    const startedAt = row.payout_started_at ?? row.claimed_at;
    if (now - startedAt >= STALE_PENDING_MS) {
      await markStalePendingClaim(db, row.id, now);
      row = await loadAdminClaim(db, claimId);
      if (!row) throw notFound();
    }
  }

  const rejectResolvedStatus = (current: AdminClaimRow): never => {
    if (current.payout_status === "paid") {
      throw new HttpError(409, "already_paid", "该笔领款已标记为到账。");
    }
    if (current.payout_status === "cancelled") {
      throw new HttpError(409, "payout_cancelled", "该笔领款已取消。");
    }
    throw new HttpError(409, "payout_in_progress", "正在发放中，请稍候再处理。");
  };

  if (row.payout_status !== "failed" && row.payout_status !== "uncertain") {
    rejectResolvedStatus(row);
  }

  if (action === "mark_paid") {
    const res = await db.prepare(`
      UPDATE claims
      SET payout_status = 'paid',
          ldc_trade_no = COALESCE(?2, ldc_trade_no),
          paid_at = ?3,
          payout_error = NULL,
          payout_error_code = NULL,
          hold_expires_at = NULL
      WHERE id = ?1 AND payout_status IN ('failed', 'uncertain')
    `).bind(row.id, tradeNo, now).run();
    if (res.meta.changes === 0) {
      const fresh = await loadAdminClaim(db, claimId);
      if (!fresh) throw adminHoldExpiredError();
      rejectResolvedStatus(fresh);
    }
  } else {
    const [updateRes] = await db.batch([
      db.prepare(`
        UPDATE claims
        SET payout_status = 'cancelled',
            payout_error = NULL,
            payout_error_code = NULL,
            hold_expires_at = NULL,
            paid_at = NULL
        WHERE id = ?1 AND payout_status IN ('failed', 'uncertain')
      `).bind(row.id),
      db.prepare(`
        UPDATE campaigns
        SET reclaimed_cents = ${RECLAIMED_CENTS_SQL},
            updated_at = ?2,
            revision = revision + 1
        WHERE id = ?1 AND reward_type = 'ldc' AND closed_at IS NOT NULL
          AND reclaimed_cents != ${RECLAIMED_CENTS_SQL}
      `).bind(row.campaign_id, now),
    ]);
    if (updateRes.meta.changes === 0) {
      const fresh = await loadAdminClaim(db, claimId);
      if (!fresh) throw adminHoldExpiredError();
      rejectResolvedStatus(fresh);
    }
  }

  const updated = await loadAdminClaim(db, claimId);
  if (!updated) throw notFound();
  return json({ claim: formatAdminClaim(updated) });
}

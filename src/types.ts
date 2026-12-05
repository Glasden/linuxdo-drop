export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_USER_IDS?: string;
  LINUXDO_CLIENT_ID?: string;
  LINUXDO_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  DEV_LOGIN?: string;
  ALLOW_HTTP?: string;
  LDC_CLIENT_ID?: string;
  LDC_CLIENT_SECRET?: string;
  LDC_API_BASE?: string;
  LDC_HOLD_GRACE_MINUTES?: string;
  SITE_NAME?: string;
  SITE_SUBTITLE?: string;
  SITE_FOOTER?: string;
  CARD_BRAND?: string;
}

export interface UserRow {
  id: number;
  username: string;
  name: string;
  avatar_url: string | null;
  trust_level: number;
  active: 0 | 1;
  silenced: 0 | 1;
}

export type CampaignType = "riddle" | "cdk" | "direct";
export type RewardType = "prize" | "ldc";
export type LdcSplitMode = "fixed" | "random";
export type CloseReason = "expired" | "manual";
export type PayoutStatus = "pending" | "paid" | "failed" | "uncertain" | "cancelled";
export type DefinitePayoutErrorCode =
  | "recipient_not_found"
  | "username_mismatch"
  | "insufficient_balance"
  | "auth_failed"
  | "upstream_rejected";
export type AmbiguousPayoutErrorCode =
  | "network_uncertain"
  | "upstream_5xx"
  | "invalid_response"
  | "payout_timeout";
export type PayoutErrorCode = DefinitePayoutErrorCode | AmbiguousPayoutErrorCode;
export type CampaignStyle = "pool" | "gacha";
export type CampaignStatus = "upcoming" | "active" | "ended";

export interface CampaignRow {
  id: number;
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
  answers: string;
  min_trust_level: number;
  starts_at: number | null;
  ends_at: number | null;
  closed_at: number | null;
  close_reason: CloseReason | null;
  reclaimed_cents: number;
  published: 0 | 1;
  listed: 0 | 1;
  created_at: number;
  updated_at: number;
  revision: number;
}

export interface PublicLdcInfo {
  split_mode: LdcSplitMode;
  total_cents: number;
  unit_cents: number | null;
  hold_minutes: number;
  held_count: number;
  next_release_at: number | null;
}

export interface PublicPrizeClaim {
  id: number;
  reward_type: "prize";
  content: string;
  claimed_at: number;
}

export interface PublicLdcClaim {
  id: number;
  reward_type: "ldc";
  content: string | null;
  amount_cents: number | null;
  payout_status: PayoutStatus;
  out_trade_no: string;
  trade_no: string | null;
  payout_error: string | null;
  payout_error_code: string | null;
  hold_expires_at: number | null;
  claimed_at: number;
  paid_at: number | null;
}

export type PublicClaim = PublicPrizeClaim | PublicLdcClaim;

export function campaignStatus(
  row: Pick<CampaignRow, "starts_at" | "ends_at" | "closed_at">,
  now: number,
): CampaignStatus {
  if (row.closed_at !== null) return "ended";
  if (row.starts_at !== null && now < row.starts_at) return "upcoming";
  if (row.ends_at !== null && now >= row.ends_at) return "ended";
  return "active";
}

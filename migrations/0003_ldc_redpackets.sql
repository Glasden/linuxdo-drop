PRAGMA defer_foreign_keys = ON;

-- Copy child tables into unreferenced staging tables so we can drop in strict
-- leaf-to-root order without triggering SQLite's deferred FK counter on DROP TABLE.
CREATE TABLE _mig_prizes AS SELECT id, campaign_id, content FROM prizes;
CREATE TABLE _mig_cdks AS SELECT id, campaign_id, code FROM cdks;
CREATE TABLE _mig_claims AS SELECT id, campaign_id, user_id, prize_id, cdk_id, ip, claimed_at FROM claims;
CREATE TABLE _mig_attempts AS SELECT id, campaign_id, user_id, ip, created_at FROM attempts;

DROP TABLE claims;
DROP TABLE attempts;
DROP TABLE prizes;
DROP TABLE cdks;

CREATE TABLE campaigns_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('riddle', 'cdk', 'direct')),
  style TEXT NOT NULL DEFAULT 'pool' CHECK (style IN ('pool', 'gacha')),
  reward_type TEXT NOT NULL DEFAULT 'prize' CHECK (reward_type IN ('prize', 'ldc')),
  ldc_split_mode TEXT CHECK (ldc_split_mode IS NULL OR ldc_split_mode IN ('fixed', 'random')),
  ldc_total_cents INTEGER CHECK (ldc_total_cents IS NULL OR ldc_total_cents > 0),
  ldc_count INTEGER CHECK (ldc_count IS NULL OR ldc_count > 0),
  question TEXT,
  answers TEXT NOT NULL DEFAULT '[]',
  min_trust_level INTEGER NOT NULL DEFAULT 0 CHECK (min_trust_level BETWEEN 0 AND 4),
  starts_at INTEGER,
  ends_at INTEGER,
  closed_at INTEGER,
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN ('expired', 'manual')),
  reclaimed_cents INTEGER NOT NULL DEFAULT 0 CHECK (reclaimed_cents >= 0),
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (
    (reward_type = 'prize' AND ldc_split_mode IS NULL AND ldc_total_cents IS NULL AND ldc_count IS NULL)
    OR
    (reward_type = 'ldc' AND ldc_split_mode IN ('fixed', 'random') AND ldc_total_cents >= ldc_count AND ldc_count >= 1)
  )
);

INSERT INTO campaigns_new (
  id, slug, title, description, type, style, question, answers, min_trust_level,
  starts_at, ends_at, published, listed, created_at, updated_at, revision
)
SELECT
  id, slug, title, description, type, style, question, answers, min_trust_level,
  starts_at, ends_at, published, listed, created_at, updated_at, revision
FROM campaigns;

DROP TABLE campaigns;
ALTER TABLE campaigns_new RENAME TO campaigns;

CREATE INDEX campaigns_public_order
  ON campaigns (created_at DESC, id DESC) WHERE published = 1 AND listed = 1;
CREATE INDEX campaigns_admin_order ON campaigns (created_at DESC, id DESC);
CREATE INDEX campaigns_ldc_expiring
  ON campaigns (ends_at)
  WHERE reward_type = 'ldc' AND published = 1 AND closed_at IS NULL AND ends_at IS NOT NULL;

CREATE TABLE prizes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  content TEXT NOT NULL,
  UNIQUE (campaign_id, id)
);

INSERT INTO prizes (id, campaign_id, content)
SELECT id, campaign_id, content FROM _mig_prizes;

CREATE TABLE cdks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  code TEXT NOT NULL UNIQUE,
  UNIQUE (campaign_id, id)
);

INSERT INTO cdks (id, campaign_id, code)
SELECT id, campaign_id, code FROM _mig_cdks;

CREATE TABLE ldc_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  seq INTEGER NOT NULL CHECK (seq > 0),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  UNIQUE (campaign_id, id),
  UNIQUE (campaign_id, seq)
);

CREATE TABLE claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  user_id INTEGER NOT NULL REFERENCES users (id),
  prize_id INTEGER UNIQUE,
  ldc_slot_id INTEGER UNIQUE,
  cdk_id INTEGER UNIQUE,
  ip TEXT,
  claimed_at INTEGER NOT NULL,
  ldc_amount_cents INTEGER CHECK (ldc_amount_cents IS NULL OR ldc_amount_cents > 0),
  payout_status TEXT CHECK (payout_status IS NULL OR payout_status IN ('pending', 'paid', 'failed', 'uncertain', 'cancelled')),
  out_trade_no TEXT UNIQUE,
  ldc_trade_no TEXT,
  payout_error TEXT,
  payout_error_code TEXT,
  payout_attempts INTEGER NOT NULL DEFAULT 0 CHECK (payout_attempts >= 0),
  payout_started_at INTEGER,
  paid_at INTEGER,
  UNIQUE (campaign_id, user_id),
  FOREIGN KEY (campaign_id, prize_id) REFERENCES prizes (campaign_id, id),
  FOREIGN KEY (campaign_id, ldc_slot_id) REFERENCES ldc_slots (campaign_id, id),
  FOREIGN KEY (campaign_id, cdk_id) REFERENCES cdks (campaign_id, id),
  CHECK (
    (prize_id IS NOT NULL AND ldc_slot_id IS NULL AND ldc_amount_cents IS NULL AND payout_status IS NULL AND out_trade_no IS NULL)
    OR
    (prize_id IS NULL AND ldc_slot_id IS NOT NULL AND ldc_amount_cents > 0 AND payout_status IS NOT NULL AND out_trade_no IS NOT NULL)
  )
);

INSERT INTO claims (id, campaign_id, user_id, prize_id, cdk_id, ip, claimed_at)
SELECT id, campaign_id, user_id, prize_id, cdk_id, ip, claimed_at FROM _mig_claims;

CREATE INDEX claims_by_user ON claims (user_id, claimed_at DESC, id DESC);
CREATE INDEX claims_by_campaign ON claims (campaign_id, claimed_at DESC, id DESC);
CREATE INDEX claims_payout_active
  ON claims (payout_status, payout_started_at)
  WHERE payout_status IN ('pending', 'failed', 'uncertain');

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  user_id INTEGER NOT NULL REFERENCES users (id),
  ip TEXT,
  created_at INTEGER NOT NULL
);

INSERT INTO attempts (id, campaign_id, user_id, ip, created_at)
SELECT id, campaign_id, user_id, ip, created_at FROM _mig_attempts;

CREATE INDEX attempts_by_user ON attempts (campaign_id, user_id, created_at DESC);
CREATE INDEX attempts_by_ip ON attempts (ip, created_at DESC) WHERE ip IS NOT NULL;
CREATE INDEX attempts_by_time ON attempts (created_at);

DROP TABLE _mig_prizes;
DROP TABLE _mig_cdks;
DROP TABLE _mig_claims;
DROP TABLE _mig_attempts;

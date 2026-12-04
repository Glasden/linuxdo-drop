ALTER TABLE campaigns
  ADD COLUMN style TEXT NOT NULL DEFAULT 'pool' CHECK (style IN ('pool', 'gacha'));

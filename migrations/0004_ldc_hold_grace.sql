ALTER TABLE campaigns
  ADD COLUMN ldc_hold_minutes INTEGER CHECK (
    ldc_hold_minutes IS NULL
    OR (typeof(ldc_hold_minutes) = 'integer' AND ldc_hold_minutes >= 1 AND ldc_hold_minutes <= 1440)
  );

ALTER TABLE claims
  ADD COLUMN hold_expires_at INTEGER;

ALTER TABLE claims
  ADD COLUMN hold_exempt INTEGER NOT NULL DEFAULT 0 CHECK (hold_exempt IN (0, 1));

UPDATE claims
  SET hold_exempt = 1
  WHERE payout_status IS NOT NULL;

CREATE INDEX claims_hold_expires
  ON claims (hold_expires_at)
  WHERE payout_status = 'failed'
    AND payout_error_code = 'recipient_not_found'
    AND hold_exempt = 0
    AND hold_expires_at IS NOT NULL;

CREATE TABLE ldc_hold_releases (
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  user_id INTEGER NOT NULL REFERENCES users (id),
  release_count INTEGER NOT NULL DEFAULT 1 CHECK (release_count >= 1),
  last_released_at INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);

CREATE INDEX ldc_hold_releases_by_time
  ON ldc_hold_releases (last_released_at, campaign_id);

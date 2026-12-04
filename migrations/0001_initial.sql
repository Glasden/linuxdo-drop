CREATE TABLE users (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  username TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar_url TEXT,
  trust_level INTEGER NOT NULL CHECK (trust_level BETWEEN 0 AND 4),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  silenced INTEGER NOT NULL CHECK (silenced IN (0, 1))
);

CREATE TABLE campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('riddle', 'cdk')),
  question TEXT,
  answers TEXT NOT NULL DEFAULT '[]',
  min_trust_level INTEGER NOT NULL DEFAULT 0 CHECK (min_trust_level BETWEEN 0 AND 4),
  starts_at INTEGER,
  ends_at INTEGER,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
);

CREATE INDEX campaigns_public_order
  ON campaigns (created_at DESC, id DESC) WHERE published = 1 AND listed = 1;
CREATE INDEX campaigns_admin_order ON campaigns (created_at DESC, id DESC);

CREATE TABLE prizes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  content TEXT NOT NULL,
  UNIQUE (campaign_id, id)
);

CREATE TABLE cdks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  code TEXT NOT NULL UNIQUE,
  UNIQUE (campaign_id, id)
);

CREATE TABLE claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  user_id INTEGER NOT NULL REFERENCES users (id),
  prize_id INTEGER NOT NULL UNIQUE,
  cdk_id INTEGER UNIQUE,
  ip TEXT,
  claimed_at INTEGER NOT NULL,
  UNIQUE (campaign_id, user_id),
  FOREIGN KEY (campaign_id, prize_id) REFERENCES prizes (campaign_id, id),
  FOREIGN KEY (campaign_id, cdk_id) REFERENCES cdks (campaign_id, id)
);

CREATE INDEX claims_by_user ON claims (user_id, claimed_at DESC, id DESC);
CREATE INDEX claims_by_campaign ON claims (campaign_id, claimed_at DESC, id DESC);

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns (id),
  user_id INTEGER NOT NULL REFERENCES users (id),
  ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX attempts_by_user ON attempts (campaign_id, user_id, created_at DESC);
CREATE INDEX attempts_by_ip ON attempts (ip, created_at DESC) WHERE ip IS NOT NULL;
CREATE INDEX attempts_by_time ON attempts (created_at);

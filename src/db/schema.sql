-- Every address discovery has heard of, resolved or not. The frontier and the
-- alias map in one table: two addresses that resolve to the same community
-- (a name and its public key) share a public_key.
CREATE TABLE IF NOT EXISTS candidates (
  address          TEXT PRIMARY KEY,   -- as found: a domain or an IPNS key
  first_seen_at    INTEGER NOT NULL,   -- unix seconds
  next_check_at    INTEGER NOT NULL,
  last_checked_at  INTEGER,
  last_resolved_at INTEGER,
  failures         INTEGER NOT NULL DEFAULT 0, -- consecutive failed checks
  last_error       TEXT,
  public_key       TEXT                -- the community it resolved to, once it did
);
CREATE INDEX IF NOT EXISTS idx_candidates_due ON candidates(next_check_at);
CREATE INDEX IF NOT EXISTS idx_candidates_key ON candidates(public_key);

-- A legacy name may be the only candidate for a known community. Resume
-- checking it by key without resetting a key's existing retry schedule.
INSERT OR IGNORE INTO candidates (address, public_key, first_seen_at, next_check_at, last_resolved_at)
  SELECT public_key, public_key, MIN(first_seen_at), 0, MAX(last_resolved_at)
  FROM candidates WHERE address LIKE '%.eth' AND public_key IS NOT NULL
  GROUP BY public_key;

-- Retain legacy aliases for operator verdicts, but never queue or list them as candidates.
CREATE TEMP VIEW IF NOT EXISTS active_candidates AS
  SELECT * FROM candidates WHERE address NOT LIKE '%.eth';

-- Communities that resolved at least once, keyed by their IPNS public key.
-- Metadata only: discovery never stores posts.
CREATE TABLE IF NOT EXISTS communities (
  public_key        TEXT PRIMARY KEY,
  address           TEXT NOT NULL,     -- what the community calls itself: its name, else its key
  name              TEXT,
  title             TEXT,
  description       TEXT,
  created_at        INTEGER,           -- owner-claimed
  updated_at        INTEGER,           -- the record's own updatedAt: the owner's last publish
  pseudonymity_mode TEXT,              -- features.pseudonymityMode
  safe_for_work     INTEGER,           -- features.safeForWork: 1, 0, or NULL when unset
  ui_type           TEXT,              -- suggested.uiType ("author" = a profile)
  first_seen_at     INTEGER NOT NULL,  -- first successful check
  last_resolved_at  INTEGER NOT NULL,
  claimed_name      TEXT               -- a name the record claims that is not verified to resolve to it
);

-- The old scanner sometimes saved a name only on the community. Preserve its
-- verdict across metadata refreshes, even if the candidate for that name now
-- points to another key. These aliases are never queued or returned.
CREATE TABLE IF NOT EXISTS legacy_aliases (
  public_key TEXT NOT NULL,
  address TEXT NOT NULL,
  PRIMARY KEY (public_key, address)
);
INSERT OR IGNORE INTO legacy_aliases (public_key, address)
  SELECT public_key, name FROM communities WHERE name LIKE '%.eth'
  UNION SELECT public_key, address FROM communities WHERE address LIKE '%.eth';

-- Empty records may be inactive only until the parent name is renewed.
CREATE TABLE IF NOT EXISTS bso_retries (
  node TEXT PRIMARY KEY,
  next_check_at INTEGER NOT NULL,
  retry_until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bso_retries_due ON bso_retries(next_check_at);

-- How each address was found. `via` is the source URL, the .bso namehash, or the
-- community whose content pointed at it, so rows stay bounded by communities,
-- not comments.
CREATE TABLE IF NOT EXISTS sources (
  address       TEXT NOT NULL,
  type          TEXT NOT NULL,
  via           TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (address, type, via)
);
-- The hourly cap on POST /api/submissions counts recent rows by source.
CREATE INDEX IF NOT EXISTS idx_sources_type ON sources(type, via, first_seen_at);

-- `author.previousCommentCid` hops already fetched, so a chain is walked once.
CREATE TABLE IF NOT EXISTS followed_comments (
  cid               TEXT PRIMARY KEY,
  community_address TEXT,
  previous_cid      TEXT,
  fetched_at        INTEGER NOT NULL
);

-- Cursors: the .bso registry block reached, the newest comment read from each indexer.
-- Also the addresses the review file blocked when it was last applied.
CREATE TABLE IF NOT EXISTS state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

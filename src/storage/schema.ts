export const SCHEMA_VERSION = 8;

export const MIGRATION_V8_UP = `
ALTER TABLE stores ADD COLUMN tracking_mode TEXT NOT NULL DEFAULT 'tracked' CHECK (tracking_mode IN ('tracked', 'marketplace_discovered', 'archived'));
ALTER TABLE stores ADD COLUMN default_prompt_category TEXT;
ALTER TABLE stores ADD COLUMN baseline_pages INTEGER NOT NULL DEFAULT 2 CHECK (baseline_pages BETWEEN 1 AND 5);
ALTER TABLE stores ADD COLUMN daily_pages INTEGER NOT NULL DEFAULT 1 CHECK (daily_pages BETWEEN 1 AND 5);
ALTER TABLE stores ADD COLUMN baseline_completed_at TEXT;
ALTER TABLE stores ADD COLUMN watch_intraday INTEGER NOT NULL DEFAULT 0 CHECK (watch_intraday IN (0, 1));
ALTER TABLE observations ADD COLUMN discovery_source TEXT;
ALTER TABLE observations ADD COLUMN video_commission_rate_bps INTEGER;
ALTER TABLE observations ADD COLUMN seller_commission_rate_bps INTEGER;
ALTER TABLE observations ADD COLUMN default_commission_rate_bps INTEGER;
ALTER TABLE observations ADD COLUMN seller_commission_cap_thb REAL;
ALTER TABLE observations ADD COLUMN platform_commission_cap_thb REAL;
ALTER TABLE observations ADD COLUMN stock INTEGER;
ALTER TABLE observations ADD COLUMN rating_count INTEGER;
ALTER TABLE observations ADD COLUMN shopee_cat_id TEXT;
ALTER TABLE observations ADD COLUMN category_path_json TEXT;
ALTER TABLE observations ADD COLUMN shop_type TEXT;
ALTER TABLE observations ADD COLUMN offer_id TEXT;
ALTER TABLE observations ADD COLUMN scout_account_id TEXT;
CREATE TABLE product_catalog (
  shop_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  store_key TEXT NOT NULL REFERENCES stores(store_key) ON DELETE RESTRICT,
  discovery_source TEXT NOT NULL DEFAULT 'tracked_store' CHECK (discovery_source IN ('tracked_store', 'affiliate_marketplace', 'intraday_watch')),
  first_seen_at TEXT NOT NULL,
  first_seen_round_id TEXT NOT NULL,
  latest_observation_id TEXT NOT NULL REFERENCES observations(observation_id) ON DELETE RESTRICT,
  latest_round_id TEXT NOT NULL REFERENCES rounds(round_id) ON DELETE RESTRICT,
  title TEXT,
  image_url TEXT,
  product_url TEXT NOT NULL,
  price REAL,
  rating REAL,
  rating_count INTEGER,
  stock INTEGER,
  is_in_stock INTEGER CHECK (is_in_stock IS NULL OR is_in_stock IN (0, 1)),
  sales_value REAL,
  sales_precision TEXT NOT NULL CHECK (sales_precision IN ('exact', 'rounded', 'unknown')),
  sales_metric TEXT NOT NULL CHECK (sales_metric IN ('lifetime', 'period', 'displayed', 'unknown')),
  period_sold INTEGER,
  latest_posted_at TEXT,
  video_commission_rate_bps INTEGER,
  seller_commission_rate_bps INTEGER,
  default_commission_rate_bps INTEGER,
  seller_commission_cap_thb REAL,
  platform_commission_cap_thb REAL,
  shopee_cat_id TEXT,
  category_path_json TEXT,
  shop_type TEXT,
  offer_id TEXT,
  prompt_category TEXT,
  prompt_category_source TEXT,
  latest_v2_score REAL,
  latest_v2_tier TEXT,
  latest_est_comm_thb REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shop_id, item_id)
);
CREATE INDEX product_catalog_category_score_idx ON product_catalog(prompt_category, latest_v2_score DESC);
CREATE INDEX product_catalog_source_seen_idx ON product_catalog(discovery_source, first_seen_at DESC);
CREATE INDEX product_catalog_store_seen_idx ON product_catalog(store_key, first_seen_at DESC);
CREATE INDEX product_catalog_posted_idx ON product_catalog(latest_posted_at DESC);
CREATE TABLE scan_store_discoveries (
  round_id TEXT NOT NULL REFERENCES rounds(round_id) ON DELETE CASCADE,
  store_key TEXT NOT NULL REFERENCES stores(store_key) ON DELETE RESTRICT,
  is_baseline_scan INTEGER NOT NULL DEFAULT 0 CHECK (is_baseline_scan IN (0, 1)),
  total_scanned INTEGER NOT NULL DEFAULT 0 CHECK (total_scanned >= 0),
  new_first_seen_count INTEGER NOT NULL DEFAULT 0 CHECK (new_first_seen_count >= 0),
  newly_posted_24h_count INTEGER NOT NULL DEFAULT 0 CHECK (newly_posted_24h_count >= 0),
  new_extracomm_count INTEGER NOT NULL DEFAULT 0 CHECK (new_extracomm_count >= 0),
  new_item_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  PRIMARY KEY (round_id, store_key)
);
CREATE INDEX scan_store_discoveries_store_idx ON scan_store_discoveries(store_key, created_at DESC);
`;

export const MIGRATION_V8_DOWN = `
DROP TABLE IF EXISTS scan_store_discoveries;
DROP TABLE IF EXISTS product_catalog;
ALTER TABLE observations DROP COLUMN scout_account_id;
ALTER TABLE observations DROP COLUMN offer_id;
ALTER TABLE observations DROP COLUMN shop_type;
ALTER TABLE observations DROP COLUMN category_path_json;
ALTER TABLE observations DROP COLUMN shopee_cat_id;
ALTER TABLE observations DROP COLUMN rating_count;
ALTER TABLE observations DROP COLUMN stock;
ALTER TABLE observations DROP COLUMN platform_commission_cap_thb;
ALTER TABLE observations DROP COLUMN seller_commission_cap_thb;
ALTER TABLE observations DROP COLUMN default_commission_rate_bps;
ALTER TABLE observations DROP COLUMN seller_commission_rate_bps;
ALTER TABLE observations DROP COLUMN video_commission_rate_bps;
ALTER TABLE observations DROP COLUMN discovery_source;
ALTER TABLE stores DROP COLUMN watch_intraday;
ALTER TABLE stores DROP COLUMN baseline_completed_at;
ALTER TABLE stores DROP COLUMN daily_pages;
ALTER TABLE stores DROP COLUMN baseline_pages;
ALTER TABLE stores DROP COLUMN default_prompt_category;
ALTER TABLE stores DROP COLUMN tracking_mode;
`;

export const MIGRATION_V7_UP = `
CREATE TABLE scout_accounts (
  scout_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  priority_order INTEGER NOT NULL CHECK (priority_order >= 0),
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('browser_profile', 'dpapi_cookie')),
  profile_dir TEXT,
  cookie_configured INTEGER NOT NULL DEFAULT 0 CHECK (cookie_configured IN (0, 1)),
  cookie_sha256_prefix TEXT,
  cookie_updated_at TEXT,
  shopee_user_id TEXT,
  verified_username TEXT,
  shopee_affiliate_id TEXT,
  has_affiliate_access INTEGER NOT NULL DEFAULT 0 CHECK (has_affiliate_access IN (0, 1)),
  proxy_configured INTEGER NOT NULL DEFAULT 0 CHECK (proxy_configured IN (0, 1)),
  proxy_scheme TEXT,
  proxy_host_masked TEXT,
  status TEXT NOT NULL DEFAULT 'DISABLED' CHECK (status IN ('READY', 'ACTIVE', 'CAPTCHA_REQUIRED', 'EXPIRED', 'COOLDOWN', 'DISABLED')),
  captcha_at TEXT,
  captcha_store_key TEXT,
  captcha_reason TEXT,
  cooldown_until TEXT,
  last_used_at TEXT,
  last_verified_at TEXT,
  daily_requests INTEGER NOT NULL DEFAULT 0 CHECK (daily_requests >= 0),
  daily_requests_date TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX scout_accounts_priority_idx ON scout_accounts(priority_order, scout_id);
CREATE UNIQUE INDEX scout_accounts_affiliate_uq ON scout_accounts(shopee_affiliate_id) WHERE shopee_affiliate_id IS NOT NULL;
CREATE UNIQUE INDEX scout_accounts_user_uq ON scout_accounts(shopee_user_id) WHERE shopee_user_id IS NOT NULL;
CREATE TABLE scout_alerts (
  alert_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('scout_captcha', 'scout_expired', 'all_scouts_exhausted', 'scout_recovered', 'new_products', 'test')),
  severity TEXT NOT NULL CHECK (severity IN ('urgent', 'warning', 'info')),
  scout_id TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  windows_status TEXT CHECK (windows_status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
  telegram_status TEXT CHECK (telegram_status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
  created_at TEXT NOT NULL,
  acknowledged_at TEXT
);
CREATE INDEX scout_alerts_active_idx ON scout_alerts(acknowledged, created_at DESC);
ALTER TABLE attempts ADD COLUMN scout_account_id TEXT;
ALTER TABLE attempts ADD COLUMN account_ref TEXT;
ALTER TABLE attempts ADD COLUMN profile_ref TEXT;
ALTER TABLE attempts ADD COLUMN session_epoch TEXT;
`;

export const MIGRATION_V7_DOWN = `
DROP TABLE IF EXISTS scout_alerts;
DROP TABLE IF EXISTS scout_accounts;
ALTER TABLE attempts DROP COLUMN session_epoch;
ALTER TABLE attempts DROP COLUMN profile_ref;
ALTER TABLE attempts DROP COLUMN account_ref;
ALTER TABLE attempts DROP COLUMN scout_account_id;
`;

export const RUNTIME_PERF_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS observations_observed_at_idx ON observations(observed_at, round_id);
CREATE INDEX IF NOT EXISTS observations_product_desc_idx ON observations(shop_id, item_id, observed_at DESC, observation_id DESC);
`;

// Rebuild the dated parent with foreign keys disabled by the migration runner.
// IDs and every existing column remain unchanged; a reserve is a real source-day cohort.
export const MIGRATION_V6_UP = `
CREATE TABLE daily_sets_next (
 daily_set_id TEXT PRIMARY KEY,local_date TEXT NOT NULL,target_count INTEGER NOT NULL CHECK(target_count>=0),
 status TEXT NOT NULL CHECK(status IN ('draft','fixed','closed')),created_at TEXT NOT NULL,fixed_at TEXT,
 revision INTEGER NOT NULL DEFAULT 1,kind TEXT NOT NULL DEFAULT 'daily' CHECK(kind IN ('daily','reserve')),
 UNIQUE(local_date,kind));
INSERT INTO daily_sets_next(daily_set_id,local_date,target_count,status,created_at,fixed_at,revision)
 SELECT daily_set_id,local_date,target_count,status,created_at,fixed_at,revision FROM daily_sets;
DROP TABLE daily_sets;
ALTER TABLE daily_sets_next RENAME TO daily_sets;
`;
export const MIGRATION_V6_DOWN = `
CREATE TABLE daily_sets_previous AS SELECT daily_set_id,local_date,target_count,status,created_at,fixed_at,revision FROM daily_sets;
DROP TABLE daily_sets;
CREATE TABLE daily_sets (
  daily_set_id TEXT PRIMARY KEY,
  local_date TEXT NOT NULL UNIQUE,
  target_count INTEGER NOT NULL CHECK (target_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('draft', 'fixed', 'closed')),
  created_at TEXT NOT NULL,
  fixed_at TEXT
);
ALTER TABLE daily_sets ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
INSERT INTO daily_sets SELECT * FROM daily_sets_previous;
DROP TABLE daily_sets_previous;
`;

export const MIGRATION_V5_UP = `
CREATE TABLE score_policies(policy_id TEXT PRIMARY KEY,revision INTEGER NOT NULL UNIQUE,effective_date TEXT NOT NULL,cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),json TEXT NOT NULL);
CREATE TABLE use_event_cohorts(use_event_id TEXT PRIMARY KEY REFERENCES use_events(use_event_id),daily_set_id TEXT NOT NULL REFERENCES daily_sets(daily_set_id));
CREATE TABLE daily_score_snapshots(daily_item_id TEXT PRIMARY KEY REFERENCES daily_items(daily_item_id),json TEXT NOT NULL);
`;
export const MIGRATION_V5_DOWN = `DROP TABLE use_event_cohorts; DROP TABLE daily_score_snapshots; DROP TABLE score_policies;`;

export const MIGRATION_V4_UP = `
CREATE TABLE runtime_scan_events (
 event_id TEXT PRIMARY KEY,
 round_id TEXT NOT NULL REFERENCES rounds(round_id) ON DELETE RESTRICT,
 job_id TEXT REFERENCES jobs(job_id) ON DELETE RESTRICT,
 attempt_id TEXT REFERENCES attempts(attempt_id) ON DELETE RESTRICT,
 at TEXT NOT NULL,
 level TEXT NOT NULL CHECK (level IN ('info','warning','error')),
 code TEXT NOT NULL,
 phase TEXT NOT NULL,
 store_key TEXT,
 detail TEXT NOT NULL
);
CREATE INDEX runtime_scan_events_page_idx ON runtime_scan_events(round_id,at,event_id);
`;
export const MIGRATION_V4_DOWN = `DROP TABLE runtime_scan_events;`;

export const MIGRATION_V1_UP = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE stores (
  store_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  shop_id TEXT,
  limit_count INTEGER NOT NULL CHECK (limit_count BETWEEN 1 AND 500),
  traits_json TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE cohorts (
  cohort_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  source_hash TEXT,
  build_hash TEXT,
  config_hash TEXT,
  policy_hash TEXT,
  route TEXT,
  adapter_version TEXT,
  account_ref TEXT,
  profile_ref TEXT,
  session_epoch TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE TABLE rounds (
  round_id TEXT PRIMARY KEY,
  cohort_id TEXT REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
  slot TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('probe', 'normal', 'recovery')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'partial', 'paused', 'failed')),
  started_at TEXT,
  finished_at TEXT,
  config_hash TEXT,
  candidate_id TEXT,
  source_hash TEXT,
  build_hash TEXT,
  policy_hash TEXT,
  account_ref TEXT,
  profile_ref TEXT,
  session_epoch TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE jobs (
  job_id TEXT PRIMARY KEY,
  round_id TEXT NOT NULL REFERENCES rounds(round_id) ON DELETE CASCADE,
  store_key TEXT NOT NULL REFERENCES stores(store_key) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'partial', 'paused', 'failed')),
  scheduled_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (round_id, store_key)
);

CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'partial', 'paused', 'failed')),
  worker_epoch TEXT,
  started_at TEXT,
  finished_at TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (job_id, attempt_no)
);

CREATE TABLE observations (
  observation_id TEXT PRIMARY KEY,
  round_id TEXT NOT NULL REFERENCES rounds(round_id) ON DELETE RESTRICT,
  store_key TEXT NOT NULL REFERENCES stores(store_key) ON DELETE RESTRICT,
  shop_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT,
  image_url TEXT,
  product_url TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  posted_at TEXT,
  price REAL,
  rating REAL,
  sales_value REAL,
  sales_raw_json TEXT NOT NULL,
  sales_precision TEXT NOT NULL CHECK (sales_precision IN ('exact', 'rounded', 'unknown')),
  sales_metric TEXT NOT NULL CHECK (sales_metric IN ('lifetime', 'period', 'displayed', 'unknown')),
  sales_source TEXT NOT NULL CHECK (sales_source IN ('response', 'react', 'dom', 'none')),
  extra_comm INTEGER NOT NULL CHECK (extra_comm = 1),
  identity_evidence TEXT NOT NULL CHECK (identity_evidence IN ('configured-shop', 'shop-response', 'card-only')),
  adapter_version TEXT NOT NULL,
  page_index INTEGER NOT NULL CHECK (page_index >= 0),
  card_text TEXT NOT NULL,
  badge TEXT NOT NULL,
  evidence_source TEXT NOT NULL CHECK (evidence_source IN ('response', 'react', 'dom')),
  raw_ctime_json TEXT NOT NULL,
  historical_sold_json TEXT NOT NULL,
  period_sold_json TEXT NOT NULL,
  date_status TEXT NOT NULL CHECK (date_status IN ('valid', 'missing', 'invalid', 'conflict')),
  date_source TEXT NOT NULL CHECK (date_source IN ('response', 'react', 'none')),
  date_candidates_json TEXT NOT NULL,
  date_incomplete INTEGER NOT NULL CHECK (date_incomplete IN (0, 1)),
  UNIQUE (round_id, shop_id, item_id),
  CHECK ((sales_precision = 'unknown' AND sales_value IS NULL) OR (sales_precision <> 'unknown' AND sales_value IS NOT NULL)),
  CHECK ((date_status = 'valid' AND posted_at IS NOT NULL) OR (date_status <> 'valid' AND posted_at IS NULL))
);

CREATE TABLE score_versions (
  score_version_id TEXT PRIMARY KEY,
  version TEXT NOT NULL UNIQUE,
  rules_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE score_projections (
  projection_id TEXT PRIMARY KEY,
  observation_id TEXT NOT NULL REFERENCES observations(observation_id) ON DELETE RESTRICT,
  score_version_id TEXT NOT NULL REFERENCES score_versions(score_version_id) ON DELETE RESTRICT,
  score REAL,
  components_json TEXT NOT NULL,
  quality_json TEXT NOT NULL,
  scored_at TEXT NOT NULL,
  UNIQUE (observation_id, score_version_id)
);

CREATE TABLE daily_sets (
  daily_set_id TEXT PRIMARY KEY,
  local_date TEXT NOT NULL UNIQUE,
  target_count INTEGER NOT NULL CHECK (target_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('draft', 'fixed', 'closed')),
  created_at TEXT NOT NULL,
  fixed_at TEXT
);

CREATE TABLE daily_items (
  daily_item_id TEXT PRIMARY KEY,
  daily_set_id TEXT NOT NULL REFERENCES daily_sets(daily_set_id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES observations(observation_id) ON DELETE RESTRICT,
  shop_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank >= 1),
  selection_group TEXT NOT NULL CHECK (selection_group IN ('new', 'accelerating', 'used', 'all')),
  status TEXT NOT NULL CHECK (status IN ('selected', 'removed', 'used')),
  reason TEXT,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  UNIQUE (daily_set_id, shop_id, item_id),
  UNIQUE (daily_set_id, rank)
);

CREATE TABLE shortlists (
  shortlist_id TEXT PRIMARY KEY,
  observation_id TEXT NOT NULL REFERENCES observations(observation_id) ON DELETE RESTRICT,
  shop_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (shop_id, item_id)
);

CREATE TABLE use_events (
  use_event_id TEXT PRIMARY KEY,
  observation_id TEXT REFERENCES observations(observation_id) ON DELETE RESTRICT,
  shop_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('use', 'reversal')),
  idempotency_key TEXT NOT NULL UNIQUE,
  reverses_event_id TEXT REFERENCES use_events(use_event_id) ON DELETE RESTRICT,
  reason TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE settings (
  setting_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE backup_metadata (
  backup_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('migration-safety', 'manual', 'scheduled')),
  integrity_status TEXT NOT NULL CHECK (integrity_status IN ('pending', 'verified', 'failed')),
  created_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE INDEX jobs_round_status_idx ON jobs(round_id, status);
CREATE INDEX attempts_job_idx ON attempts(job_id, attempt_no);
CREATE INDEX observations_round_store_idx ON observations(round_id, store_key);
CREATE INDEX observations_product_idx ON observations(shop_id, item_id, observed_at);
CREATE INDEX score_projections_observation_idx ON score_projections(observation_id);
CREATE INDEX daily_items_set_status_idx ON daily_items(daily_set_id, status, rank);
CREATE INDEX shortlist_status_idx ON shortlists(status, updated_at);
CREATE INDEX use_events_product_idx ON use_events(shop_id, item_id, occurred_at);
`;

export const MIGRATION_V1_DOWN = `
DROP TABLE IF EXISTS backup_metadata;
DROP TABLE IF EXISTS settings;
DROP TABLE IF EXISTS use_events;
DROP TABLE IF EXISTS shortlists;
DROP TABLE IF EXISTS daily_items;
DROP TABLE IF EXISTS daily_sets;
DROP TABLE IF EXISTS score_projections;
DROP TABLE IF EXISTS score_versions;
DROP TABLE IF EXISTS observations;
DROP TABLE IF EXISTS attempts;
DROP TABLE IF EXISTS jobs;
DROP TABLE IF EXISTS rounds;
DROP TABLE IF EXISTS cohorts;
DROP TABLE IF EXISTS stores;
DROP TABLE IF EXISTS schema_migrations;
`;

export const MIGRATION_V2_UP = `
CREATE TABLE runtime_ingest_state (
  job_id TEXT PRIMARY KEY REFERENCES jobs(job_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL,
  last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
  handshake_accepted INTEGER NOT NULL DEFAULT 0 CHECK (handshake_accepted IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE runtime_ingest_receipts (
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  event_hash TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  PRIMARY KEY (job_id, generation, sequence)
);
CREATE INDEX runtime_receipts_job_idx ON runtime_ingest_receipts(job_id, generation);
CREATE TABLE runtime_store_ends (
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  status TEXT NOT NULL CHECK (status IN ('complete','partial','paused','failed')),
  reason TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  pages INTEGER NOT NULL CHECK (pages >= 0),
  target_met TEXT,
  catalog_exhausted TEXT,
  run_complete INTEGER,
  committed_at TEXT NOT NULL,
  PRIMARY KEY (job_id, generation)
);
CREATE TABLE runtime_observation_origin (
  observation_id TEXT PRIMARY KEY REFERENCES observations(observation_id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK (generation >= 1)
);
`;

export const MIGRATION_V2_DOWN = `
DROP TABLE IF EXISTS runtime_observation_origin;
DROP TABLE IF EXISTS runtime_store_ends;
DROP TABLE IF EXISTS runtime_ingest_receipts;
DROP TABLE IF EXISTS runtime_ingest_state;
`;

// Membership and snapshots are separate from product use/withdrawal status.
export const MIGRATION_V3_UP = `
ALTER TABLE daily_sets ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE daily_items ADD COLUMN included INTEGER NOT NULL DEFAULT 1 CHECK(included IN (0,1));
CREATE TABLE daily_selection_revisions (
  revision_id TEXT PRIMARY KEY,
  daily_set_id TEXT NOT NULL REFERENCES daily_sets(daily_set_id),
  revision INTEGER NOT NULL,
  target_count INTEGER NOT NULL,
  reason TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(daily_set_id, revision)
);
INSERT INTO daily_selection_revisions
SELECT daily_set_id || ':1', daily_set_id, 1, target_count, 'before-content-studio',
  COALESCE((SELECT json_group_array(json_object('dailyItemId',daily_item_id,'observationId',observation_id,
    'shopId',shop_id,'itemId',item_id,'rank',rank,'status',status,'selectionGroup',selection_group))
    FROM (SELECT * FROM daily_items i WHERE i.daily_set_id=s.daily_set_id ORDER BY rank)), '[]'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM daily_sets s;
UPDATE daily_items SET included=0 WHERE daily_set_id IN (SELECT daily_set_id FROM daily_sets WHERE target_count=70)
 AND daily_item_id NOT IN (SELECT daily_item_id FROM (
   SELECT daily_item_id,row_number() OVER(PARTITION BY daily_set_id ORDER BY rank) AS position
   FROM daily_items WHERE status <> 'removed') WHERE position<=20);
UPDATE daily_sets SET target_count=20,revision=2 WHERE target_count=70;
INSERT INTO daily_selection_revisions
SELECT daily_set_id || ':2', daily_set_id, 2, target_count, 'user-target-20',
  COALESCE((SELECT json_group_array(json_object('dailyItemId',daily_item_id,'observationId',observation_id,
    'shopId',shop_id,'itemId',item_id,'rank',rank,'status',status,'selectionGroup',selection_group))
    FROM (SELECT * FROM daily_items i WHERE i.daily_set_id=s.daily_set_id AND included=1 ORDER BY rank)), '[]'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM daily_sets s WHERE revision=2;
INSERT INTO settings(setting_key,value_json,updated_at) VALUES('api:daily-target','{"count":20}',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 ON CONFLICT(setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at;
`;
export const MIGRATION_V3_DOWN = `
UPDATE daily_sets SET target_count=COALESCE((SELECT target_count FROM daily_selection_revisions r
 WHERE r.daily_set_id=daily_sets.daily_set_id AND r.revision=1),target_count);
UPDATE daily_items SET included=1;
DROP TABLE daily_selection_revisions;
ALTER TABLE daily_items DROP COLUMN included;
ALTER TABLE daily_sets DROP COLUMN revision;
`;

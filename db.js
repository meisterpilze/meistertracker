'use strict';
const { DatabaseSync: Database } = require('node:sqlite');
const crypto = require('crypto');
const { tokenInfo } = require('./scripts/rfc3161.js');
const { tokenSignature } = require('./scripts/rfc3161-verify.js');
const fs = require('fs');
const path = require('path');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days — keep in sync with server.js cookie Max-Age
const MAX_SESSIONS_PER_USER = 10;

// ── Zone colours ─────────────────────────────────────────────
// The colour a zone gets when nobody has picked one. It is *data* — the seed
// writes it into the row, the operator may change it in Settings → Zones, and
// from then on the app shows theirs. So this constant is only ever the starting
// point, and changing it moves nothing on an installation that already exists.
// Migration 77 is what carries the change across, and only where the operator
// never expressed an opinion.
//
// The values are muted on purpose. The originals were the full-saturation
// Tailwind 500s, and two of the three could not be read: as the KPI strip's
// large bold number on white, #0ea5e9 measures 2.77:1 and #10b981 2.54:1,
// under the 3:1 that WCAG asks of large text. These keep the same three hues — a zone stays
// recognisably violet, blue, green — at a third of the saturation, and land on
// 4.20 / 4.22 / 4.20:1. Matched deliberately: a set where one member measures
// twice its neighbours reads as one zone shouting.
const ZONE_SEED_COLOR = {
  spawn: '#926bb6',
  incubation: '#4d829b',
  fruiting: '#438871',
  contaminated: '#ef4444'
};
// What the seed used to write. Migration 77 treats a row still carrying one of
// these as "never touched" and upgrades it; anything else is a choice and is
// left alone.
const ZONE_LEGACY_COLOR = {
  spawn: '#a855f7',
  incubation: '#0ea5e9',
  fruiting: '#10b981',
  contaminated: '#ef4444'
};

// ── Date helpers ─────────────────────────────────────────────
// Lab day boundary = the server's local timezone midnight (a single physical lab,
// one timezone). KPI snapshots and "due today" comparisons should bucket events
// against this local day, not against UTC — otherwise a 23:00 Berlin event lands
// in the next UTC day and disappears from the wrong KPI bucket.
function localDayString(d = new Date()) {
  const offsetMs = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - offsetMs).toISOString().slice(0, 10);
}

// ── Schema ───────────────────────────────────────────────────
const SCHEMA = `
CREATE TABLE IF NOT EXISTS batches (
  batch_id      TEXT PRIMARY KEY,
  species       TEXT NOT NULL,
  strain        TEXT,
  qty           INTEGER NOT NULL,
  days          INTEGER NOT NULL,
  sub_hardwood  REAL DEFAULT 0,
  sub_wheatbran REAL DEFAULT 0,
  sub_rh        REAL DEFAULT 0,
  sub_gypsum    INTEGER DEFAULT 0,
  bag_kg        REAL DEFAULT 3,
  batch_type    TEXT DEFAULT 'block',
  source_id     TEXT,
  notes         TEXT DEFAULT '',
  created       TEXT NOT NULL,
  due           TEXT NOT NULL,
  grain_rh      REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bags (
  bag_id   TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batches(batch_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bags_batch ON bags(batch_id);

CREATE TABLE IF NOT EXISTS scan_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  time        TEXT NOT NULL,
  action      TEXT NOT NULL,
  batch       TEXT,
  bag         TEXT,
  "from"      TEXT,
  "to"        TEXT,
  species     TEXT,
  strain      TEXT,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_uuid TEXT
);
CREATE INDEX IF NOT EXISTS idx_scanlog_time ON scan_log(time);
-- I-11 idempotency index is created by migration v39, not here: pre-v39
-- databases reach this SCHEMA block before migrations run, and CREATE TABLE
-- IF NOT EXISTS is a no-op for them (so client_uuid wouldn't exist yet).
-- See PR #382.

CREATE TABLE IF NOT EXISTS harvests (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  time    TEXT NOT NULL,
  batch   TEXT,
  bag     TEXT,
  species TEXT,
  strain  TEXT,
  grams   REAL NOT NULL,
  flush   INTEGER DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_harvests_batch ON harvests(batch);

CREATE TABLE IF NOT EXISTS cultures (
  id        TEXT PRIMARY KEY,
  type      TEXT NOT NULL,
  species   TEXT,
  strain    TEXT,
  parent_id TEXT,
  source    TEXT,
  status    TEXT DEFAULT 'active',
  notes     TEXT DEFAULT '',
  created   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS manual_tasks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  text             TEXT NOT NULL,
  priority         TEXT DEFAULT 'med',
  done             INTEGER DEFAULT 0,
  created          TEXT NOT NULL,
  assignee         TEXT,
  due_date         TEXT,
  due_time         TEXT,
  due_end_time     TEXT,
  description      TEXT,
  caldav_uid       TEXT,
  caldav_synced    TEXT,
  private          INTEGER DEFAULT 0,
  recurrence       TEXT,
  recurrence_until TEXT,
  -- I-15: SEQUENCE counter for VTODO output (RFC 5545 §3.8.7.4). Bumped on
  -- every update so external CalDAV clients can detect changes.
  sequence         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS team_members (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  name  TEXT NOT NULL UNIQUE,
  role  TEXT,
  added TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  stock_hardwood   REAL DEFAULT 0,
  stock_wheatbran  REAL DEFAULT 0,
  stock_gypsum     REAL DEFAULT 0,
  stock_grain      REAL DEFAULT 0,
  thresh_hardwood  REAL DEFAULT 50,
  thresh_wheatbran REAL DEFAULT 20,
  thresh_gypsum    REAL DEFAULT 5,
  thresh_grain     REAL DEFAULT 10,
  avg_hw_pct       REAL DEFAULT 75,
  avg_wb_pct       REAL DEFAULT 25,
  avg_rh_pct       REAL DEFAULT 63,
  avg_bag_kg       REAL DEFAULT 3,
  avg_grain_bag_kg REAL DEFAULT 1,
  avg_grain_rh_pct REAL DEFAULT 52
);

CREATE TABLE IF NOT EXISTS inventory_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  time     TEXT NOT NULL,
  mat      TEXT NOT NULL,
  delta_kg REAL NOT NULL,
  running  REAL DEFAULT 0,
  type     TEXT,
  ref      TEXT,
  user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_invlog_time ON inventory_log(time);

CREATE TABLE IF NOT EXISTS suppliers (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  mat   TEXT NOT NULL,
  name  TEXT NOT NULL,
  url   TEXT,
  phone TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS caldav_config (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  enabled              INTEGER DEFAULT 0,
  per_person_calendars INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS duckdns_config (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  enabled         INTEGER DEFAULT 0,
  domain          TEXT DEFAULT '',
  token           TEXT DEFAULT '',
  last_ip_update  TEXT,
  last_ip         TEXT,
  fallback_last   TEXT,
  le_enabled      INTEGER DEFAULT 0,
  le_last_renewal TEXT,
  le_expiry       TEXT
);

CREATE TABLE IF NOT EXISTS print_bridge_config (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER DEFAULT 0,
  url     TEXT DEFAULT '',
  token   TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS harvest_feed_config (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  enabled      INTEGER DEFAULT 0,
  url          TEXT DEFAULT '',
  secret       TEXT DEFAULT '',
  interval_min INTEGER DEFAULT 15,
  fresh_days   INTEGER DEFAULT 3,
  planned_days INTEGER DEFAULT 28,
  lead_days    INTEGER DEFAULT 0,
  strain       INTEGER DEFAULT 1,
  site         TEXT DEFAULT '',
  last_at      TEXT,
  last_ok      INTEGER,
  last_error   TEXT,
  release_mode INTEGER DEFAULT 0,
  -- The portions a release is handed out in, in grams: "250,500,1000". One
  -- ladder for the whole farm, not one per species — see migration v62.
  pack_sizes   TEXT DEFAULT ''
);

-- How much of a harvest the shop may sell, per species. See migration v55: the
-- feed otherwise reports what was harvested, which stops being the truth the
-- moment anything is sold anywhere else.
CREATE TABLE IF NOT EXISTS harvest_release (
  species     TEXT PRIMARY KEY,
  grams       REAL NOT NULL DEFAULT 0,
  valid_until TEXT,
  note        TEXT DEFAULT '',
  updated     TEXT NOT NULL
);

-- Pickups the receiver of the harvest feed reported back. See migration v60.
-- The id is the receiver's own key, and the whole reason this is an upsert: the
-- same pickup arrives in every reply until we confirm it.
CREATE TABLE IF NOT EXISTS pickups (
  id         TEXT PRIMARY KEY,
  order_ref  TEXT,
  slot       TEXT,
  slot_text  TEXT,
  place      TEXT,
  from_time  TEXT,
  to_time    TEXT,
  tz         TEXT,
  items      TEXT,
  overbooked INTEGER NOT NULL DEFAULT 0,
  received   TEXT NOT NULL,
  updated    TEXT NOT NULL,
  acked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_pickups_open ON pickups(acked_at);
CREATE INDEX IF NOT EXISTS idx_pickups_from ON pickups(from_time);

-- Pickups the receiver has withdrawn. See migration v61: the pickup row is
-- deleted, and this is the receipt that keeps the withdrawal confirmable.
CREATE TABLE IF NOT EXISTS pickup_cancellations (
  id       TEXT PRIMARY KEY,
  at       TEXT NOT NULL,
  acked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pickup_cancel_open ON pickup_cancellations(acked_at);

-- Places goods are handed over: the hall, a market stall, a second site. See
-- migration v63. Typing the place into an event title works until the second
-- spelling shows up, and from then on the same market exists twice with nothing
-- to correct centrally — which matters more than usual here, because the name
-- leaves the building on the harvest feed and a receiver matches it literally.
-- Retired via the active flag, never DELETEd: an old location is still named by
-- past pickups, and removing the row would blank the place on events that
-- already happened there.
CREATE TABLE IF NOT EXISTS pickup_locations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  address    TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active     INTEGER NOT NULL DEFAULT 1
);

-- Camera dashboard (admin-only WIP). The Python mushroom_camera module
-- owns the camera_measurements / snapshots / flags / labels tables and
-- creates them in its own ensure_schema(); the two below are also created
-- here because the Node-side dashboard reads them before the Python module
-- has run for the first time on a fresh install.
CREATE TABLE IF NOT EXISTS camera_cameras (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  rtsp_url  TEXT NOT NULL,
  zone_id   TEXT REFERENCES zones(id) ON DELETE SET NULL,
  enabled   INTEGER DEFAULT 1,
  created   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS camera_calibration (
  id                            INTEGER PRIMARY KEY CHECK (id = 1),
  px_per_mm                     REAL    DEFAULT 2.0,
  incubation_bag_radius_px      INTEGER DEFAULT 150,
  qr_assign_radius_px           INTEGER DEFAULT 400,
  yolo_conf_threshold           REAL    DEFAULT 0.4,
  pin_max_area_ratio            REAL    DEFAULT 0.04,
  harvest_growth_threshold_pct  REAL    DEFAULT 2.0,
  harvest_stall_readings        INTEGER DEFAULT 3,
  colonisation_score_threshold  REAL    DEFAULT 0.85,
  colonisation_min_fraction     REAL    DEFAULT 0.70,
  unseen_bag_alert_hours        INTEGER DEFAULT 24,
  contam_conf_threshold         REAL    DEFAULT 0.75,
  updated_at                    TEXT
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT,
  start_date  TEXT NOT NULL,
  end_date    TEXT,
  all_day     INTEGER DEFAULT 1,
  start_time  TEXT,
  end_time    TEXT,
  category    TEXT DEFAULT 'custom',
  color       TEXT,
  caldav_uid  TEXT,
  caldav_synced TEXT,
  created     TEXT NOT NULL,
  recurrence       TEXT,
  recurrence_until TEXT,
  team_assignees   TEXT,
  exception_dates  TEXT,
  -- I-15: SEQUENCE counter for VEVENT output (RFC 5545 §3.8.7.4). Bumped on
  -- every update so external CalDAV clients can detect changes.
  sequence         INTEGER NOT NULL DEFAULT 0,
  -- Where the appointment happens, when that is a place people come to. See
  -- migration v63. Nullable and normally null: most appointments are in the lab
  -- and the field stays out of the way.
  location_id      INTEGER REFERENCES pickup_locations(id) ON DELETE SET NULL,
  -- How many collection slots this window offers, null = uncapped. See
  -- migration v64. A stall with a queue wants a number; a hall that is open all
  -- afternoon does not.
  pickup_capacity  INTEGER
);

CREATE TABLE IF NOT EXISTS calendar_event_assignees (
  event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (event_id, user_id)
);

CREATE TABLE IF NOT EXISTS users (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  hash     TEXT NOT NULL,
  salt     TEXT NOT NULL,
  role     TEXT DEFAULT 'user',
  created  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token   TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  link_type  TEXT,
  link_id    TEXT,
  created    TEXT NOT NULL,
  read       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, created DESC);

CREATE TABLE IF NOT EXISTS experiments (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  code     TEXT NOT NULL UNIQUE,
  title    TEXT NOT NULL,
  started  TEXT NOT NULL,
  ended    TEXT,
  status   TEXT NOT NULL DEFAULT 'running',
  archived INTEGER NOT NULL DEFAULT 0,
  recipe   TEXT DEFAULT '',
  outcome  TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS experiment_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  code          TEXT NOT NULL,
  what          TEXT DEFAULT '',
  result        TEXT DEFAULT '',
  outcome       TEXT NOT NULL DEFAULT 'open',
  culture_id    TEXT REFERENCES cultures(id) ON DELETE SET NULL,
  batch_id      TEXT REFERENCES batches(batch_id) ON DELETE SET NULL,
  sort          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_exp_runs ON experiment_runs(experiment_id, sort);

CREATE TABLE IF NOT EXISTS experiment_photos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  run_id        INTEGER REFERENCES experiment_runs(id) ON DELETE SET NULL,
  uuid          TEXT NOT NULL UNIQUE,
  rel_path      TEXT NOT NULL,
  thumb_path    TEXT NOT NULL,
  width         INTEGER,
  height        INTEGER,
  bytes         INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  uploaded_at   TEXT NOT NULL,
  uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_exp_photos ON experiment_photos(experiment_id, uploaded_at);

CREATE TABLE IF NOT EXISTS project_notes (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  tab     TEXT NOT NULL,
  body    TEXT NOT NULL,
  created TEXT NOT NULL,
  updated TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_notes ON project_notes(tab, id DESC);

CREATE TABLE IF NOT EXISTS project_docs (
  tab        TEXT PRIMARY KEY,
  doc        TEXT NOT NULL,
  updated    TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Who changed what in experiments, runs and photos. See migration v89:
-- append-only, and without foreign keys on purpose.
CREATE TABLE IF NOT EXISTS lab_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  user_id       INTEGER,
  username      TEXT NOT NULL DEFAULT '',
  entity        TEXT NOT NULL,
  entity_id     INTEGER NOT NULL,
  experiment_id INTEGER,
  action        TEXT NOT NULL,
  field         TEXT,
  old_value     TEXT,
  new_value     TEXT
);
CREATE INDEX IF NOT EXISTS idx_lab_history_exp ON lab_history(experiment_id, id);
CREATE TRIGGER IF NOT EXISTS lab_history_no_update BEFORE UPDATE ON lab_history
BEGIN
  SELECT RAISE(ABORT, 'lab_history is append-only');
END;
CREATE TRIGGER IF NOT EXISTS lab_history_no_delete BEFORE DELETE ON lab_history
BEGIN
  SELECT RAISE(ABORT, 'lab_history is append-only');
END;

-- Die Pruefkette ueber den Verlauf und die Zeitstempel auf ihr (v97). Beide
-- nur anhaengen, wie lab_history; die Trigger setzt openDb jedes Mal neu.
CREATE TABLE IF NOT EXISTS lab_history_chain (
  history_id INTEGER PRIMARY KEY,
  hash       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lab_timestamps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  history_id INTEGER NOT NULL,
  hash       TEXT NOT NULL,
  tsa        TEXT NOT NULL,
  requested  TEXT NOT NULL,
  gen_time   TEXT NOT NULL,
  serial     TEXT NOT NULL,
  token      BLOB NOT NULL
);

-- The work packages of a project; an experiment can belong to one
-- (experiments.work_package_id, migration v93). Hidden, never deleted.
CREATE TABLE IF NOT EXISTS work_packages (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  code     TEXT NOT NULL,
  title    TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  sort     INTEGER NOT NULL DEFAULT 0,
  created  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_packages_code ON work_packages(code COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

// ── Schema Migrations ───────────────────────────────────────
// Each migration runs exactly once, tracked by schema_version.
// To add a new migration: append an entry to MIGRATIONS array.
//
// A migration that deletes rows on purpose names the tables in `loescht`.
// scripts/preflight.js refuses a deploy whose migrations shrink any table, and
// lets a shrink through only in a table a migration it just ran named there.
const MIGRATIONS = [
  // v1: baseline — all tables already created via SCHEMA DDL
  {
    version: 2,
    description: 'Add private flag to manual_tasks for CalDAV visibility',
    fn(db) {
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('manual_tasks') WHERE name='private'").get();
      if (!has.c) db.exec('ALTER TABLE manual_tasks ADD COLUMN private INTEGER DEFAULT 0');
    }
  },
  {
    version: 3,
    description: 'Add user_id to scan_log for user tracking',
    fn(db) {
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('scan_log') WHERE name='user_id'").get();
      if (!has.c) db.exec('ALTER TABLE scan_log ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    }
  },
  {
    version: 4,
    description: 'Add calendar_event_assignees junction table',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS calendar_event_assignees (
      event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (event_id, user_id)
    )`);
    }
  },
  {
    version: 5,
    description: 'Add performance indexes for multi-user workloads',
    fn(db) {
      db.exec(`
      CREATE INDEX IF NOT EXISTS idx_scanlog_batch  ON scan_log(batch);
      CREATE INDEX IF NOT EXISTS idx_scanlog_bag    ON scan_log(bag);
      CREATE INDEX IF NOT EXISTS idx_scanlog_user   ON scan_log(user_id);
      CREATE INDEX IF NOT EXISTS idx_harvests_bag   ON harvests(bag);
      CREATE INDEX IF NOT EXISTS idx_cultures_parent ON cultures(parent_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON manual_tasks(assignee);
      CREATE INDEX IF NOT EXISTS idx_tasks_due      ON manual_tasks(due_date);
      CREATE INDEX IF NOT EXISTS idx_calevents_start ON calendar_events(start_date);
      CREATE INDEX IF NOT EXISTS idx_calassign_user ON calendar_event_assignees(user_id);
    `);
    }
  },
  {
    version: 6,
    description: 'Add unique constraints on caldav_uid columns',
    fn(db) {
      db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_caldav_uid ON manual_tasks(caldav_uid) WHERE caldav_uid IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_calevents_caldav_uid ON calendar_events(caldav_uid) WHERE caldav_uid IS NOT NULL;
    `);
    }
  },
  {
    version: 7,
    description: 'Add zones and racks tables for dynamic location management',
    fn(db) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS zones (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        role       TEXT NOT NULL,
        color      TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0,
        created    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS racks (
        id         TEXT PRIMARY KEY,
        zone_id    TEXT NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
        sort_order INTEGER DEFAULT 0,
        created    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_racks_zone ON racks(zone_id);
    `);
      // Seed default zones. Names are stored in English; the UI maps the
      // canonical IDs (SPAWN/INC/TENT1-3/CONTAM) to localised display
      // names via KNOWN_ZONE_I18N in app.js. Operators who prefer custom
      // names can rename them in Settings → Zones (the rename writes the
      // chosen name to the row and the i18n shadowing falls away once
      // the localised key no longer matches).
      const now = new Date().toISOString();
      const insZ = db.prepare('INSERT OR IGNORE INTO zones(id,name,role,color,sort_order,created) VALUES(?,?,?,?,?,?)');
      insZ.run('SPAWN', 'Spawn Run', 'spawn', ZONE_SEED_COLOR.spawn, 1, now);
      insZ.run('INC', 'Incubation', 'incubation', ZONE_SEED_COLOR.incubation, 2, now);
      insZ.run('TENT1', 'Tent 1', 'fruiting', ZONE_SEED_COLOR.fruiting, 3, now);
      insZ.run('TENT2', 'Tent 2', 'fruiting', ZONE_SEED_COLOR.fruiting, 4, now);
      insZ.run('TENT3', 'Tent 3', 'fruiting', ZONE_SEED_COLOR.fruiting, 5, now);
      insZ.run('CONTAM', 'Contamination', 'contaminated', '#ef4444', 99, now);
      // Seed default racks
      const insR = db.prepare('INSERT OR IGNORE INTO racks(id,zone_id,sort_order,created) VALUES(?,?,?,?)');
      insR.run('SPAWN_R1', 'SPAWN', 1, now);
      insR.run('SPAWN_R2', 'SPAWN', 2, now);
      for (let i = 1; i <= 10; i++) insR.run('INC_R' + i, 'INC', i, now);
    }
  },
  {
    version: 8,
    description: 'Add optional max_capacity to zones',
    fn(db) {
      db.exec('ALTER TABLE zones ADD COLUMN max_capacity INTEGER DEFAULT NULL');
    }
  },
  {
    version: 9,
    description: "Add duckdns_config table for DuckDNS and Let's Encrypt",
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS duckdns_config (
      id              INTEGER PRIMARY KEY CHECK (id = 1),
      enabled         INTEGER DEFAULT 0,
      domain          TEXT DEFAULT '',
      token           TEXT DEFAULT '',
      last_ip_update  TEXT,
      last_ip         TEXT,
      le_enabled      INTEGER DEFAULT 0,
      le_last_renewal TEXT,
      le_expiry       TEXT
    )`);
    }
  },
  {
    version: 10,
    description: 'Enable CalDAV sync by default',
    fn(db) {
      db.prepare('UPDATE caldav_config SET enabled = 1 WHERE id = 1').run();
    }
  },
  {
    version: 11,
    description: 'Add mcp_config table for MCP server settings',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS mcp_config (
      id        INTEGER PRIMARY KEY CHECK (id = 1),
      enabled   INTEGER DEFAULT 0,
      api_token TEXT DEFAULT ''
    )`);
    }
  },
  {
    version: 12,
    description: 'Drop unused caldav_username/caldav_password columns (rebuild caldav_config)',
    fn(db) {
      const row = db.prepare('SELECT enabled, per_person_calendars FROM caldav_config WHERE id = 1').get();
      db.exec('DROP TABLE IF EXISTS caldav_config');
      db.exec(`CREATE TABLE caldav_config (
        id                   INTEGER PRIMARY KEY CHECK (id = 1),
        enabled              INTEGER DEFAULT 0,
        per_person_calendars INTEGER DEFAULT 0
      )`);
      if (row) {
        db.prepare('INSERT INTO caldav_config (id, enabled, per_person_calendars) VALUES (1, ?, ?)').run(
          row.enabled || 0,
          row.per_person_calendars || 0
        );
      }
    }
  },
  {
    version: 13,
    description: 'Add OAuth 2.0 tables for MCP authentication',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id     TEXT PRIMARY KEY,
        client_name   TEXT DEFAULT '',
        redirect_uris TEXT NOT NULL DEFAULT '[]',
        created       TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS oauth_codes (
        code                  TEXT PRIMARY KEY,
        client_id             TEXT NOT NULL,
        user_id               INTEGER NOT NULL,
        redirect_uri          TEXT NOT NULL,
        code_challenge        TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL DEFAULT 'S256',
        expires               TEXT NOT NULL,
        used                  INTEGER DEFAULT 0
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS oauth_tokens (
        token             TEXT PRIMARY KEY,
        token_type        TEXT NOT NULL,
        client_id         TEXT NOT NULL,
        user_id           INTEGER NOT NULL,
        expires           TEXT NOT NULL,
        revoked           INTEGER DEFAULT 0,
        created           TEXT NOT NULL DEFAULT (datetime('now')),
        refresh_token_ref TEXT
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires)`);
    }
  },
  {
    version: 14,
    description: 'Add client_secret_hash and revoked to oauth_clients for admin-managed OAuth',
    fn(db) {
      db.exec(`ALTER TABLE oauth_clients ADD COLUMN client_secret_hash TEXT DEFAULT NULL`);
      db.exec(`ALTER TABLE oauth_clients ADD COLUMN revoked INTEGER DEFAULT 0`);
    }
  },
  {
    version: 15,
    description: 'Add resource column to oauth_codes for RFC 8707 resource indicator support',
    fn(db) {
      db.exec(`ALTER TABLE oauth_codes ADD COLUMN resource TEXT DEFAULT ''`);
    }
  },
  {
    version: 16,
    description: 'Add recurrence + team_assignees to calendar_events',
    fn(db) {
      const addCol = (col, def) => {
        if (!/^[a-z_][a-z0-9_]*$/i.test(col)) throw new Error('invalid column name: ' + col);
        const has = db
          .prepare("SELECT COUNT(*) as c FROM pragma_table_info('calendar_events') WHERE name = ?")
          .get(col);
        if (!has.c) db.exec(`ALTER TABLE calendar_events ADD COLUMN ${col} ${def}`);
      };
      addCol('recurrence', 'TEXT');
      addCol('recurrence_until', 'TEXT');
      addCol('team_assignees', 'TEXT');
    }
  },
  {
    version: 17,
    description: 'Add recurrence columns to manual_tasks',
    fn(db) {
      const addCol = (col, def) => {
        if (!/^[a-z_][a-z0-9_]*$/i.test(col)) throw new Error('invalid column name: ' + col);
        const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('manual_tasks') WHERE name = ?").get(col);
        if (!has.c) db.exec(`ALTER TABLE manual_tasks ADD COLUMN ${col} ${def}`);
      };
      addCol('recurrence', 'TEXT');
      addCol('recurrence_until', 'TEXT');
    }
  },
  {
    version: 18,
    description: 'Add due_time/due_end_time to manual_tasks for time-slot scheduling',
    fn(db) {
      const addCol = (col, def) => {
        if (!/^[a-z_][a-z0-9_]*$/i.test(col)) throw new Error('invalid column name: ' + col);
        const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('manual_tasks') WHERE name = ?").get(col);
        if (!has.c) db.exec(`ALTER TABLE manual_tasks ADD COLUMN ${col} ${def}`);
      };
      addCol('due_time', 'TEXT');
      addCol('due_end_time', 'TEXT');
    }
  },
  {
    version: 19,
    description: 'Add mushroom_strains table and migrate existing strain data',
    fn(db) {
      const now = new Date().toISOString();

      db.exec(`CREATE TABLE IF NOT EXISTS mushroom_strains (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL UNIQUE,
        kuerzel     TEXT NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        created     TEXT NOT NULL,
        updated     TEXT
      )`);

      const hasBatch = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('batches') WHERE name='strain_id'")
        .get();
      if (!hasBatch.c) db.exec('ALTER TABLE batches ADD COLUMN strain_id INTEGER REFERENCES mushroom_strains(id)');

      const hasCulture = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('cultures') WHERE name='strain_id'")
        .get();
      if (!hasCulture.c) db.exec('ALTER TABLE cultures ADD COLUMN strain_id INTEGER REFERENCES mushroom_strains(id)');

      // Collect unique (species, strain) pairs from existing batches + cultures
      const pairs = new Map();
      const batchRows = db
        .prepare("SELECT DISTINCT species, strain FROM batches WHERE strain IS NOT NULL AND TRIM(strain) != ''")
        .all();
      const cultureRows = db
        .prepare("SELECT DISTINCT species, strain FROM cultures WHERE strain IS NOT NULL AND TRIM(strain) != ''")
        .all();
      for (const row of [...batchRows, ...cultureRows]) {
        const key = (row.species || '').toLowerCase() + '|' + row.strain.toLowerCase();
        if (!pairs.has(key)) pairs.set(key, { species: (row.species || '').trim(), strain: row.strain.trim() });
      }

      // Generate unique name + kuerzel for each pair
      const kuerzelUsed = new Set();
      const nameUsed = new Set();
      const pairToId = new Map();
      const insMS = db.prepare('INSERT INTO mushroom_strains(name,kuerzel,description,created) VALUES(?,?,?,?)');

      for (const [key, { species, strain }] of pairs) {
        // Name: use species if unique, else append strain to distinguish
        let name = species || strain;
        if (nameUsed.has(name.toLowerCase())) name = (species ? species + ' ' : '') + strain;
        let nameSuffix = 2;
        let finalName = name;
        while (nameUsed.has(finalName.toLowerCase())) {
          finalName = name + ' ' + nameSuffix;
          nameSuffix++;
        }
        nameUsed.add(finalName.toLowerCase());

        // Kuerzel: up to 6 chars from strain, alphanumeric+hyphen, deduplicated
        let kuerzel =
          strain
            .slice(0, 6)
            .toUpperCase()
            .replace(/[^A-Z0-9\-]/g, '') || 'UNK';
        const kuerzelBase = kuerzel.slice(0, 5);
        let kuerzelSuffix = 1;
        while (kuerzelUsed.has(kuerzel)) {
          kuerzel = kuerzelBase + kuerzelSuffix;
          kuerzelSuffix++;
        }
        kuerzelUsed.add(kuerzel);

        const result = insMS.run(finalName, kuerzel, '', now);
        pairToId.set(key, result.lastInsertRowid);
      }

      // Link existing batches to their mushroom_strain
      const updateBatch = db.prepare('UPDATE batches SET strain_id=? WHERE batch_id=?');
      for (const b of db
        .prepare("SELECT batch_id, species, strain FROM batches WHERE strain IS NOT NULL AND TRIM(strain) != ''")
        .all()) {
        const key = (b.species || '').toLowerCase() + '|' + b.strain.toLowerCase();
        const id = pairToId.get(key);
        if (id) updateBatch.run(id, b.batch_id);
      }

      // Link existing cultures to their mushroom_strain
      const updateCulture = db.prepare('UPDATE cultures SET strain_id=? WHERE id=?');
      for (const c of db
        .prepare("SELECT id, species, strain FROM cultures WHERE strain IS NOT NULL AND TRIM(strain) != ''")
        .all()) {
        const key = (c.species || '').toLowerCase() + '|' + c.strain.toLowerCase();
        const id = pairToId.get(key);
        if (id) updateCulture.run(id, c.id);
      }
    }
  },
  {
    version: 20,
    description: 'Add barcodes table — numeric barcode registry for all entities',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS barcodes (
        barcode     INTEGER PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id   TEXT NOT NULL,
        created     TEXT NOT NULL
      )`);
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_barcodes_entity ON barcodes(entity_type, entity_id)');

      const now = new Date().toISOString();
      let nextBarcode = 1000000;
      const ins = db.prepare('INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?,?,?,?)');

      // Assign barcodes to all existing bags
      for (const r of db.prepare('SELECT bag_id FROM bags ORDER BY bag_id').all()) {
        ins.run(nextBarcode++, 'bag', r.bag_id, now);
      }
      // Assign barcodes to all existing cultures
      for (const r of db.prepare('SELECT id FROM cultures ORDER BY created, id').all()) {
        ins.run(nextBarcode++, 'culture', r.id, now);
      }
      // Assign barcodes to all existing assets. The asset register was removed
      // in v52, so on a fresh database `assets` never exists — only pre-v52
      // databases replaying this migration still have rows to backfill.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assets'").get()) {
        for (const r of db.prepare('SELECT asset_id FROM assets ORDER BY asset_id').all()) {
          ins.run(nextBarcode++, 'asset', r.asset_id, now);
        }
      }
      // Assign barcodes to all existing zones
      for (const r of db.prepare('SELECT id FROM zones ORDER BY sort_order, id').all()) {
        ins.run(nextBarcode++, 'zone', r.id, now);
      }
      // Assign barcodes to all existing racks
      for (const r of db.prepare('SELECT id FROM racks ORDER BY zone_id, sort_order, id').all()) {
        ins.run(nextBarcode++, 'rack', r.id, now);
      }
    }
  },
  {
    version: 21,
    description: 'Add strain_text column to batches for free-text strain annotation',
    fn(db) {
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('batches') WHERE name='strain_text'").get();
      if (!has.c) db.exec("ALTER TABLE batches ADD COLUMN strain_text TEXT DEFAULT ''");
    }
  },
  {
    version: 22,
    description: 'Add kpi_snapshots table for daily KPI history',
    fn(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS kpi_snapshots (
          date           TEXT PRIMARY KEY,
          bags_created   INTEGER DEFAULT 0,
          grain_used_kg  REAL DEFAULT 0,
          harvest_kg     REAL DEFAULT 0,
          hardwood_used_kg REAL DEFAULT 0,
          wheatbran_used_kg REAL DEFAULT 0,
          avg_yield_g    REAL DEFAULT 0,
          contam_rate_pct REAL DEFAULT 0,
          contam_bags    INTEGER DEFAULT 0,
          total_bags_placed INTEGER DEFAULT 0,
          days_since_contam INTEGER,
          flush_2plus    INTEGER DEFAULT 0,
          bags_spawn     INTEGER DEFAULT 0,
          bags_incubation INTEGER DEFAULT 0,
          bags_fruiting  INTEGER DEFAULT 0,
          bags_contaminated INTEGER DEFAULT 0,
          total_batches  INTEGER DEFAULT 0,
          stock_hardwood_kg REAL DEFAULT 0,
          stock_wheatbran_kg REAL DEFAULT 0,
          stock_grain_kg REAL DEFAULT 0
        )
      `);
      // date is PRIMARY KEY — no extra index needed
    }
  },
  {
    version: 23,
    description: 'Add lab threshold columns to inventory table',
    fn(db) {
      db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_mc INTEGER DEFAULT 0');
      db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_pd INTEGER DEFAULT 0');
      db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_lc INTEGER DEFAULT 0');
      db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_g2g INTEGER DEFAULT 0');
      db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_gs INTEGER DEFAULT 0');
    }
  },
  {
    version: 24,
    description: 'Add reason column to scan_log for contamination tracking',
    fn(db) {
      db.exec('ALTER TABLE scan_log ADD COLUMN reason TEXT');
    }
  },
  {
    version: 25,
    description: 'Add recipes table for reusable substrate mixtures',
    fn(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recipes (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          name          TEXT NOT NULL UNIQUE,
          hardwood_pct  REAL DEFAULT 0,
          wheatbran_pct REAL DEFAULT 0,
          gypsum_pct    REAL DEFAULT 0,
          rh_pct        REAL DEFAULT 0,
          notes         TEXT,
          created       TEXT NOT NULL
        )
      `);
    }
  },
  {
    version: 26,
    description: 'Add quality and notes columns to harvests',
    fn(db) {
      db.exec('ALTER TABLE harvests ADD COLUMN quality TEXT');
      db.exec('ALTER TABLE harvests ADD COLUMN notes TEXT');
    }
  },
  {
    version: 27,
    description: 'Add maintenance_log table for equipment/zone maintenance tracking',
    fn(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS maintenance_log (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_id        TEXT,
          zone_id         TEXT,
          type            TEXT NOT NULL,
          description     TEXT,
          scheduled_date  TEXT,
          completed_date  TEXT,
          completed_by    TEXT,
          notes           TEXT,
          FOREIGN KEY (asset_id) REFERENCES assets(asset_id),
          FOREIGN KEY (zone_id) REFERENCES zones(id)
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_maint_asset ON maintenance_log(asset_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_maint_zone ON maintenance_log(zone_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_maint_scheduled ON maintenance_log(scheduled_date)');
    }
  },
  {
    version: 28,
    description:
      'Remove UNIQUE constraint on mushroom_strains.name so multiple strains of the same species are allowed',
    disableForeignKeys: true,
    fn(db) {
      // SQLite doesn't support ALTER TABLE DROP CONSTRAINT, so recreate the table.
      // disableForeignKeys flag ensures PRAGMA foreign_keys=OFF runs before BEGIN.
      db.exec(`
        CREATE TABLE mushroom_strains_new (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          name        TEXT NOT NULL,
          kuerzel     TEXT NOT NULL UNIQUE,
          description TEXT DEFAULT '',
          created     TEXT NOT NULL,
          updated     TEXT
        )
      `);
      db.exec('INSERT INTO mushroom_strains_new SELECT * FROM mushroom_strains');
      db.exec('DROP TABLE mushroom_strains');
      db.exec('ALTER TABLE mushroom_strains_new RENAME TO mushroom_strains');
    }
  },
  {
    version: 29,
    description: 'Clean up orphaned scan_log and harvests entries from previously deleted batches',
    fn(db) {
      db.exec('DELETE FROM scan_log WHERE batch IS NOT NULL AND batch NOT IN (SELECT batch_id FROM batches)');
      db.exec('DELETE FROM harvests WHERE batch IS NOT NULL AND batch NOT IN (SELECT batch_id FROM batches)');
    }
  },
  {
    version: 30,
    description: 'Add strain_text column to cultures for free-text strain annotation',
    fn(db) {
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('cultures') WHERE name='strain_text'").get();
      if (!has.c) db.exec("ALTER TABLE cultures ADD COLUMN strain_text TEXT DEFAULT ''");
    }
  },
  {
    version: 31,
    description: 'Add per-bag weight column to bags table and backfill from batch',
    fn(db) {
      db.exec('ALTER TABLE bags ADD COLUMN bag_kg REAL');
      db.exec('UPDATE bags SET bag_kg = (SELECT bag_kg FROM batches WHERE batches.batch_id = bags.batch_id)');
    }
  },
  {
    version: 32,
    description: 'Add exception_dates to calendar_events for per-occurrence recurring deletes',
    fn(db) {
      const has = db
        .prepare(`SELECT COUNT(*) as c FROM pragma_table_info('calendar_events') WHERE name='exception_dates'`)
        .get();
      if (!has.c) db.exec(`ALTER TABLE calendar_events ADD COLUMN exception_dates TEXT`);
    }
  },
  {
    version: 33,
    description: 'Add notifications table for per-user in-app alerts',
    fn(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notifications (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          type       TEXT NOT NULL,
          title      TEXT NOT NULL,
          body       TEXT,
          link_type  TEXT,
          link_id    TEXT,
          created    TEXT NOT NULL,
          read       INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, created DESC);
      `);
    }
  },
  {
    version: 34,
    description: 'Add grain hydration fields: batches.grain_rh and inventory.avg_grain_rh_pct',
    fn(db) {
      const hasBatchCol = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('batches') WHERE name='grain_rh'")
        .get();
      if (!hasBatchCol.c) db.exec('ALTER TABLE batches ADD COLUMN grain_rh REAL DEFAULT 0');
      const hasInvCol = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('inventory') WHERE name='avg_grain_rh_pct'")
        .get();
      if (!hasInvCol.c) db.exec('ALTER TABLE inventory ADD COLUMN avg_grain_rh_pct REAL DEFAULT 52');
    }
  },
  {
    version: 35,
    description: 'Add print_bridge_config table for editable Windows print bridge settings',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS print_bridge_config (
        id      INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER DEFAULT 0,
        url     TEXT DEFAULT '',
        token   TEXT DEFAULT ''
      )`);
    }
  },
  {
    version: 36,
    description: 'Contamination reports + types + photos (audit Section 2 MVP)',
    fn(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS contamination_types (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          key         TEXT NOT NULL UNIQUE,
          name_de     TEXT NOT NULL,
          name_en     TEXT NOT NULL,
          name_pt     TEXT NOT NULL,
          color       TEXT NOT NULL,
          sort_order  INTEGER DEFAULT 0,
          active      INTEGER NOT NULL DEFAULT 1,
          created     TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS contamination_reports (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          reported_at  TEXT NOT NULL,
          user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
          bag_id       TEXT,
          batch_id     TEXT,
          zone_id      TEXT,
          type_id      INTEGER NOT NULL REFERENCES contamination_types(id),
          severity     TEXT NOT NULL DEFAULT 'minor',
          notes        TEXT DEFAULT '',
          scan_log_id  INTEGER REFERENCES scan_log(id) ON DELETE SET NULL,
          resolved_at  TEXT,
          resolved_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
          resolution   TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_contam_batch ON contamination_reports(batch_id);
        CREATE INDEX IF NOT EXISTS idx_contam_zone  ON contamination_reports(zone_id);
        CREATE INDEX IF NOT EXISTS idx_contam_type  ON contamination_reports(type_id);
        CREATE INDEX IF NOT EXISTS idx_contam_time  ON contamination_reports(reported_at);
        CREATE TABLE IF NOT EXISTS contamination_photos (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          report_id   INTEGER NOT NULL REFERENCES contamination_reports(id) ON DELETE CASCADE,
          uuid        TEXT NOT NULL UNIQUE,
          rel_path    TEXT NOT NULL,
          thumb_path  TEXT NOT NULL,
          width       INTEGER,
          height      INTEGER,
          bytes       INTEGER NOT NULL,
          sha256      TEXT NOT NULL,
          uploaded_at TEXT NOT NULL,
          uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_contam_photos_report ON contamination_photos(report_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_contam_photos_sha ON contamination_photos(sha256);
      `);
      // Seed the default contamination type list. Admins can extend via a future
      // Settings UI; soft-deletes (active=0) preserve historical references.
      const now = new Date().toISOString();
      const seed = db.prepare(`INSERT OR IGNORE INTO contamination_types
        (key, name_de, name_en, name_pt, color, sort_order, active, created)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)`);
      const types = [
        ['tricho', 'Trichoderma (Grünschimmel)', 'Trichoderma (green mold)', 'Trichoderma (mofo verde)', '#16a34a', 10],
        ['cobweb', 'Spinnweben (Dactylium)', 'Cobweb (Dactylium)', 'Teia de aranha (Dactylium)', '#94a3b8', 20],
        ['bacterial_wet_rot', 'Bakterielle Nassfäule', 'Bacterial wet rot', 'Podridão úmida bacteriana', '#0891b2', 30],
        ['aspergillus', 'Aspergillus', 'Aspergillus', 'Aspergillus', '#facc15', 40],
        [
          'penicillium',
          'Penicillium (Blauschimmel)',
          'Penicillium (blue mold)',
          'Penicillium (mofo azul)',
          '#3b82f6',
          50
        ],
        ['wet_spot', 'Nassflecken', 'Wet spot', 'Mancha úmida', '#92400e', 60],
        ['pin_set_defect', 'Pin-Set-Defekt', 'Pin-set defect / aborts', 'Defeito de pin-set', '#a855f7', 70],
        ['mites', 'Milben', 'Mites', 'Ácaros', '#dc2626', 80],
        ['verticillium', 'Verticillium', 'Verticillium', 'Verticillium', '#f97316', 90],
        ['unknown_other', 'Unbekannt / Sonstiges', 'Unknown / other', 'Desconhecido / outro', '#64748b', 999]
      ];
      for (const t of types) seed.run(...t, now);
    }
  },
  {
    version: 37,
    description: 'Add minor indexes flagged by the audit (Section 3.2)',
    fn(db) {
      db.exec(`
        -- Used by getContaminationReport (server.js / db.js:3629). Partial
        -- index keeps it small since most scan_log entries have NULL reason.
        CREATE INDEX IF NOT EXISTS idx_scanlog_action_reason
          ON scan_log(action) WHERE reason IS NOT NULL;
        -- Batches order-by-created in readAll / getAllBatches.
        CREATE INDEX IF NOT EXISTS idx_batches_created ON batches(created);
      `);
    }
  },
  {
    version: 38,
    description: 'Add audit columns to mcp_config for the static MCP token',
    fn(db) {
      // SQLite doesn't support `ADD COLUMN ... IF NOT EXISTS`, so check the
      // current schema and add only the columns that are missing.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('mcp_config')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('last_used_at')) {
        db.exec('ALTER TABLE mcp_config ADD COLUMN last_used_at TEXT');
      }
      if (!cols.includes('created_at')) {
        db.exec('ALTER TABLE mcp_config ADD COLUMN created_at TEXT');
      }
      if (!cols.includes('revoked_at')) {
        db.exec('ALTER TABLE mcp_config ADD COLUMN revoked_at TEXT');
      }
    }
  },
  {
    version: 39,
    description: 'Add client_uuid + sequence for scan idempotency and iCal RFC 5545 conformance',
    fn(db) {
      // I-11: client-supplied idempotency key on scan_log so the offline
      // queue (sw.js) can replay POSTs without creating duplicates when a
      // network partition times out the request but the server has already
      // committed it. Partial unique index — legacy rows have NULL.
      const scanCols = db
        .prepare("SELECT name FROM pragma_table_info('scan_log')")
        .all()
        .map((r) => r.name);
      if (!scanCols.includes('client_uuid')) {
        db.exec('ALTER TABLE scan_log ADD COLUMN client_uuid TEXT');
      }
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_scanlog_client_uuid ON scan_log(client_uuid) WHERE client_uuid IS NOT NULL'
      );
      // I-15: SEQUENCE counter for VTODO/VEVENT iCal output. Bumped on every
      // update so external CalDAV clients can detect changes (RFC 5545 §3.8.7.4).
      const taskCols = db
        .prepare("SELECT name FROM pragma_table_info('manual_tasks')")
        .all()
        .map((r) => r.name);
      if (!taskCols.includes('sequence')) {
        db.exec('ALTER TABLE manual_tasks ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0');
      }
      const evtCols = db
        .prepare("SELECT name FROM pragma_table_info('calendar_events')")
        .all()
        .map((r) => r.name);
      if (!evtCols.includes('sequence')) {
        db.exec('ALTER TABLE calendar_events ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0');
      }
    }
  },
  {
    version: 40,
    description: 'Add user_id to inventory_log for actor accountability',
    fn(db) {
      // I-22: every stock change should record who performed it. Existing rows
      // pre-date this column and stay NULL — we don't backfill since the
      // information is not recoverable from elsewhere. ON DELETE SET NULL so
      // removing a user keeps the audit trail (just anonymises it).
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('inventory_log')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('user_id')) {
        db.exec('ALTER TABLE inventory_log ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
      }
    }
  },
  {
    version: 41,
    description: 'Camera dashboard: ensure camera_cameras + camera_calibration exist (admin tab WIP)',
    fn(db) {
      // The Python mushroom_camera module creates `camera_cameras` (and other
      // camera_* tables) in its own ensure_schema(). The Node.js dashboard
      // needs camera_cameras to exist before the operator has run the Python
      // module even once, so we create it here with the same shape. Calibration
      // values were env-vars only; this migration moves them into a singleton
      // row that the admin UI can edit. Defaults match config.py.
      db.exec(`
        CREATE TABLE IF NOT EXISTS camera_cameras (
          id        INTEGER PRIMARY KEY AUTOINCREMENT,
          name      TEXT NOT NULL,
          rtsp_url  TEXT NOT NULL,
          zone_id   TEXT REFERENCES zones(id) ON DELETE SET NULL,
          enabled   INTEGER DEFAULT 1,
          created   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS camera_calibration (
          id                            INTEGER PRIMARY KEY CHECK (id = 1),
          px_per_mm                     REAL    DEFAULT 2.0,
          incubation_bag_radius_px      INTEGER DEFAULT 150,
          qr_assign_radius_px           INTEGER DEFAULT 400,
          yolo_conf_threshold           REAL    DEFAULT 0.4,
          pin_max_area_ratio            REAL    DEFAULT 0.04,
          harvest_growth_threshold_pct  REAL    DEFAULT 2.0,
          harvest_stall_readings        INTEGER DEFAULT 3,
          colonisation_score_threshold  REAL    DEFAULT 0.85,
          colonisation_min_fraction     REAL    DEFAULT 0.70,
          unseen_bag_alert_hours        INTEGER DEFAULT 24,
          contam_conf_threshold         REAL    DEFAULT 0.75,
          updated_at                    TEXT
        );
        INSERT OR IGNORE INTO camera_calibration (id) VALUES (1);
      `);
    }
  },
  {
    version: 42,
    description: 'Order hub (Phase 0): sales channels, products, orders, customers, allocations',
    fn(db) {
      // Sales-side layer on top of the production tables. See ORDERS_HUB_DESIGN.md.
      // Tables are created in FK-dependency order. Channel-credential and sync-log
      // tables are created here for schema completeness; their helper functions
      // arrive with the live-channel work (Phase 1+).
      db.exec(`
        CREATE TABLE IF NOT EXISTS sales_channel_config (
          channel        TEXT PRIMARY KEY,            -- 'wix' | 'etsy' | 'ebay'
          enabled        INTEGER DEFAULT 0,
          api_key        TEXT DEFAULT '',
          site_id        TEXT DEFAULT '',
          client_id      TEXT DEFAULT '',
          client_secret  TEXT DEFAULT '',
          access_token   TEXT DEFAULT '',
          refresh_token  TEXT DEFAULT '',
          token_expires  TEXT,
          webhook_secret TEXT DEFAULT '',
          last_sync      TEXT,
          last_cursor    TEXT,
          last_error     TEXT,
          created        TEXT
        );

        CREATE TABLE IF NOT EXISTS products (
          id        INTEGER PRIMARY KEY AUTOINCREMENT,
          sku       TEXT UNIQUE,
          name      TEXT NOT NULL,
          category  TEXT,                              -- growkit|spawn|culture|fresh|supply
          species   TEXT,
          strain    TEXT,
          active    INTEGER DEFAULT 1,
          notes     TEXT DEFAULT '',
          created   TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS product_components (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          fulfill_type TEXT NOT NULL DEFAULT 'produce', -- produce|harvest|stock
          batch_type   TEXT,                            -- block|grain (matches batches.batch_type)
          species      TEXT,
          strain       TEXT,
          recipe_id    INTEGER REFERENCES recipes(id),
          lead_days    INTEGER DEFAULT 0,
          grams        REAL,
          qty_per_unit REAL NOT NULL DEFAULT 1,
          notes        TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_prodcomp_product ON product_components(product_id);

        CREATE TABLE IF NOT EXISTS product_channel_map (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          channel     TEXT NOT NULL,
          channel_sku TEXT,
          listing_id  TEXT,
          product_id  INTEGER REFERENCES products(id) ON DELETE CASCADE,
          created     TEXT NOT NULL,
          UNIQUE (channel, channel_sku, listing_id)
        );

        CREATE TABLE IF NOT EXISTS customers (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          email         TEXT UNIQUE,                   -- lowercased; primary dedup key
          name          TEXT,
          country       TEXT,
          first_channel TEXT,
          first_order   TEXT,
          last_order    TEXT,
          order_count   INTEGER DEFAULT 0,
          total_spent   REAL DEFAULT 0,
          currency      TEXT,
          notes         TEXT DEFAULT '',
          created       TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_identities (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
          channel     TEXT NOT NULL,
          handle      TEXT NOT NULL,                   -- email, eBay username, Etsy buyer id
          created     TEXT NOT NULL,
          UNIQUE (channel, handle)
        );

        CREATE TABLE IF NOT EXISTS orders (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          channel          TEXT NOT NULL,
          channel_order_id TEXT NOT NULL,
          status           TEXT NOT NULL DEFAULT 'new', -- new|in_production|ready|shipped|cancelled
          order_date       TEXT,
          ship_by          TEXT,
          customer_id      INTEGER REFERENCES customers(id) ON DELETE SET NULL,
          customer_name    TEXT,
          customer_email   TEXT,
          ship_country     TEXT,
          total_amount     REAL,
          currency         TEXT,
          raw_json         TEXT,
          imported         TEXT NOT NULL,
          updated          TEXT NOT NULL,
          UNIQUE (channel, channel_order_id)
        );
        CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
        CREATE INDEX IF NOT EXISTS idx_orders_channel ON orders(channel);
        CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);

        CREATE TABLE IF NOT EXISTS order_items (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id    INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
          channel_sku TEXT,
          listing_id  TEXT,
          title       TEXT,
          qty         INTEGER NOT NULL DEFAULT 1,
          product_id  INTEGER REFERENCES products(id) ON DELETE SET NULL,
          unit_price  REAL
        );
        CREATE INDEX IF NOT EXISTS idx_orderitems_order ON order_items(order_id);
        CREATE INDEX IF NOT EXISTS idx_orderitems_product ON order_items(product_id);

        CREATE TABLE IF NOT EXISTS order_allocations (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
          batch_id      TEXT REFERENCES batches(batch_id) ON DELETE SET NULL,
          qty           REAL NOT NULL,
          status        TEXT NOT NULL DEFAULT 'reserved', -- reserved|produced|shipped
          created       TEXT NOT NULL,
          UNIQUE (order_item_id, batch_id)
        );
        CREATE INDEX IF NOT EXISTS idx_alloc_batch ON order_allocations(batch_id);
        CREATE INDEX IF NOT EXISTS idx_alloc_item ON order_allocations(order_item_id);

        CREATE TABLE IF NOT EXISTS order_sync_log (
          id        INTEGER PRIMARY KEY AUTOINCREMENT,
          time      TEXT NOT NULL,
          channel   TEXT NOT NULL,
          ok        INTEGER NOT NULL,
          fetched   INTEGER DEFAULT 0,
          upserted  INTEGER DEFAULT 0,
          message   TEXT
        );
      `);
    }
  },
  {
    version: 43,
    description: 'Order hub v2: finished-goods stock, materials + BOM, MRP fields',
    fn(db) {
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('products')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('stock')) db.exec('ALTER TABLE products ADD COLUMN stock REAL DEFAULT 0');
      if (!cols.includes('lead_days')) db.exec('ALTER TABLE products ADD COLUMN lead_days INTEGER DEFAULT 0');
      if (!cols.includes('producible')) db.exec('ALTER TABLE products ADD COLUMN producible INTEGER DEFAULT 1');
      const allocCols = db
        .prepare("SELECT name FROM pragma_table_info('order_allocations')")
        .all()
        .map((r) => r.name);
      if (!allocCols.includes('source')) {
        db.exec("ALTER TABLE order_allocations ADD COLUMN source TEXT DEFAULT 'batch'");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS materials (
          id        INTEGER PRIMARY KEY AUTOINCREMENT,
          name      TEXT NOT NULL,
          unit      TEXT DEFAULT 'Stk',          -- 'kg' | 'L' | 'Stk'
          stock     REAL DEFAULT 0,
          threshold REAL DEFAULT 0,
          notes     TEXT DEFAULT '',
          created   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS product_bom (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          material_id  INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
          qty_per_unit REAL NOT NULL DEFAULT 1,
          notes        TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_bom_product ON product_bom(product_id);
        CREATE INDEX IF NOT EXISTS idx_bom_material ON product_bom(material_id);
      `);
    }
  },
  {
    version: 44,
    description:
      'Order hub v3: per-product production spec on products, coir in inventory, drop v2 materials/product_bom',
    fn(db) {
      // The order-hub no longer keeps its own materials/BOM tables. Instead each
      // product carries a production spec mirroring the batch (charge) form, and
      // the demand engine consumes the shared `inventory` ledger (grain/hardwood/
      // wheatbran/gypsum/coir) via the same hydration math as batches.
      const pcols = db
        .prepare("SELECT name FROM pragma_table_info('products')")
        .all()
        .map((r) => r.name);
      const addP = (name, ddl) => {
        if (!pcols.includes(name)) db.exec('ALTER TABLE products ADD COLUMN ' + ddl);
      };
      addP('prod_type', "prod_type TEXT DEFAULT 'buy'"); // allinone|block|grain|buy
      addP('prod_species', 'prod_species TEXT');
      addP('prod_strain', 'prod_strain TEXT');
      addP('prod_days', 'prod_days INTEGER DEFAULT 14');
      addP('prod_bag_kg', 'prod_bag_kg REAL DEFAULT 0'); // substrate wet kg / unit
      addP('prod_substrate', 'prod_substrate TEXT'); // holzkleie|cvg
      addP('prod_hardwood_pct', 'prod_hardwood_pct REAL DEFAULT 0');
      addP('prod_wheatbran_pct', 'prod_wheatbran_pct REAL DEFAULT 0');
      addP('prod_coir_pct', 'prod_coir_pct REAL DEFAULT 0');
      addP('prod_gypsum', 'prod_gypsum INTEGER DEFAULT 0');
      addP('prod_rh_pct', 'prod_rh_pct REAL DEFAULT 0'); // substrate hydration %
      addP('prod_grain_kg', 'prod_grain_kg REAL DEFAULT 0'); // grain spawn wet kg / unit
      addP('prod_grain_rh_pct', 'prod_grain_rh_pct REAL DEFAULT 52');
      // Coir/CVG raw material in the shared inventory ledger
      const icols = db
        .prepare("SELECT name FROM pragma_table_info('inventory')")
        .all()
        .map((r) => r.name);
      if (!icols.includes('stock_coir')) db.exec('ALTER TABLE inventory ADD COLUMN stock_coir REAL DEFAULT 0');
      if (!icols.includes('thresh_coir')) db.exec('ALTER TABLE inventory ADD COLUMN thresh_coir REAL DEFAULT 0');
      // Drop the v2 order-hub BOM tables — superseded by the per-product spec.
      db.exec('DROP TABLE IF EXISTS product_bom');
      db.exec('DROP TABLE IF EXISTS materials');
    }
  },
  {
    version: 45,
    description: 'All-in-One/CVG batches: coir substrate % + raw-grain portion on block batches',
    fn(db) {
      // An "All-in-One" charge is internally a block batch that also carries a
      // coir/CVG fraction (sub_coir %) and a raw-grain portion (grain_kg wet per
      // bag, hydrated by grain_rh). computeBatchMaterialDeltas reads these to
      // deduct/credit grain + coir alongside the usual hardwood/wheatbran/gypsum.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('batches')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('sub_coir')) db.exec('ALTER TABLE batches ADD COLUMN sub_coir REAL DEFAULT 0');
      if (!cols.includes('grain_kg')) db.exec('ALTER TABLE batches ADD COLUMN grain_kg REAL DEFAULT 0');
    }
  },
  {
    version: 46,
    description: 'Sorte production recipe defaults on mushroom_strains (rec_* columns)',
    fn(db) {
      // Each Pilzsorte can carry a default production recipe so a Charge or a
      // Laborarbeit can be spun up from the Sorte without re-entering substrate,
      // grain and hydration every time. Columns mirror the batch (sub_*) and
      // product (prod_*) shapes so the same charge math applies. rec_batch_type
      // '' = no recipe defined yet.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('mushroom_strains')")
        .all()
        .map((r) => r.name);
      const add = (name, ddl) => {
        if (!cols.includes(name)) db.exec('ALTER TABLE mushroom_strains ADD COLUMN ' + ddl);
      };
      add('rec_batch_type', "rec_batch_type TEXT DEFAULT ''");
      add('rec_substrate', "rec_substrate TEXT DEFAULT 'holzkleie'");
      add('rec_bag_kg', 'rec_bag_kg REAL DEFAULT 0');
      add('rec_hardwood_pct', 'rec_hardwood_pct REAL DEFAULT 0');
      add('rec_wheatbran_pct', 'rec_wheatbran_pct REAL DEFAULT 0');
      add('rec_coir_pct', 'rec_coir_pct REAL DEFAULT 0');
      add('rec_rh_pct', 'rec_rh_pct REAL DEFAULT 0');
      add('rec_gypsum', 'rec_gypsum INTEGER DEFAULT 0');
      add('rec_grain_kg', 'rec_grain_kg REAL DEFAULT 0');
      add('rec_grain_rh_pct', 'rec_grain_rh_pct REAL DEFAULT 52');
      add('rec_inc_days', 'rec_inc_days INTEGER DEFAULT 14');
    }
  },
  {
    version: 47,
    description: 'Phase 4 Versand: shipments + shipping_config + structured ship-to address on orders',
    fn(db) {
      // Structured shipping address on orders. Channel sync (Phase 1+) fills these
      // from raw_json; until then the Versand UI lets the user enter/confirm them.
      // ship_country already exists from v42.
      const ocols = db
        .prepare("SELECT name FROM pragma_table_info('orders')")
        .all()
        .map((r) => r.name);
      const addOrderCol = (name, ddl) => {
        if (!ocols.includes(name)) db.exec('ALTER TABLE orders ADD COLUMN ' + ddl);
      };
      addOrderCol('ship_name', 'ship_name TEXT');
      addOrderCol('ship_company', 'ship_company TEXT');
      addOrderCol('ship_street', 'ship_street TEXT');
      addOrderCol('ship_house', 'ship_house TEXT');
      addOrderCol('ship_address2', 'ship_address2 TEXT');
      addOrderCol('ship_city', 'ship_city TEXT');
      addOrderCol('ship_postal', 'ship_postal TEXT');
      addOrderCol('ship_phone', 'ship_phone TEXT');
      addOrderCol('ship_weight_g', 'ship_weight_g INTEGER');

      // One row per bought label.
      db.exec(`
        CREATE TABLE IF NOT EXISTS shipments (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id           INTEGER REFERENCES orders(id) ON DELETE SET NULL,
          provider           TEXT NOT NULL DEFAULT 'sendcloud',
          provider_parcel_id TEXT,
          carrier            TEXT,
          method_id          TEXT,
          method_name        TEXT,
          tracking_number    TEXT,
          tracking_url       TEXT,
          label_url          TEXT,
          label_format       TEXT,                 -- pdf_a6 | pdf_a4 | zpl
          cost               REAL,
          currency           TEXT,
          status             TEXT NOT NULL DEFAULT 'created', -- created|announced|in_transit|delivered|cancelled|error
          channel_pushed     INTEGER DEFAULT 0,
          error              TEXT,
          created            TEXT NOT NULL,
          updated            TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_shipments_order ON shipments(order_id);
      `);

      // Provider credentials + defaults (Admin -> Versand). Secrets live here like
      // sales_channel_config / mcp_config, never in code.
      db.exec(`
        CREATE TABLE IF NOT EXISTS shipping_config (
          id                INTEGER PRIMARY KEY CHECK (id = 1),
          provider          TEXT DEFAULT 'sendcloud',
          enabled           INTEGER DEFAULT 0,
          public_key        TEXT DEFAULT '',
          secret_key        TEXT DEFAULT '',
          mode              TEXT DEFAULT 'test',   -- test | live
          sender_address_id TEXT DEFAULT '',
          default_method    TEXT DEFAULT '',
          default_weight_g  INTEGER DEFAULT 1000,
          created           TEXT
        );
      `);
      db.prepare('INSERT OR IGNORE INTO shipping_config(id, created) VALUES(1, ?)').run(new Date().toISOString());
    }
  },
  {
    version: 48,
    description: 'Shipping permission: per-user can_ship capability (label buying + ship PII)',
    fn(db) {
      const cols = db.prepare('PRAGMA table_info(users)').all();
      if (!cols.some((c) => c.name === 'can_ship')) {
        db.exec('ALTER TABLE users ADD COLUMN can_ship INTEGER DEFAULT 0');
      }
    }
  },
  {
    version: 49,
    description: 'Index scan_log(action) so action-only aggregates stop full-scanning',
    fn(db) {
      // The existing action index is partial (WHERE reason IS NOT NULL), so
      // filters like action='ADD' couldn't use it and fell back to a full scan.
      db.exec('CREATE INDEX IF NOT EXISTS idx_scanlog_action ON scan_log(action)');
    }
  },
  {
    version: 50,
    description: 'Add report_uuid to contamination_reports for offline-replay idempotency',
    fn(db) {
      const cols = db.prepare('PRAGMA table_info(contamination_reports)').all();
      if (!cols.some((c) => c.name === 'report_uuid')) {
        db.exec('ALTER TABLE contamination_reports ADD COLUMN report_uuid TEXT');
      }
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_contam_report_uuid ON contamination_reports(report_uuid) WHERE report_uuid IS NOT NULL'
      );
    }
  },
  {
    version: 51,
    description: 'Sorte recipe: expected days in the fruiting tent (rec_fruit_days)',
    fn(db) {
      // rec_inc_days only describes colonisation — it says nothing about how
      // long a strain then sits in the tent, which differs by species (oysters
      // ~7 days, Reishi ~60). 0 means "not set": the harvest card falls back to
      // showing elapsed tent days with no target.
      const cols = db.prepare('PRAGMA table_info(mushroom_strains)').all();
      if (!cols.some((c) => c.name === 'rec_fruit_days')) {
        db.exec('ALTER TABLE mushroom_strains ADD COLUMN rec_fruit_days INTEGER DEFAULT 0');
      }
    }
  },
  {
    version: 52,
    description: 'Remove the fixed-asset register — accounting does not belong in a cultivation tracker',
    disableForeignKeys: true,
    fn(db) {
      // The asset register was pure bookkeeping: purchase price, useful life,
      // AfA depreciation, book value, a Steuerberater CSV and a Stichtag
      // valuation. maintenance_log stays — scheduling an autoclave cycle or a
      // HEPA filter change is operational, not financial — but it carried a
      // FOREIGN KEY into assets, so recreate it without that reference.
      // asset_id survives as a free-text equipment identifier (there is no
      // register left to validate it against).
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='maintenance_log'").get()) {
        db.exec(`
          CREATE TABLE maintenance_log_new (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            asset_id        TEXT,
            zone_id         TEXT,
            type            TEXT NOT NULL,
            description     TEXT,
            scheduled_date  TEXT,
            completed_date  TEXT,
            completed_by    TEXT,
            notes           TEXT,
            FOREIGN KEY (zone_id) REFERENCES zones(id)
          )
        `);
        db.exec('INSERT INTO maintenance_log_new SELECT * FROM maintenance_log');
        db.exec('DROP TABLE maintenance_log');
        db.exec('ALTER TABLE maintenance_log_new RENAME TO maintenance_log');
        // The old indexes went with the dropped table.
        db.exec('CREATE INDEX IF NOT EXISTS idx_maint_asset ON maintenance_log(asset_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_maint_zone ON maintenance_log(zone_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_maint_scheduled ON maintenance_log(scheduled_date)');
      }
      db.exec('DROP TABLE IF EXISTS assets');
      // Barcodes printed for inventory tags no longer resolve to anything.
      db.exec("DELETE FROM barcodes WHERE entity_type='asset'");
    }
  },
  {
    version: 53,
    description: 'Add harvest_feed_config so the outbound feed is set up in Settings, not in .env',
    fn(db) {
      // The feed shipped as environment variables only, which meant editing a
      // file on the server and restarting it. Every other integration here —
      // DuckDNS, CalDAV, the print bridge, shipping, channels — is a form in
      // Settings, and most people running this have a browser open and no shell.
      // Environment variables keep working and take over when this row is off,
      // so container setups that bake config into the image are unaffected.
      db.exec(`CREATE TABLE IF NOT EXISTS harvest_feed_config (
      id           INTEGER PRIMARY KEY CHECK (id = 1),
      enabled      INTEGER DEFAULT 0,
      url          TEXT DEFAULT '',
      secret       TEXT DEFAULT '',
      interval_min INTEGER DEFAULT 15,
      fresh_days   INTEGER DEFAULT 3,
      planned_days INTEGER DEFAULT 28,
      lead_days    INTEGER DEFAULT 0,
      strain       INTEGER DEFAULT 1,
      site         TEXT DEFAULT '',
      last_at      TEXT,
      last_ok      INTEGER,
      last_error   TEXT
    )`);
      db.prepare('INSERT OR IGNORE INTO harvest_feed_config(id) VALUES(1)').run();
    }
  },
  {
    version: 54,
    description: 'Make a customer erasure stick: erased_at plus a hashed suppression list',
    fn(db) {
      // Erasing a customer NULLed their PII, and then the next channel sync put
      // it straight back: upsertOrder rewrites customer_name/customer_email/
      // raw_json unconditionally and COALESCEs the ship_* columns, so a NULLed
      // column simply took the incoming value again. Worse, because the erase
      // deleted the customer_identities rows, upsertCustomerFromOrder could no
      // longer match the person and inserted a SECOND customer carrying the
      // repopulated name and email.
      //
      // Two pieces fix that. erased_at marks the customer so the sync path knows
      // to keep the PII columns empty. erased_identities is a suppression list —
      // the marketplace handle is itself identifying, so it is stored only as a
      // SHA-256 of "channel|handle", which is enough to recognise the same buyer
      // arriving again without keeping anything that names them. Remembering an
      // erasure request is the one thing you are expected to retain in order to
      // honour it.
      const cols = db.prepare('PRAGMA table_info(customers)').all();
      if (!cols.some((c) => c.name === 'erased_at')) {
        db.exec('ALTER TABLE customers ADD COLUMN erased_at TEXT');
      }
      db.exec(`CREATE TABLE IF NOT EXISTS erased_identities (
      channel     TEXT NOT NULL,
      handle_hash TEXT NOT NULL,
      customer_id INTEGER,
      erased_at   TEXT NOT NULL,
      PRIMARY KEY (channel, handle_hash)
    )`);
    }
  },
  {
    version: 55,
    description: 'Release for sale: how much of a harvest a shop may actually sell, and until when',
    fn(db) {
      // The feed reports what was harvested. That is not the same as what is
      // still there, and the difference is the whole problem: `harvests` only
      // ever grows. Sell part of a harvest elsewhere and the feed still reports
      // the whole harvest until it falls out of the window.
      //
      // Recording every sale would fix the arithmetic and will not happen — a
      // sale outside the app leaves no trace in it. So the number that goes out is
      // not a live stock but a **release**: this much is set aside for the shop.
      // Sales that happen elsewhere come out of the rest and can no longer make
      // the published figure wrong, because they cannot touch the set-aside.
      //
      // valid_until is the guardrail. Fresh mushrooms do not keep, and the
      // realistic failure here is not a wrong number, it is a forgotten one —
      // last week's release quietly selling produce that was eaten days ago. An
      // expired release counts as zero, both here and in the receiver.
      db.exec(`CREATE TABLE IF NOT EXISTS harvest_release (
      species     TEXT PRIMARY KEY,
      grams       REAL NOT NULL DEFAULT 0,
      valid_until TEXT,
      note        TEXT DEFAULT '',
      updated     TEXT NOT NULL
    )`);
      const cols = db.prepare('PRAGMA table_info(harvest_feed_config)').all();
      // Off by default, and it has to be: switching it on changes what the
      // numbers in the feed *mean*, and nobody's shop should start capping
      // itself because they pulled a new version.
      if (!cols.some((c) => c.name === 'release_mode')) {
        db.exec('ALTER TABLE harvest_feed_config ADD COLUMN release_mode INTEGER DEFAULT 0');
      }
    }
  },
  {
    version: 56,
    description: 'Add week_rhythm so the working week has a shape instead of being purely reactive',
    fn(db) {
      // The dashboard could only answer "what is late", which makes every day a
      // reaction to whatever the batches happen to be doing. A farm runs to a
      // rhythm anyway — blocks on one day, grain on another, moves to
      // fruiting on a third — it just had nowhere to be written down.
      //
      // One row per weekday, keyed the way JavaScript's getDay() counts (0 =
      // Sunday), so the client never has to translate. Nothing is seeded here:
      // the editor proposes a rhythm from the farm's own history, and an empty
      // table is exactly what tells it to do that rather than to trust a guess
      // baked into a migration.
      db.exec(`CREATE TABLE IF NOT EXISTS week_rhythm (
      weekday INTEGER PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6),
      theme   TEXT NOT NULL
    )`);
    }
  },
  {
    version: 57,
    description: 'Let a rhythm day carry a target and a Sorte, so it reads as a job rather than a label',
    fn(db) {
      // "Monday is substrate day" is a category, not an instruction. What makes
      // it a task is how much and of what: "N blocks of one Sorte".
      //
      // The quantity lives here; the mixture does not. Sorten already carry a
      // full recipe — bag weight, hardwood/wheatbran/gypsum split, incubation
      // days — and the create dialog already builds batches from it. Storing a
      // strain_id means the rhythm always states the mixture that Sorte
      // currently uses, instead of a copy that silently goes stale the first
      // time somebody corrects the recipe.
      //
      // No foreign key: a Sorte that is deleted should leave the day pointing
      // at nothing and still be editable, not make the row unreadable. Readers
      // resolve the id and fall back to the bare quantity.
      const cols = db
        .prepare('PRAGMA table_info(week_rhythm)')
        .all()
        .map((c) => c.name);
      if (!cols.includes('target_qty')) db.exec('ALTER TABLE week_rhythm ADD COLUMN target_qty INTEGER');
      if (!cols.includes('strain_id')) db.exec('ALTER TABLE week_rhythm ADD COLUMN strain_id INTEGER');
      if (!cols.includes('note')) db.exec('ALTER TABLE week_rhythm ADD COLUMN note TEXT');
    }
  },
  {
    version: 58,
    description: 'Track what a rhythm day actually produced, so unfinished work carries to the next day',
    fn(db) {
      // week_rhythm is a template: "Mondays are N blocks of one Sorte". It
      // says nothing about whether last Monday's N got made, so a day that was
      // missed simply vanished — the card showed the same N again the following
      // week and nobody was any wiser.
      //
      // One row per date, and the plan is COPIED onto it rather than read back
      // through the template. That is the whole point: lowering Monday's target
      // must not retroactively decide that last Monday was met. What was
      // asked for on a date is a fact about that date.
      //
      // done_qty is a count, not a flag, because a half-finished day is the
      // normal case — part of the target made, the rest carried forward.
      db.exec(`CREATE TABLE IF NOT EXISTS rhythm_task (
      date       TEXT PRIMARY KEY,
      weekday    INTEGER NOT NULL,
      theme      TEXT NOT NULL,
      target_qty INTEGER,
      strain_id  INTEGER,
      note       TEXT,
      done_qty   INTEGER NOT NULL DEFAULT 0,
      created    TEXT NOT NULL,
      updated    TEXT
    )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_rhythm_task_date ON rhythm_task(date)');
    }
  },
  {
    version: 59,
    description: 'Release permission: per-user can_release capability (set produce aside for sale)',
    fn(db) {
      // Twin of can_ship, and for the same reason. What a release does is leave
      // the building: it decides the amount a shop may offer, so it is not the
      // same act as weighing a bag even though it happens in the same second.
      //
      // Default 0, so the migration itself grants nothing. Admins qualify
      // without the column, exactly as with can_ship.
      const cols = db.prepare('PRAGMA table_info(users)').all();
      if (!cols.some((c) => c.name === 'can_release')) {
        db.exec('ALTER TABLE users ADD COLUMN can_release INTEGER DEFAULT 0');
      }
    }
  },
  {
    version: 60,
    description: 'Pickups reported back by the harvest feed receiver, keyed by the id it assigns',
    fn(db) {
      // The harvest feed pushes numbers out and throws the answer away. That is
      // one useful message short: the system that took an order knows when the
      // customer said they would collect it, and this machine has no inbound
      // route to be told. Reading the reply to a request we already make costs
      // no open port, no certificate and no changing home IP.
      //
      // `id` comes from the receiver and is the primary key on purpose. There is
      // no delivery guarantee in either direction, so the receiver repeats every
      // open pickup in every reply until we confirm it — which only works if
      // storing the same one twice leaves one row. Upsert, not insert.
      //
      // `from_time`/`to_time` are LOCAL wall-clock times, stored exactly as they
      // arrived, with the zone next to them in `tz`. Converting to server time
      // would be a lie the moment the two machines disagree about their offset,
      // and "9–10" is what the customer was told.
      //
      // `acked_at` is what closes the loop: NULL means stored here but not yet
      // confirmed to the receiver. Those ids ride along on the next push, and
      // only a push that actually succeeded may set this — confirming a message
      // that never arrived is how a pickup goes missing on both sides.
      db.exec(`CREATE TABLE IF NOT EXISTS pickups (
      id         TEXT PRIMARY KEY,
      order_ref  TEXT,
      slot       TEXT,
      slot_text  TEXT,
      place      TEXT,
      from_time  TEXT,
      to_time    TEXT,
      tz         TEXT,
      items      TEXT,
      overbooked INTEGER NOT NULL DEFAULT 0,
      received   TEXT NOT NULL,
      updated    TEXT NOT NULL,
      acked_at   TEXT
    )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_pickups_open ON pickups(acked_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_pickups_from ON pickups(from_time)');
    }
  },
  {
    version: 61,
    description: 'Withdrawn pickups: delete the row, keep a receipt so the withdrawal can be confirmed',
    fn(db) {
      // A customer cancels after the pickup was already stored here. The
      // receiver cannot reach in and delete it — that is the whole point of the
      // architecture — so it says so in its next reply instead, and the row goes
      // away here. Without that, the pickup stands in the list for ever and
      // somebody packs a crate for nobody.
      //
      // Deleting alone is not enough, and this table is the reason. The
      // withdrawal has to be confirmed on the next push exactly like a booking,
      // or the receiver has no way of knowing it landed and repeats it for ever.
      // Delete the pickup and there is nothing left to carry that obligation —
      // so the receipt outlives the row it removed.
      //
      // Its own table rather than a `cancelled` flag on `pickups`: a withdrawn
      // pickup is not a pickup, and a flag would mean every query that lists,
      // counts or prepares work has to remember to exclude it. One that forgets
      // shows a crate that nobody is coming for, which is the exact failure this
      // migration exists to prevent.
      //
      // Rows appear here for ids that were never stored, too. The receiver
      // reports a withdrawal whether or not its earlier reply got through,
      // because it cannot tell — so an unknown id is the normal case, not an
      // error, and it still needs confirming.
      db.exec(`CREATE TABLE IF NOT EXISTS pickup_cancellations (
      id       TEXT PRIMARY KEY,
      at       TEXT NOT NULL,
      acked_at TEXT
    )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_pickup_cancel_open ON pickup_cancellations(acked_at)');
    }
  },
  {
    version: 62,
    description: 'Pack sizes: the portions a release is handed out in, one ladder for the whole farm',
    fn(db) {
      // A release says how much may be sold. It does not say in what portions,
      // and a shop cannot ask: it has to offer *something*, so it invents a
      // ladder of its own. One shop guessed 250 g and multiples of it, which is a
      // reasonable guess and still a guess — a farm that packs in 400 g trays
      // had no way to say so, and the choice was silently made for it at the
      // far end.
      //
      // One list for every species, deliberately. Portioning is a property of
      // how the packing bench works — trays, bags, the scale's step — not of
      // the mushroom in them, and a per-species table would be a form to fill
      // in for every new Sorte for an answer that is the same every time. The
      // release table is the one thing here filled in daily; this is filled in
      // once.
      //
      // Empty is a real answer and the default: nothing chosen means nothing
      // sent, and a receiver has no portions to sell produce in. Unlike the
      // release switch, that cannot fail quietly — a shop with no sizes has no
      // button, which is loud, and the alternative was a ladder nobody decided
      // sitting in a shop window looking authoritative.
      const cols = db.prepare('PRAGMA table_info(harvest_feed_config)').all();
      if (!cols.some((c) => c.name === 'pack_sizes')) {
        db.exec("ALTER TABLE harvest_feed_config ADD COLUMN pack_sizes TEXT DEFAULT ''");
      }
    }
  },
  {
    version: 63,
    description: 'Pickup locations as a managed list, and a location on calendar events',
    fn(db) {
      // Where an appointment happens has had nowhere to live. `LOCATION:` is
      // written today, but only on batch-due events, where it is derived from
      // the scan log — a custom event carries no location at all.
      //
      // A list rather than free text on the event, for one reason that only
      // shows up later: as soon as appointments are read outside the lab, the
      // place is part of what another system consumes, and a receiver matches
      // it literally. Two spellings of one market are then two markets, with
      // nothing to correct centrally. The same mistake has already cost a
      // release its visibility once, over a species name typed by hand.
      //
      // `active` and not DELETE. A location that closed is still named by every
      // pickup that happened there; removing the row would either orphan those
      // or, with ON DELETE SET NULL, quietly blank the place on past events.
      db.exec(`CREATE TABLE IF NOT EXISTS pickup_locations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      address    TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      active     INTEGER NOT NULL DEFAULT 1
    )`);
      // The REFERENCES clause is legal on ADD COLUMN only because the default is
      // NULL — SQLite rejects it otherwise. Nullable is also the right shape:
      // most appointments have no location worth naming.
      const has = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('calendar_events') WHERE name = 'location_id'")
        .get();
      if (!has.c) {
        db.exec('ALTER TABLE calendar_events ADD COLUMN location_id INTEGER REFERENCES pickup_locations(id)');
      }
    }
  },
  {
    version: 64,
    description: 'Capacity on a pickup window: how many collections it offers',
    fn(db) {
      // Null, not 0, for "as many as turn up". A hall that is open all afternoon
      // has no meaningful number, and 0 already means something else — a window
      // that exists but cannot be booked. Making the difference expressible here
      // keeps the receiving end from having to guess which zero it was given.
      const has = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('calendar_events') WHERE name = 'pickup_capacity'")
        .get();
      if (!has.c) db.exec('ALTER TABLE calendar_events ADD COLUMN pickup_capacity INTEGER');
    }
  },
  {
    version: 65,
    description: 'Recipe constants for a substrate mix, and corn meal as a stocked material',
    fn(db) {
      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };

      // A recipe may have corn meal in it, which is exactly why it has to be a
      // real material: a few percent of a large run is several kilos that
      // currently leave the building with nothing recording that they did.
      addCol('inventory', 'stock_corn', 'REAL DEFAULT 0');
      addCol('inventory', 'thresh_corn', 'REAL DEFAULT 0');
      // Bagged pellets and bran arrive with moisture already in them, so the dry
      // mix needed to hit a target hydration is larger than (1 - moisture)
      // suggests. Ignoring it under-books every mix by roughly 8%. Site-wide
      // because it is a property of the delivery, not of the species.
      addCol('inventory', 'residual_pct', 'REAL DEFAULT 9');
      // Only used to turn litres of water into a hose time on the batch card.
      addCol('inventory', 'water_flow_lmin', 'REAL DEFAULT 10');

      // Recipe constants the pre-existing rec_* set could not express.
      // rec_gypsum (0/1) stays for the older per-bag path; rec_gypsum_pct is the
      // share of the dry mix, which is what a mix run actually needs.
      addCol('mushroom_strains', 'rec_corn_pct', 'REAL DEFAULT 0');
      addCol('mushroom_strains', 'rec_gypsum_pct', 'REAL DEFAULT 0');
      addCol('mushroom_strains', 'rec_spawn_pct', 'REAL DEFAULT 0');
      // Ranges, kept as text on purpose. "45-70 d + browning" is the honest
      // answer for shiitake and no single integer replaces it without lying.
      // rec_inc_days keeps driving the due date; this is the reference beside it.
      addCol('mushroom_strains', 'rec_colon_text', "TEXT DEFAULT ''");
      addCol('mushroom_strains', 'rec_steril_text', "TEXT DEFAULT ''");
    }
  },
  {
    version: 66,
    description: 'Reserved — recipe figures are seeded by a script, not by a migration',
    fn() {
      // Deliberately does nothing.
      //
      // This used to write one farm's blends, block size and spawn rate onto every
      // strain whose Kuerzel matched. Two things wrong with that. Another lab runs
      // this code — see FORKING.md, and the test that keeps the operator name out
      // of the product — and their oyster recipe is not this one. And an operator
      // who had already tuned rec_* had it silently overwritten on upgrade, with no
      // record of what it had been.
      //
      // The version number stays, so installations that already ran it are not
      // asked to run something different under the same number. The seeding moved
      // to scripts/seed-substrate-recipes.js, which reads the figures from a file
      // outside the repository, shows what it would change and only writes when
      // told to.
    }
  },
  {
    version: 67,
    description: 'Substrate batches: mixed once, drawn from many times',
    fn(db) {
      // The substrate is mixed in bulk and portioned into bags afterwards, often
      // across several species out of one mix. Charging the raw materials per bag
      // therefore books the same pellets twice over: once when the mix is made
      // and again for every bag drawn from it. This table is the mix itself —
      // species-neutral, because at mixing time nobody has decided yet what will
      // be grown in it.
      //
      // remaining_kg is the whole point. A mix that is only half drawn into
      // blocks still holds the rest, and that rest is real stock: it exists,
      // it cost money, and it will be gone in three days if nobody uses it.
      // Deriving it from the bags each time would work until a bag batch is
      // deleted, so it is stored and moved explicitly instead.
      db.exec(`CREATE TABLE IF NOT EXISTS substrate_batches (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      sub_id           TEXT NOT NULL UNIQUE,
      -- The recipe this was mixed to. Species-neutral in use: any Sorte may draw
      -- from it. Kept as a reference AND as a label snapshot, so renaming a Sorte
      -- later does not rewrite what a past mix says it was.
      recipe_strain_id INTEGER REFERENCES mushroom_strains(id) ON DELETE SET NULL,
      recipe_label     TEXT NOT NULL DEFAULT '',
      target_kg        REAL NOT NULL,
      remaining_kg     REAL NOT NULL,
      -- The blend as mixed, not as the recipe reads today.
      hardwood_pct     REAL DEFAULT 0,
      wheatbran_pct    REAL DEFAULT 0,
      corn_pct         REAL DEFAULT 0,
      gypsum_pct       REAL DEFAULT 0,
      rh_pct           REAL DEFAULT 0,
      -- What it took and what it measured, so the card never re-derives it.
      dry_kg           REAL DEFAULT 0,
      pellets_kg       REAL DEFAULT 0,
      bran_kg          REAL DEFAULT 0,
      corn_kg          REAL DEFAULT 0,
      gypsum_kg        REAL DEFAULT 0,
      water_l          REAL DEFAULT 0,
      moisture_pct     REAL DEFAULT 0,
      notes            TEXT DEFAULT '',
      created          TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'open'
    )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_subbatch_status ON substrate_batches(status, created)');

      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };
      // NULL means the pre-v67 arrangement: a Charge that carries its own
      // substrate and was charged for it per bag. Those keep working untouched.
      addCol('batches', 'substrate_batch_id', 'INTEGER REFERENCES substrate_batches(id) ON DELETE SET NULL');
      // How much was actually taken, stored rather than recomputed from qty ×
      // bag_kg: bags can be added or removed afterwards, and the draw that was
      // booked has to be the one that gets returned.
      addCol('batches', 'substrate_kg', 'REAL DEFAULT 0');
      // A blend may contain corn meal — without this its share has nowhere to live.
      addCol('batches', 'sub_corn', 'REAL DEFAULT 0');
    }
  },
  {
    version: 68,
    description: 'Index the link from a Charge to the mix it came out of',
    fn(db) {
      // readAll joins batches to substrate_batches on every /api/data, which is
      // every SSE event, and the remaining figure is recomputed from the Chargen
      // referencing a mix on every draw and every delete. Both walked the whole
      // batches table without this.
      db.exec('CREATE INDEX IF NOT EXISTS idx_batch_subbatch ON batches(substrate_batch_id)');
    }
  },
  {
    version: 69,
    description: 'Per-Sorte minimum holdings of grain spawn and liquid culture',
    fn(db) {
      // The lab already compared grain spawn per Sorte against a minimum, but
      // the minimum was one number for the whole farm and it was never set, so
      // nothing was ever flagged. Shiitake needs 45-70 days of notice and an
      // oyster needs a fortnight; one number cannot mean both.
      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };
      // Kilograms, because that is how grain spawn is counted everywhere else.
      addCol('mushroom_strains', 'min_spawn_kg', 'REAL DEFAULT 0');
      // Jars, because that is how liquid culture is counted.
      addCol('mushroom_strains', 'min_lc', 'INTEGER DEFAULT 0');
    }
  },
  {
    version: 70,
    description: 'Liquid syringes as a lab type of their own',
    fn(db) {
      // A syringe is not a jar. It is filled from one, kept separately, counted
      // separately and sold, so a farm holding twenty jars and no syringes is not
      // the same as one holding both — which is all the old shared LC type could
      // say.
      const has = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('inventory') WHERE name='lab_thresh_sy'")
        .get();
      if (!has.c) db.exec('ALTER TABLE inventory ADD COLUMN lab_thresh_sy INTEGER DEFAULT 0');
    }
  },
  {
    version: 71,
    description: 'Store session tokens as SHA-256 hashes, like the MCP token',
    fn(db) {
      // S-15: the column held the same bytes the browser holds, so one read of
      // the database file was every live session for up to seven days. Rewrite
      // the existing rows in place rather than emptying the table, so a deploy
      // does not log everybody out — the cookies people are holding keep
      // working, they just no longer match anything readable in the file.
      const rows = db.prepare('SELECT token FROM sessions').all();
      const upd = db.prepare('UPDATE sessions SET token = ? WHERE token = ?');
      for (const r of rows) {
        upd.run(crypto.createHash('sha256').update(String(r.token)).digest('hex'), r.token);
      }
    }
  },
  {
    version: 72,
    description: 'Pin the print bridge certificate (trust on first use)',
    fn(db) {
      // S-23: the bridge's certificate is self-signed by print-bridge.ps1, so
      // there is no chain to validate and the request went out with
      // rejectUnauthorized:false — an on-path attacker on the LAN could present
      // any certificate, take the X-Bridge-Token and hand back whatever it
      // liked. The fingerprint is remembered on first connection and checked on
      // every one after, so a swap is caught even without a CA. cert_url keeps
      // the pin honest when the bridge is moved to a different address.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('print_bridge_config')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('cert_fp')) db.exec("ALTER TABLE print_bridge_config ADD COLUMN cert_fp TEXT DEFAULT ''");
      if (!cols.includes('cert_url')) db.exec("ALTER TABLE print_bridge_config ADD COLUMN cert_url TEXT DEFAULT ''");
    }
  },
  {
    version: 73,
    description: 'App-specific passwords for CalDAV clients',
    fn(db) {
      // S-25: CalDAV authenticates with the account password, so subscribing a
      // phone means typing the password that also opens the web UI — as an
      // admin, if that is the account — into iOS or Thunderbird, where it sits
      // in a keychain, syncs to a cloud backup, and stays there long after the
      // device stops being one you control. One credential, every capability,
      // and no way to revoke it that does not change the password for
      // everything.
      db.exec(`
        CREATE TABLE IF NOT EXISTS caldav_app_passwords (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          label        TEXT NOT NULL,
          hash         TEXT NOT NULL,
          created      TEXT NOT NULL,
          last_used_at TEXT
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_caldav_apppw_user ON caldav_app_passwords(user_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_caldav_apppw_hash ON caldav_app_passwords(hash)');
    }
  },
  {
    version: 74,
    description: 'Remember that an OAuth client was actually used, so the sweep cannot mistake it',
    fn(db) {
      // The sweep of never-used auto-registered clients (S-25) asked "does this
      // client have any codes or tokens?". That is a proxy, and it breaks:
      // tokens go away when they expire and when deleteAuthArtifactsNoTxn runs
      // — which it does on every password change. One colleague changing their
      // password therefore put every MCP registration on a one-hour fuse.
      //
      // A mark that is only ever set is immune to all of that. NULL means the
      // registration never completed a flow, which is the only thing the sweep
      // is entitled to act on.
      db.exec(`ALTER TABLE oauth_clients ADD COLUMN last_used TEXT DEFAULT NULL`);
      // Existing rows: anything that ever got a code or a token has been used,
      // whatever has become of those rows since. The rest stay NULL and are
      // judged on their own merits.
      db.exec(`UPDATE oauth_clients SET last_used = created
                WHERE client_id IN (SELECT client_id FROM oauth_tokens)
                   OR client_id IN (SELECT client_id FROM oauth_codes)`);
    }
  },
  {
    version: 75,
    description: 'Fold away the duplicate listing mappings the broken upsert left behind',
    fn(db) {
      // mapListing() meant to correct a mapping and instead added a second row
      // beside it: SQLite counts NULLs as distinct in a UNIQUE index, so
      // (channel, 'SKU-1001', NULL) never collided with itself and the ON CONFLICT
      // never fired. Every mapping made without a listing id — which is every one
      // the mapping screen makes — could therefore exist several times over, each
      // copy pointing at whatever product was chosen that day.
      //
      // Stopping the leak does not empty the bucket: the rows are already in
      // every database this has ever run against, and resolveProductId takes
      // whichever row SQLite hands back first, so an old wrong mapping can still
      // outvote the correction that was supposed to replace it.
      //
      // The newest row wins, by id. That is the correction: whoever last chose a
      // product for this article number meant it.
      db.exec(`DELETE FROM product_channel_map
                WHERE id NOT IN (
                  SELECT MAX(id) FROM product_channel_map
                   GROUP BY channel, IFNULL(channel_sku, char(31)), IFNULL(listing_id, char(31))
                )`);
    }
  },
  {
    version: 76,
    description: 'Give the out-of-process DuckDNS fallback its own column',
    fn(db) {
      // `last_ip_update` answered one question — "when did the in-process
      // updater last succeed?" — and the whole admin banner is built on it:
      // older than STALE_AFTER_MS means that updater is dead, and the banner
      // goes red.
      //
      // The systemd/Task Scheduler fallback then started writing the same
      // column, and that broke two things at once. It hid a permanently broken
      // in-process updater, because a fallback refreshing the column every few
      // minutes means the staleness alarm can never fire. And it made the
      // fallback measure itself: it stood down whenever the column was fresh,
      // including when *it* was what made it fresh, so during a real outage it
      // updated every fifteen minutes instead of every five.
      //
      // One column, two writers, three questions. Splitting them is the fix:
      // `last_ip_update` goes back to meaning only the server, and the fallback
      // records itself here. Neither can now mask or throttle the other.
      db.exec('ALTER TABLE duckdns_config ADD COLUMN fallback_last TEXT');
    }
  },
  {
    version: 77,
    description: 'Mute the seeded zone colours, leaving any the operator chose alone',
    fn(db) {
      // Zone colours are data, so changing ZONE_SEED_COLOR only reaches
      // installations that do not exist yet. This carries it to the ones that
      // do — and must not tread on anybody's choice while doing so.
      //
      // The rule is the narrowest one that works: a row is upgraded only if its
      // colour is still *exactly* the value the seed wrote for that role. Any
      // other value — a hand-picked colour, a shade from an older seed, a zone
      // added later — is an opinion, and opinions are left alone. Matching on
      // the role rather than the id is what lets a fourth tent, created by the
      // operator but never recoloured, come along too.
      //
      // Case-insensitive because the colour input yields lowercase while older
      // rows were seeded from these literals; comparing raw would skip exactly
      // the rows this is for. CONTAM is in the table and unchanged, so its
      // branch is a no-op — it is listed so that a future change to the red
      // needs no new migration shape, only a new value.
      const upd = db.prepare('UPDATE zones SET color = ? WHERE role = ? AND lower(color) = lower(?)');
      for (const role of Object.keys(ZONE_SEED_COLOR)) {
        if (ZONE_SEED_COLOR[role] === ZONE_LEGACY_COLOR[role]) continue;
        upd.run(ZONE_SEED_COLOR[role], role, ZONE_LEGACY_COLOR[role]);
      }
    }
  },
  {
    version: 78,
    description: 'Mark which Sorten are currently in the growing programme',
    fn(db) {
      // Which Sorten the farm is actually growing right now. It changes with the
      // season — some Sorten in winter, others through the summer — and the app
      // had nowhere to say so, which meant every derived judgement about a
      // Sorte had to assume all of them are always wanted.
      //
      // That assumption is what makes a supply warning useless: a Sorte nobody
      // is growing this half of the year has no grain and nothing incubating by
      // definition, so it reports "start one now" every single day, forever. A
      // warning that is always on is not a warning, and worse, it drags the
      // real ones down with it.
      //
      // Defaults to 1. On an existing database every Sorte is in the programme
      // until somebody says otherwise, which is the only safe direction: the
      // alternative silently switches off warnings the farm may be relying on.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('mushroom_strains') WHERE name='im_programm'")
        .get();
      if (!has.c) db.exec('ALTER TABLE mushroom_strains ADD COLUMN im_programm INTEGER DEFAULT 1');
    }
  },
  {
    version: 79,
    description: 'A minimum of its own for slants and petri dishes, beside the one liquid culture had',
    fn(db) {
      // v69 gave a Sorte two minimums: min_spawn_kg for grain, min_lc for
      // liquid culture. strainMinFor() then read min_lc for every culture type
      // that was not grain, so slants and petri dishes were held to the
      // liquid-culture figure — or, in the branch that returned 0, to nothing
      // at all.
      //
      // They are three different things kept for three different reasons: a
      // slant is the long-term backup, a plate is what you work from, a jar of
      // LC is what goes into grain. They are stocked in different numbers, and
      // one figure could not be right for all three.
      //
      // Zero means "no minimum set", exactly as min_lc already did, so nothing
      // begins warning until somebody enters a number.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('mushroom_strains')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('min_mc')) db.exec('ALTER TABLE mushroom_strains ADD COLUMN min_mc REAL DEFAULT 0');
      if (!cols.includes('min_pd')) db.exec('ALTER TABLE mushroom_strains ADD COLUMN min_pd REAL DEFAULT 0');
    }
  },
  {
    version: 80,
    description: 'A weekly bag goal, and the date the counting starts from',
    fn(db) {
      // Zwei Zahlen, die zusammengehören: wie viele Beutel eine Woche bringen
      // soll, und ab wann gezählt wird.
      //
      // Das Ab-wann ist nicht Zierrat. Sind die Bestandsdaten einer Anlage einmal
      // zurückgesetzt worden, würde alles davor als verfehlte Woche dastehen —
      // ein Ziel, das mit einer Reihe roter Wochen aufmacht, die niemand mehr
      // ändern kann, ist beim ersten Blick schon entwertet.
      //
      // 0 heißt "kein Ziel gesetzt", wie bei den übrigen Untergrenzen auch:
      // nichts wird gemessen, bevor jemand eine Zahl nennt.
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('inventory')")
        .all()
        .map((r) => r.name);
      if (!cols.includes('week_bag_goal')) db.exec('ALTER TABLE inventory ADD COLUMN week_bag_goal INTEGER DEFAULT 0');
      if (!cols.includes('bag_count_from')) db.exec('ALTER TABLE inventory ADD COLUMN bag_count_from TEXT');
    }
  },
  {
    version: 81,
    description: 'Recurring jobs of the farm’s own naming, on their own interval',
    fn(db) {
      // Der Wochenrhythmus kann nur, was gezählt werden kann.
      //
      // Seine Themen sind fest verdrahtet, weil hinter jedem eine Buchung
      // steht, aus der sich "gemacht" ableiten lässt: Chargen sind Chargen,
      // Körnerbrut sind Gläser. Das ist die Stärke des Rhythmus und zugleich
      // seine Grenze — "alle zwei Wochen die Growrooms putzen" ist ebenso
      // wiederkehrende Arbeit, hinterlässt aber keine Buchung, aus der sich
      // etwas ableiten liesse, und ein festes Thema dafür zu erfinden hiesse,
      // beim nächsten Einfall wieder eines zu erfinden.
      //
      // Also zwei getrennte Dinge nebeneinander statt eines, das beides halb
      // kann: der Rhythmus zählt Produktion, und daneben stehen Aufgaben, die
      // die Anlage selbst benennt und selbst abhakt.
      //
      // anchor ist ein Datum, an dem die Aufgabe fällt, und damit beides
      // zugleich: der Wochentag und die Phase des Takts. Ein zweites Feld für
      // den Wochentag wäre eine zweite Wahrheit, die dem anchor widersprechen
      // könnte — dieselbe Falle, aus der der Rhythmus gerade erst herausgeholt
      // wurde.
      db.exec(`CREATE TABLE IF NOT EXISTS recurring_task (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        every_weeks INTEGER NOT NULL DEFAULT 1,
        anchor TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created TEXT NOT NULL
      )`);
      // Ein Haken je Termin, nicht je Aufgabe: welcher Montag geputzt wurde,
      // ist die Frage, und ein Zähler auf der Aufgabe könnte sie nicht
      // beantworten. Der Primärschlüssel macht doppeltes Tippen wirkungslos.
      db.exec(`CREATE TABLE IF NOT EXISTS recurring_done (
        task_id INTEGER NOT NULL REFERENCES recurring_task(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        done TEXT NOT NULL,
        who TEXT,
        PRIMARY KEY (task_id, date)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_recurring_done_date ON recurring_done(date)');

      // Und die Themen, die nie ein Wochentag war, verschwinden aus der Auswahl.
      // Fruchtung, Ernte und Labor standen im Dropdown, weil sie zählbar sind —
      // geplant hat sie niemand, denn sie folgen aus der Arbeit, statt sie
      // vorzugeben. Sechs Einträge, von denen zwei benutzt werden, machen die
      // Liste zur Suchaufgabe.
      //
      // Nur die Vorlage wird umgeschrieben. Aufgezeichnete Tage bleiben, wie sie
      // waren, und werden weiterhin gezählt — eine Aufnahme der Vergangenheit
      // anzufassen, weil sich das Menü geändert hat, wäre die Umkehrung von
      // allem, was an dieser Stelle gilt.
      db.exec("UPDATE week_rhythm SET theme = 'free', target_qty = NULL WHERE theme IN ('fruiting', 'harvest', 'lab')");
    }
  },
  {
    version: 82,
    description: 'Gemessene Ist-Feuchte am Substrat-Ansatz, getrennt vom Rezeptwert',
    fn(db) {
      // Die Karte des Ansatzes zeigte eine Zeile "Ist-Feuchte" und darin den
      // Wert, den computeMixBatch aus dem Rezept gerechnet hatte. Das ist die
      // Soll-Feuchte: was der Ansatz treffen sollte, nicht was er getroffen hat.
      // Wer nach dem Mischen nachmisst, hatte für das Ergebnis keinen Platz und
      // fand seine eigene Messung dem Namen nach schon dort stehen.
      //
      // NULL heisst "noch nicht gemessen", und das ist nicht dasselbe wie 0 %.
      // Ein DEFAULT 0 wie bei den Nachbarspalten würde jeden Ansatz, den es
      // heute schon gibt, als knochentrocken gemessen ausweisen. Nur eine Zahl,
      // die jemand eingetragen hat, ist eine Messung.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('substrate_batches') WHERE name='actual_rh_pct'")
        .get();
      if (!has.c) {
        db.exec('ALTER TABLE substrate_batches ADD COLUMN actual_rh_pct REAL');
        // Zeitpunkt und Person gehören zur Messung. Eine Zahl allein lässt
        // offen, ob sie von direkt nach dem Mischen stammt oder von drei Tagen
        // später, und beim Korrigieren wäre nicht mehr zu sehen, dass sie
        // korrigiert wurde.
        db.exec('ALTER TABLE substrate_batches ADD COLUMN actual_rh_at TEXT');
        db.exec('ALTER TABLE substrate_batches ADD COLUMN actual_rh_by TEXT');
      }
    }
  },
  {
    version: 83,
    description: 'Im Autoklav geplatzte Beutel je Ansatz zaehlen',
    fn(db) {
      // Beutel platzen im Autoklav unter dem Druck. Das kostet Substrat, und
      // wie oft es passiert ist die eigentliche Frage — bei welchem Rezept,
      // welcher Fuellmenge, welcher Charge Pellets. Bisher konnte man es nur in
      // den Kommentar schreiben, und ein Kommentar laesst sich nicht zaehlen.
      //
      // NOT NULL DEFAULT 0, anders als die Ist-Feuchte daneben. Die ist eine
      // Messung: 0 % waere dort eine Behauptung, und "nicht gemessen" muss sich
      // davon unterscheiden. Hier wird ein Ereignis gezaehlt, und ein Ansatz,
      // an dem niemand etwas eingetragen hat, ist einer, an dem nichts geplatzt
      // ist. Waere das NULL, muesste jede Auswertung "unbekannt" von "keins"
      // trennen und koennte die Frage "wie oft passiert das" gar nicht
      // beantworten.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('substrate_batches') WHERE name='burst_bags'")
        .get();
      if (!has.c) db.exec('ALTER TABLE substrate_batches ADD COLUMN burst_bags INTEGER NOT NULL DEFAULT 0');
    }
  },
  {
    version: 84,
    description: 'Versuche und ihre Ansaetze',
    fn(db) {
      // Die Schema-DDL legt beide Tabellen auf einer neuen Datenbank an; hier
      // kommen sie in eine, die es schon gibt. Dieselbe Definition, damit die
      // beiden Wege nicht auseinanderlaufen.
      db.exec(`CREATE TABLE IF NOT EXISTS experiments (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        code     TEXT NOT NULL UNIQUE,
        title    TEXT NOT NULL,
        started  TEXT NOT NULL,
        ended    TEXT,
        status   TEXT NOT NULL DEFAULT 'running',
        archived INTEGER NOT NULL DEFAULT 0,
        recipe   TEXT DEFAULT '',
        outcome  TEXT DEFAULT ''
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS experiment_runs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
        code          TEXT NOT NULL,
        what          TEXT DEFAULT '',
        result        TEXT DEFAULT '',
        outcome       TEXT NOT NULL DEFAULT 'open',
        culture_id    TEXT REFERENCES cultures(id) ON DELETE SET NULL,
        batch_id      TEXT REFERENCES batches(batch_id) ON DELETE SET NULL,
        sort          INTEGER NOT NULL DEFAULT 0
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_exp_runs ON experiment_runs(experiment_id, sort)');
    }
  },
  {
    version: 85,
    description: 'Fotos am Versuch',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS experiment_photos (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
        run_id        INTEGER REFERENCES experiment_runs(id) ON DELETE SET NULL,
        uuid          TEXT NOT NULL UNIQUE,
        rel_path      TEXT NOT NULL,
        thumb_path    TEXT NOT NULL,
        width         INTEGER,
        height        INTEGER,
        bytes         INTEGER NOT NULL,
        sha256        TEXT NOT NULL,
        uploaded_at   TEXT NOT NULL,
        uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_exp_photos ON experiment_photos(experiment_id, uploaded_at)');
    }
  },
  {
    version: 86,
    description: 'Notizen je Vorhaben-Reiter',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS project_notes (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        tab     TEXT NOT NULL,
        body    TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_project_notes ON project_notes(tab, id DESC)');
    }
  },
  {
    version: 87,
    description: 'Stämme je Pilzsorte',
    fn(db) {
      // Das Vokabular zum Stamm-Feld an Charge und Kultur. Eindeutig je Sorte und
      // ohne Rücksicht auf Groß- und Kleinschreibung: "Nordlicht" und "nordlicht" beim
      // Lions Mane sind ein Stamm, "Nordlicht" beim Shiitake ein anderer.
      db.exec(`CREATE TABLE IF NOT EXISTS staemme (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        strain_id INTEGER NOT NULL REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        name      TEXT NOT NULL,
        notes     TEXT DEFAULT '',
        created   TEXT NOT NULL,
        updated   TEXT
      )`);
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_staemme_name ON staemme(strain_id, name COLLATE NOCASE)');
    }
  },
  {
    version: 88,
    description: 'Vorhaben-Texte in der Datenbank statt im Quelltext',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS project_docs (
        tab        TEXT PRIMARY KEY,
        doc        TEXT NOT NULL,
        updated    TEXT NOT NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
      )`);
    }
  },
  {
    version: 89,
    description: 'Verlauf des Laborbuchs',
    fn(db) {
      // Wer wann was geaendert hat, an Versuchen, Gefaessen, Fotos und Notizen.
      // Was die Spalten bedeuten, steht im Abschnitt "Verlauf" bei den Versuchen.
      //
      // Kein Fremdschluessel, weder auf users noch auf die Datensaetze: ON DELETE
      // SET NULL oder CASCADE waeren Aenderungen an einer Tabelle, die sich nie
      // aendern soll, und die Trigger unten wuerden das Loeschen eines Benutzers
      // oder Versuchs dann ganz verhindern. Der Name steht deshalb als Abschrift
      // mit drin: ein Eintrag sagt auch dann noch, wer es war, wenn es das Konto
      // nicht mehr gibt.
      db.exec(`CREATE TABLE IF NOT EXISTS lab_history (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        at            TEXT NOT NULL,
        user_id       INTEGER,
        username      TEXT NOT NULL DEFAULT '',
        entity        TEXT NOT NULL,
        entity_id     INTEGER NOT NULL,
        experiment_id INTEGER,
        action        TEXT NOT NULL,
        field         TEXT,
        old_value     TEXT,
        new_value     TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_lab_history_exp ON lab_history(experiment_id, id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_lab_history_entity ON lab_history(entity, entity_id, id)');
      // Nur anhaengen. Die Anwendung hat keinen Weg, einen Eintrag zu aendern
      // oder zu loeschen; die Trigger halten auch jeden anderen auf, der ueber
      // dieselbe Datei kommt. Wer wirklich einmal etwas herausnehmen muss, muss
      // sie erst mit DROP TRIGGER entfernen, und das ist dann eine bewusste
      // Handlung.
      db.exec(`CREATE TRIGGER IF NOT EXISTS lab_history_no_update BEFORE UPDATE ON lab_history
        BEGIN
          SELECT RAISE(ABORT, 'lab_history is append-only');
        END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS lab_history_no_delete BEFORE DELETE ON lab_history
        BEGIN
          SELECT RAISE(ABORT, 'lab_history is append-only');
        END`);
      // Ein Ausgangsstand je vorhandenem Datensatz. Ohne ihn beginge der erste
      // Eintrag nach dieser Migration bei einem "vorher", das nirgends steht,
      // und ein Gefaess, das nie wieder angefasst wird, kaeme im Verlauf gar
      // nicht vor. Wer es angelegt hat und wann, weiss niemand mehr; der Eintrag
      // sagt deshalb nur, was da war, als der Verlauf begann.
      const jetzt = new Date().toISOString();
      const eintragen = db.prepare(
        'INSERT INTO lab_history(at,entity,entity_id,experiment_id,action,new_value) VALUES(?,?,?,?,?,?)'
      );
      for (const e of db.prepare('SELECT * FROM experiments ORDER BY id').all()) {
        eintragen.run(jetzt, 'experiment', e.id, e.id, 'baseline', JSON.stringify(_versuchStand89(e)));
      }
      for (const r of db.prepare('SELECT * FROM experiment_runs ORDER BY id').all()) {
        eintragen.run(jetzt, 'run', r.id, r.experiment_id, 'baseline', JSON.stringify(_ansatzStand(r)));
      }
      for (const f of db.prepare('SELECT * FROM experiment_photos ORDER BY id').all()) {
        eintragen.run(jetzt, 'photo', f.id, f.experiment_id, 'baseline', JSON.stringify(_fotoStand(f)));
      }
      for (const n of db.prepare('SELECT * FROM project_notes ORDER BY id').all()) {
        eintragen.run(jetzt, 'note', n.id, null, 'baseline', JSON.stringify(_notizStand(n)));
      }
    }
  },
  {
    version: 90,
    description: 'Gefaesse und Fotos werden entfernt, nicht geloescht',
    fn(db) {
      // Wann und von wem ein Gefaess oder ein Foto entfernt wurde. Solange
      // removed_at leer ist, steht die Zeile in der Liste; gesetzt, steht sie
      // unter "Entfernte" und laesst sich zurueckholen. Siehe _entfernen().
      for (const tabelle of ['experiment_runs', 'experiment_photos']) {
        const spalten = db
          .prepare(`SELECT name FROM pragma_table_info('${tabelle}')`)
          .all()
          .map((s) => s.name);
        if (!spalten.includes('removed_at')) db.exec(`ALTER TABLE ${tabelle} ADD COLUMN removed_at TEXT`);
        if (!spalten.includes('removed_by')) {
          db.exec(`ALTER TABLE ${tabelle} ADD COLUMN removed_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
        }
      }
    }
  },
  {
    version: 91,
    description: 'Kontaminationsfotos: derselbe Inhalt darf in mehreren Berichten stehen',
    fn(db) {
      // v36 hat sha256 eindeutig gemacht, ueber die ganze Tabelle. Seit ein
      // Bericht mehrere Beutel abdeckt, bekommt jeder Beutel seine eigene Kopie
      // der Fotos: dieselben Bytes, dieselbe Pruefsumme. Die zweite Kopie
      // scheiterte an diesem Index, die Transaktion rollte zurueck, und von der
      // ganzen Meldung blieb nichts. Dasselbe Bild in einem spaeteren Bericht
      // scheiterte genauso.
      //
      // Eindeutig je Bericht waere auch falsch: wer im Formular dasselbe Bild
      // zweimal auswaehlt, verloere damit die Meldung. Die Pruefsumme sagt, dass
      // zwei Dateien gleich sind, nicht dass es nur eine geben darf. Der Index
      // bleibt, nur ohne UNIQUE.
      db.exec('DROP INDEX IF EXISTS idx_contam_photos_sha');
      db.exec('CREATE INDEX IF NOT EXISTS idx_contam_photos_sha ON contamination_photos(sha256)');
    }
  },
  {
    version: 92,
    description: 'Notizen aus dem Verlauf des Laborbuchs',
    fn(db) {
      // Notizen stehen nicht mehr im Verlauf (siehe insertProjectNote): eine
      // Notiz ist ein Zettel, und was jemand loescht, soll weg sein, so wie es
      // der Dialog sagt. v89 und die Notizfunktionen bis hierher haben jede
      // Fassung hineingeschrieben. Die gehen hier heraus, einmal und bewusst:
      // dafuer wird der Loesch-Trigger abgehoben, openDb legt ihn danach
      // wieder an. secure_delete ueberschreibt die freien Seiten, damit der
      // Text nicht in der Datei liegen bleibt; openDb leert danach das WAL.
      //
      // Dazu der Index nach Art und Datensatz, den keine Abfrage benutzt.
      db.exec('PRAGMA secure_delete = ON');
      db.exec('DROP TRIGGER IF EXISTS lab_history_no_delete');
      const weg = db.prepare("DELETE FROM lab_history WHERE entity='note'").run().changes;
      db.exec('PRAGMA secure_delete = OFF');
      db.exec('DROP INDEX IF EXISTS idx_lab_history_entity');
      if (weg) _walLeeren = true;
    }
  },
  {
    version: 93,
    description: 'Arbeitspakete, und ein Versuch gehoert zu einem',
    fn(db) {
      // Ein Vorhaben kann in Arbeitspakete gegliedert sein, und der
      // Bericht darueber stellt das Ergebnis je Paket seinem Ziel
      // gegenueber. Welche Pakete es gibt, steht im Plan und kommt ueber die
      // Oberflaeche herein; hier steht nur die Form. Ausgeblendet wird, nicht
      // geloescht: ein Eintrag im Verlauf, der auf ein Paket zeigt, soll es
      // auch in fuenf Jahren noch finden.
      db.exec(`CREATE TABLE IF NOT EXISTS work_packages (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        code     TEXT NOT NULL,
        title    TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        sort     INTEGER NOT NULL DEFAULT 0,
        created  TEXT NOT NULL
      )`);
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_work_packages_code ON work_packages(code COLLATE NOCASE)');
      const spalten = db
        .prepare("SELECT name FROM pragma_table_info('experiments')")
        .all()
        .map((s) => s.name);
      if (!spalten.includes('work_package_id')) {
        db.exec('ALTER TABLE experiments ADD COLUMN work_package_id INTEGER REFERENCES work_packages(id)');
      }
    }
  },
  {
    version: 94,
    description: 'Reihenfolge der Startseiten-Kacheln je Benutzer',
    fn(db) {
      // JSON-Liste der Kachel-Kürzel, NULL = Standard. Am Benutzer und nicht am
      // Gerät: wer sich auf einem anderen Telefon anmeldet, findet seine
      // Reihenfolge dort wieder.
      const spalten = db
        .prepare("SELECT name FROM pragma_table_info('users')")
        .all()
        .map((s) => s.name);
      if (!spalten.includes('tile_order')) db.exec('ALTER TABLE users ADD COLUMN tile_order TEXT');
    }
  },
  {
    version: 95,
    description: 'Versuchsfotos behalten ihr Original in voller Aufloesung',
    fn(db) {
      // Das Bild, das die Oberflaeche zeigt, ist auf 1280 px verkleinert; was
      // die Kamera aufgenommen hat, liegt daneben als <uuid>_orig.jpg, ohne
      // Standort (scripts/jpeg-location.js). Die Pruefsumme ist die der Datei,
      // wie sie gespeichert ist. Leer bei Fotos von vorher und bei Bildern,
      // die kein JPEG waren: von denen gibt es nur die verkleinerte Fassung.
      const spalten = db
        .prepare("SELECT name FROM pragma_table_info('experiment_photos')")
        .all()
        .map((s) => s.name);
      const neu = [
        ['original_path', 'TEXT'],
        ['original_bytes', 'INTEGER'],
        ['original_sha256', 'TEXT'],
        ['original_width', 'INTEGER'],
        ['original_height', 'INTEGER']
      ];
      for (const [name, typ] of neu) {
        if (!spalten.includes(name)) db.exec('ALTER TABLE experiment_photos ADD COLUMN ' + name + ' ' + typ);
      }
    }
  },
  {
    version: 96,
    description: 'Arbeitspakete im Verlauf des Laborbuchs',
    fn(db) {
      // Seit hier steht im Verlauf, wer ein Arbeitspaket angelegt, umbenannt
      // oder ausgeblendet hat (siehe insertWorkPackage). Fuer die Pakete, die
      // es schon gibt, ein Ausgangsstand wie in v89: was da war, als der
      // Verlauf der Pakete begann. Wer sie angelegt hat, weiss niemand mehr;
      // wann, sagt die Spalte created, und die steht deshalb mit drin. Die
      // Felder stehen einzeln da und nicht als _arbeitspaketStand, damit v96
      // immer dasselbe schreibt.
      const jetzt = new Date().toISOString();
      const eintragen = db.prepare(
        'INSERT INTO lab_history(at,entity,entity_id,experiment_id,action,new_value) VALUES(?,?,?,NULL,?,?)'
      );
      for (const w of db.prepare('SELECT * FROM work_packages ORDER BY id').all()) {
        const stand = { code: w.code, title: w.title, archived: w.archived === 1, created: w.created };
        eintragen.run(jetzt, 'work_package', w.id, 'baseline', JSON.stringify(stand));
      }
    }
  },
  {
    version: 97,
    description: 'Pruefkette ueber den Verlauf des Laborbuchs, und Zeitstempel auf ihr',
    fn(db) {
      // Jeder Eintrag im Verlauf bekommt ein Glied: den SHA-256 ueber das Glied
      // davor und den Eintrag selbst (_ketteGlied). Wer einen Eintrag spaeter in
      // der Datei aendert, loescht oder dazwischenschiebt, bricht die Kette an
      // dieser Stelle; wer danach alle Glieder neu rechnet, passt nicht mehr zu
      // den Zeitstempeln, die eine Stelle draussen auf fruehere Glieder gegeben
      // hat (scripts/lab-timestamps.js). Siehe "Pruefkette" bei den Versuchen.
      //
      // Hier bekommt jeder Eintrag, den es schon gibt, sein Glied, in der
      // Reihenfolge seiner Kennung. Was vor dieser Migration im Verlauf
      // geaendert worden waere, kann die Kette nicht zeigen: sie beginnt hier.
      db.exec(`CREATE TABLE IF NOT EXISTS lab_history_chain (
        history_id INTEGER PRIMARY KEY,
        hash       TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS lab_timestamps (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        history_id INTEGER NOT NULL,
        hash       TEXT NOT NULL,
        tsa        TEXT NOT NULL,
        requested  TEXT NOT NULL,
        gen_time   TEXT NOT NULL,
        serial     TEXT NOT NULL,
        token      BLOB NOT NULL
      )`);
      _ketteUebernehmen(db);
    }
  },
  {
    version: 98,
    description: 'Restfeuchte der Kleie getrennt von der der Pellets',
    fn(db) {
      // Kleie kommt feuchter an als Pellets. Mit einer Zahl fuer beide war das
      // Wasser jedes Ansatzes um den Unterschied zu hoch. Leer heisst: wie die
      // Pellets (residual_pct), also aendert sich nichts, bis jemand misst.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('inventory') WHERE name='residual_bran_pct'")
        .get().c;
      if (!has) db.exec('ALTER TABLE inventory ADD COLUMN residual_bran_pct REAL');
    }
  },
  {
    version: 99,
    description: 'Wasser: tatsaechlich zugegeben, vorgeschlagen, und wie viel zurueckgehalten wird',
    fn(db) {
      const col = (t, c) => db.prepare('SELECT COUNT(*) AS c FROM pragma_table_info(?) WHERE name=?').get(t, c).c > 0;
      // Was am Hahn wirklich hineinging. Zusammen mit der gemessenen Feuchte
      // sagt es, wie weit die Rechnung daneben lag (siehe waterFactorOf).
      if (!col('substrate_batches', 'actual_water_l'))
        db.exec('ALTER TABLE substrate_batches ADD COLUMN actual_water_l REAL');
      // Was der Ansatz zum Zugeben vorschlug, nach Lernfaktor und Rueckhalt.
      if (!col('substrate_batches', 'water_now_l'))
        db.exec('ALTER TABLE substrate_batches ADD COLUMN water_now_l REAL');
      // Anteil, der erst nach dem Messen zugegeben wird. Leer = Vorgabe.
      if (!col('inventory', 'water_holdback_pct')) db.exec('ALTER TABLE inventory ADD COLUMN water_holdback_pct REAL');
    }
  },
  {
    version: 100,
    description: 'Spritzenbestand je Art an Billbee: SKU und was zuletzt gemeldet wurde',
    fn(db) {
      // Eine Zeile je Art, die eine Billbee-SKU hat. pushed_count ist die
      // Laborzahl, die Billbee zuletzt angenommen hat: nur wenn die heutige davon
      // abweicht, geht etwas hinaus. Leer heisst "noch nie gemeldet".
      db.exec(`CREATE TABLE IF NOT EXISTS syringe_stock_sku (
        strain_id     INTEGER PRIMARY KEY REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        sku           TEXT NOT NULL UNIQUE,
        pushed_count  INTEGER,
        pushed_at     TEXT,
        billbee_stock REAL,
        last_error    TEXT,
        last_try      TEXT
      )`);
    }
  },
  {
    version: 101,
    description: 'Packliste: Gepackt und Hergestellt als eigene Marken der App, mit wer und wann',
    fn(db) {
      // Billbee's own state cannot say "packed": its rules buy the label and set
      // "Versendet" before anybody has packed the parcel. So the packing board
      // keeps its own marks, keyed on the channel's order id so they survive any
      // rebuild of the order row. Nothing here is ever written back to Billbee.
      db.exec(`CREATE TABLE IF NOT EXISTS order_marks (
        channel          TEXT NOT NULL,
        channel_order_id TEXT NOT NULL,
        kind             TEXT NOT NULL CHECK (kind IN ('packed', 'made')),
        marked_by        TEXT,
        marked_at        TEXT NOT NULL,
        PRIMARY KEY (channel, channel_order_id, kind)
      )`);
      // When the marks began. An order whose label was bought before this was
      // packed without anyone being able to tap it, so the board counts it as
      // done instead of listing a month of history as "heute packen".
      db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run(
        'order_marks_since',
        new Date().toISOString()
      );
    }
  },
  {
    version: 102,
    description: 'Spritzen in 10, 20 und 50 ml: Groesse je Spritze, SKU je Art und Groesse',
    fn(db) {
      // Bis hierher gab es nur eine Spritze, und die war 10 ml: so heissen die
      // Billbee-Artikel (LC10-…), und so ist jede vorhandene Spritze gemeint.
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('cultures') WHERE name='ml'").get();
      if (!has.c) db.exec('ALTER TABLE cultures ADD COLUMN ml INTEGER');
      db.exec("UPDATE cultures SET ml = 10 WHERE type = 'SY' AND ml IS NULL");
      // Eine 50-ml-Spritze ist im Shop ein anderer Artikel als eine 10er. Also
      // ist die SKU je Art und Groesse; die vorhandenen gehoeren zu 10 ml.
      db.exec(`CREATE TABLE syringe_stock_sku_neu (
        strain_id     INTEGER NOT NULL REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        ml            INTEGER NOT NULL DEFAULT 10,
        sku           TEXT NOT NULL UNIQUE,
        pushed_count  INTEGER,
        pushed_at     TEXT,
        billbee_stock REAL,
        last_error    TEXT,
        last_try      TEXT,
        PRIMARY KEY (strain_id, ml)
      )`);
      db.exec(`INSERT INTO syringe_stock_sku_neu(strain_id, ml, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try)
               SELECT strain_id, 10, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try FROM syringe_stock_sku`);
      db.exec('DROP TABLE syringe_stock_sku');
      db.exec('ALTER TABLE syringe_stock_sku_neu RENAME TO syringe_stock_sku');
    }
  },
  {
    version: 103,
    description: 'Petrischalen an Billbee: SKU je Art und Kulturtyp, nicht nur je Spritzengroesse',
    fn(db) {
      // Petrischalen werden verkauft wie Spritzen und bekommen ihren Bestand
      // ebenso aus dem Labor. Eine Petrischale hat keine Groesse, also traegt
      // ihre Zeile ml 0; die vorhandenen Zeilen sind alle Spritzen.
      db.exec(`CREATE TABLE syringe_stock_sku_neu (
        strain_id     INTEGER NOT NULL REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        type          TEXT NOT NULL DEFAULT 'SY' CHECK (type IN ('SY', 'PD')),
        ml            INTEGER NOT NULL DEFAULT 10,
        sku           TEXT NOT NULL UNIQUE,
        pushed_count  INTEGER,
        pushed_at     TEXT,
        billbee_stock REAL,
        last_error    TEXT,
        last_try      TEXT,
        PRIMARY KEY (strain_id, type, ml)
      )`);
      db.exec(`INSERT INTO syringe_stock_sku_neu(strain_id, type, ml, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try)
               SELECT strain_id, 'SY', ml, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try FROM syringe_stock_sku`);
      db.exec('DROP TABLE syringe_stock_sku');
      db.exec('ALTER TABLE syringe_stock_sku_neu RENAME TO syringe_stock_sku');
    }
  },
  {
    version: 104,
    description: 'Blockbuch: gute Bloecke markieren und Notizen je Block, mit Herkunft zum Zeitpunkt',
    fn(db) {
      // Ein Block, den jemand für gut befunden oder kommentiert hat. lineage ist
      // die Herkunft so, wie sie beim Markieren war (Ansatz, Feuchte, Körnerbrut),
      // als JSON: eine Charge kann später gelöscht werden, und dann wäre ohne sie
      // nicht mehr zu sagen, woraus der gute Block gemacht war.
      db.exec(`CREATE TABLE IF NOT EXISTS block_notes (
        bag_id    TEXT PRIMARY KEY,
        batch_id  TEXT NOT NULL,
        good      INTEGER NOT NULL DEFAULT 0,
        good_at   TEXT,
        good_by   TEXT,
        lineage   TEXT NOT NULL DEFAULT '{}',
        created   TEXT NOT NULL
      )`);
      // Notizen zu einem Block, beliebig viele. flush ist gesetzt, wenn die Notiz
      // beim Ernten geschrieben wurde, sonst leer.
      db.exec(`CREATE TABLE IF NOT EXISTS block_comments (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        bag_id     TEXT NOT NULL REFERENCES block_notes(bag_id) ON DELETE CASCADE,
        text       TEXT NOT NULL,
        flush      INTEGER,
        created    TEXT NOT NULL,
        created_by TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_block_comments_bag ON block_comments(bag_id, created)');
    }
  },
  {
    version: 105,
    description: 'Koernerbrut an Billbee: SKU je Art und Beutelgroesse',
    fn(db) {
      // Bewachsene Koernerbrut wird verkauft wie Spritzen, je Art und Beutel-
      // groesse ein Artikel. Ihre Zeile traegt den Typ 'GS' und in ml die
      // Beutelgroesse in kg; die Spalte heisst nach dem ersten Artikel, der sie
      // brauchte, und ist der Schluessel, keine Einheit.
      db.exec(`CREATE TABLE syringe_stock_sku_neu (
        strain_id     INTEGER NOT NULL REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        type          TEXT NOT NULL DEFAULT 'SY' CHECK (type IN ('SY', 'PD', 'GS')),
        ml            INTEGER NOT NULL DEFAULT 10,
        sku           TEXT NOT NULL UNIQUE,
        pushed_count  INTEGER,
        pushed_at     TEXT,
        billbee_stock REAL,
        last_error    TEXT,
        last_try      TEXT,
        PRIMARY KEY (strain_id, type, ml)
      )`);
      db.exec(`INSERT INTO syringe_stock_sku_neu(strain_id, type, ml, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try)
               SELECT strain_id, type, ml, sku, pushed_count, pushed_at, billbee_stock, last_error, last_try FROM syringe_stock_sku`);
      db.exec('DROP TABLE syringe_stock_sku');
      db.exec('ALTER TABLE syringe_stock_sku_neu RENAME TO syringe_stock_sku');
    }
  },
  {
    version: 106,
    description: 'Verkaufsbestand: Soll je Artikel',
    fn(db) {
      // Wie viele von einem Artikel immer da sein sollen. NULL heisst: kein
      // Soll, der Artikel wird auf Bestellung gemacht. Es haengt an der Zeile
      // mit der SKU, weil nur ein Artikel, den ein Shop verkauft, eins braucht.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('syringe_stock_sku') WHERE name = 'soll'")
        .get();
      if (!has.c) db.exec('ALTER TABLE syringe_stock_sku ADD COLUMN soll INTEGER');
    }
  },
  {
    version: 107,
    description: 'Nachproduzieren: gemeldete Bestellungen je Artikel merken',
    fn(db) {
      // Wie viel bestellt war, als zuletzt "bestellt, aber nicht da" gemeldet
      // wurde. Damit meldet sich jede neue Bestellung einmal, und nicht jeder
      // Lauf dieselbe noch einmal (saleAlerts).
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('syringe_stock_sku') WHERE name = 'alert_ordered'")
        .get();
      if (!has.c) db.exec('ALTER TABLE syringe_stock_sku ADD COLUMN alert_ordered INTEGER');
    }
  },
  {
    version: 108,
    description: 'Laborbestand je Sorte: das Soll der Petrischale ist die Untergrenze der Sorte',
    fn(db) {
      // Eine Zahl je Feld. Fuer Petrischalen gab es zwei: min_pd an der Sorte
      // (Laborvorrat) und soll an der SKU-Zeile (Shop). Die groessere bleibt,
      // an der Sorte, wo sie auch ohne SKU gilt.
      db.exec(`UPDATE mushroom_strains
                  SET min_pd = (SELECT MAX(COALESCE(mushroom_strains.min_pd, 0), s.soll)
                                  FROM syringe_stock_sku s
                                 WHERE s.strain_id = mushroom_strains.id AND s.type = 'PD' AND s.soll IS NOT NULL)
                WHERE id IN (SELECT strain_id FROM syringe_stock_sku WHERE type = 'PD' AND soll IS NOT NULL)`);
      db.exec("UPDATE syringe_stock_sku SET soll = NULL WHERE type = 'PD'");
    }
  },
  {
    version: 109,
    description: 'Gedruckte Etiketten: je Kennung, wann, damit ein nicht gespeichertes am selben Tag auffaellt',
    fn(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS printed_labels (
                 label_id   TEXT PRIMARY KEY,
                 printed_at TEXT NOT NULL,
                 checked    INTEGER NOT NULL DEFAULT 0
               )`);
    }
  },
  {
    version: 110,
    description: 'Impfduebel: wie viele Duebel ein Beutel hat, fuers Etikett',
    fn(db) {
      const has = db.prepare("SELECT COUNT(*) as c FROM pragma_table_info('cultures') WHERE name='stueck'").get();
      if (!has.c) db.exec('ALTER TABLE cultures ADD COLUMN stueck INTEGER');
    }
  },
  {
    version: 111,
    description: 'Calciumcarbonat als Rohstoff im Ansatz, Sterilisierzeit je Ansatz, pH je Charge',
    fn(db) {
      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };
      // Calciumcarbonat geht wie Gips obendrauf auf die Trockenmischung und vom
      // Lager ab — also braucht es einen Bestand, sonst verlassen Kilos das Haus,
      // ohne dass es jemand verbucht.
      addCol('inventory', 'stock_calcium', 'REAL DEFAULT 0');
      addCol('inventory', 'thresh_calcium', 'REAL DEFAULT 0');
      addCol('substrate_batches', 'calcium_pct', 'REAL DEFAULT 0');
      addCol('substrate_batches', 'calcium_kg', 'REAL DEFAULT 0');
      // NULL heisst: nicht eingetragen. 0 Minuten waere eine Aussage.
      addCol('substrate_batches', 'steri_min', 'REAL');
      // Gemessen beim Beimpfen. Zusammen mit steri_min des Ansatzes zeigt es, wie
      // die Sterilisierzeit den pH verschiebt. NULL heisst: nicht gemessen.
      addCol('batches', 'ph', 'REAL');
    }
  },
  {
    version: 112,
    description: 'Regal: fertige Ware als gezaehlte Artikel, mit Etikett und Verlauf',
    fn(db) {
      // Was fertig im Regal steht und verkauft wird, zaehlt das Team als eine Zahl
      // je Artikel: kein Beutel hat ein eigenes Etikett, das Regalfach hat eins.
      // Welche Artikel es gibt, legt das Team in der App an; der Code kennt keinen.
      db.exec(`CREATE TABLE IF NOT EXISTS shelf_items (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT NOT NULL,
        stock      INTEGER NOT NULL DEFAULT 0,
        active     INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        -- Bei diesem Stand oder darunter geht ein Alarm raus: nachproduzieren.
        -- low_alerted merkt, dass er draussen ist, bis der Stand wieder drueber liegt.
        min_stock   INTEGER NOT NULL DEFAULT 10,
        low_alerted INTEGER NOT NULL DEFAULT 0,
        created    TEXT NOT NULL,
        updated    TEXT NOT NULL
      )`);
      // Jede Bewegung eine Zeile: rein (+), raus (-), gezaehlt (der Unterschied
      // zum alten Stand), bestellt (order, ref = Bestellnummer). running ist der
      // Stand danach, damit der Verlauf ihn zeigen kann, ohne nachzurechnen.
      // undone markiert, was zurueckgenommen ist.
      db.exec(`CREATE TABLE IF NOT EXISTS shelf_log (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        time     TEXT NOT NULL,
        item_id  INTEGER NOT NULL REFERENCES shelf_items(id) ON DELETE CASCADE,
        kind     TEXT NOT NULL,
        delta    INTEGER NOT NULL,
        running  INTEGER NOT NULL,
        undone   INTEGER NOT NULL DEFAULT 0,
        ref      TEXT,
        user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_shelf_log_item ON shelf_log(item_id, id)');
      // Welche Shop-SKU aus welchem Fach geht, und wie viele Beutel ein Stueck
      // davon sind (ein 3er-Pack nimmt drei). Kommt eine Bestellung mit dieser
      // SKU in den Bestellungen-Hub (Billbee), geht der Bestand runter.
      db.exec(`CREATE TABLE IF NOT EXISTS shelf_item_skus (
        sku      TEXT PRIMARY KEY COLLATE NOCASE,
        item_id  INTEGER NOT NULL REFERENCES shelf_items(id) ON DELETE CASCADE,
        per_unit INTEGER NOT NULL DEFAULT 1,
        created  TEXT NOT NULL
      )`);
      // Was je Bestellung und SKU schon abgebucht ist. Bestellzeilen bekommen bei
      // jedem Abgleich neue ids, die Bestellung nicht; daher dieser Schluessel.
      // Gebucht wird nur der Unterschied: ein Abgleich, der dasselbe noch einmal
      // bringt, bucht nichts, eine Stornierung bucht zurueck.
      db.exec(`CREATE TABLE IF NOT EXISTS shelf_order_booked (
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        sku      TEXT NOT NULL COLLATE NOCASE,
        item_id  INTEGER NOT NULL REFERENCES shelf_items(id) ON DELETE CASCADE,
        qty      INTEGER NOT NULL,
        PRIMARY KEY (order_id, sku)
      )`);
    }
  },
  {
    version: 113,
    description: 'Glocke: Meldungen als erledigt wegnehmen, mit Rueckgaengig',
    fn(db) {
      // Erledigt heisst: aus der Glocke weg. Die Zeile bleibt, damit Rueckgaengig
      // sie zurueckholen kann; als gelesen faellt sie nach 30 Tagen der Reinigung zu.
      const has = db
        .prepare("SELECT COUNT(*) as c FROM pragma_table_info('notifications') WHERE name='dismissed'")
        .get();
      if (!has.c) db.exec('ALTER TABLE notifications ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
      // Nachproduzieren-Meldungen zu Faechern, die schon wieder ueber dem Alarm
      // liegen: die gingen bisher nie weg. Ab jetzt raeumt shelfLowAlerts sie selbst.
      db.exec(`UPDATE notifications SET dismissed = 1, read = 1
                WHERE type = 'shelf_low' AND link_type = 'shelf'
                  AND link_id NOT IN (SELECT CAST(id AS TEXT) FROM shelf_items
                                       WHERE active = 1 AND stock <= min_stock)`);
    }
  },
  {
    version: 114,
    description: 'Forschung: Proben mit Rezept und ihre Weitergabe an Partner',
    fn(db) {
      // Eine Probe ist, was aus dem Labor an einen Partner geht oder dafuer
      // gemacht wird: eine Fluessigkultur, eine Aerial-Wanne, etwas anderes.
      // Ihr Code steht auf dem Etikett; ihre Nummer im Barcode steht in
      // barcodes (Typ 'sample'). Entfernt, nicht geloescht, wie ein Gefaess.
      db.exec(`CREATE TABLE IF NOT EXISTS research_samples (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        code          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        kind          TEXT NOT NULL,
        title         TEXT NOT NULL DEFAULT '',
        made          TEXT NOT NULL,
        species       TEXT NOT NULL DEFAULT '',
        parent_id     INTEGER REFERENCES research_samples(id),
        source        TEXT NOT NULL DEFAULT '',
        experiment_id INTEGER REFERENCES experiments(id),
        recipe        TEXT NOT NULL DEFAULT '[]',
        conditions    TEXT NOT NULL DEFAULT '',
        notes         TEXT NOT NULL DEFAULT '',
        created       TEXT NOT NULL,
        removed_at    TEXT,
        removed_by    INTEGER
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_research_samples_parent ON research_samples(parent_id)');
      // Wer was wann bekommen hat, wofuer, und was zurueckkam.
      db.exec(`CREATE TABLE IF NOT EXISTS research_handoffs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        sample_id   INTEGER NOT NULL REFERENCES research_samples(id),
        partner     TEXT NOT NULL,
        given       TEXT NOT NULL,
        amount      TEXT NOT NULL DEFAULT '',
        purpose     TEXT NOT NULL DEFAULT '',
        result      TEXT NOT NULL DEFAULT '',
        result_date TEXT,
        removed_at  TEXT,
        removed_by  INTEGER
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_research_handoffs_sample ON research_handoffs(sample_id)');
    }
  },
  {
    version: 115,
    description: 'Laborfach: Etikett und Alarm je Art und Gefaess (Petri, FK, Spritze, Koernerbrut)',
    fn(db) {
      // Ein Fach im Labor ist eine Art in einem Gefaess: Shiitake-Petrischalen,
      // Austernpilz-Spritzen 10 ml, Koernerbrut 3 kg. Es hat ein Etikett (Barcode
      // Typ 'labfach') und einen Alarm. Gezaehlt wird es nicht hier: der Bestand
      // sind die Schalen, Spritzen und Beutel selbst, wie bisher.
      // min_stock gilt nur, wo die Art oder die Shop-SKU kein Soll fuehren
      // (labFachSoll); low_alerted wie bei shelf_items.
      db.exec(`CREATE TABLE IF NOT EXISTS lab_fach (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        strain_id   INTEGER NOT NULL REFERENCES mushroom_strains(id) ON DELETE CASCADE,
        slot        TEXT NOT NULL,
        min_stock   INTEGER,
        low_alerted INTEGER NOT NULL DEFAULT 0,
        created     TEXT NOT NULL,
        UNIQUE(strain_id, slot)
      )`);
    }
  },
  {
    version: 116,
    description: 'Regal: Koernerbrut nimmt beim Beimpfen ihre Beutel aus dem Regal',
    fn(db) {
      // Sterile Beutel im Regal gehen in den Versand und werden beimpft, es sind
      // dieselben. Ein Regal-Artikel kann darum fuer eine Beutelgroesse Koernerbrut
      // stehen (spawn_kg); eine Charge in dieser Groesse nimmt ihre Beutel dann aus
      // ihm. spawn_linked ist, seit wann: aeltere Chargen nimmt es nicht nachtraeglich.
      const col = (t, c) => db.prepare(`SELECT COUNT(*) AS c FROM pragma_table_info('${t}') WHERE name=?`).get(c).c;
      if (!col('shelf_items', 'spawn_kg')) db.exec('ALTER TABLE shelf_items ADD COLUMN spawn_kg REAL');
      if (!col('shelf_items', 'spawn_linked')) db.exec('ALTER TABLE shelf_items ADD COLUMN spawn_linked TEXT');
      // Wann die Charge angelegt wurde, wenn sie aus dem Regal nimmt; leer bei
      // Bestand aus der Inventur und bei allem von vorher.
      if (!col('batches', 'shelf_draw')) db.exec('ALTER TABLE batches ADD COLUMN shelf_draw TEXT');
      // Was je Charge und Beutelgroesse schon abgebucht ist, und aus welchem
      // Artikel. Ohne Fremdschluessel auf batches: ist die Charge geloescht,
      // bleibt die Zeile, bis der Abgleich die Beutel zurueckgelegt hat.
      db.exec(`CREATE TABLE IF NOT EXISTS shelf_spawn_booked (
        batch_id TEXT NOT NULL,
        kg       REAL NOT NULL,
        item_id  INTEGER NOT NULL REFERENCES shelf_items(id) ON DELETE CASCADE,
        qty      INTEGER NOT NULL,
        PRIMARY KEY (batch_id, kg)
      )`);
    }
  },
  {
    version: 117,
    description: 'Regal-Etikett: Bild, Band und Etikett-Text je Artikel',
    fn(db) {
      // Das Etikett am Regalfach hat oben ein schwarzes Band mit einem Bild und
      // einem Wort (ALL-IN-ONE, WEIZEN, GLÄSER) und darunter den Text, auf den es
      // ankommt (Hartholz, 1 kg, VOLL). Was wo steht, legt das Team am Artikel
      // fest; der Code kennt nur die Bilder. Leer heisst: kein Bild, kein Band,
      // und der Etikett-Text ist der Name.
      const cols = new Set(
        db
          .prepare("SELECT name FROM pragma_table_info('shelf_items')")
          .all()
          .map((r) => r.name)
      );
      if (!cols.has('bild')) db.exec('ALTER TABLE shelf_items ADD COLUMN bild TEXT');
      if (!cols.has('band')) db.exec('ALTER TABLE shelf_items ADD COLUMN band TEXT');
      if (!cols.has('etikett')) db.exec('ALTER TABLE shelf_items ADD COLUMN etikett TEXT');
    }
  },
  {
    version: 118,
    description: 'Wiederkehrende Aufgabe: auch monatlich, am Tag des Ankers',
    fn(db) {
      // "Koernerbrut zaehlen" faellt einmal im Monat an, am 1. Alle N Wochen
      // trifft das nicht: vier Wochen wandern durch den Monat. monthly = 1
      // heisst: jeden Monat am Tag des Ankers (am 31. im Februar am letzten).
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('recurring_task') WHERE name = 'monthly'")
        .get();
      if (!has.c) db.exec('ALTER TABLE recurring_task ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0');
    }
  },
  {
    version: 119,
    description: 'Regal: Zaehlen zieht ab, was fuer ungepackte Bestellungen noch im Fach liegt',
    fn(db) {
      // Beim Zaehlen liegen die Beutel offener Bestellungen noch im Fach. Die
      // Zahl des Artikels ist, was frei ist; gezaehlt wird, was im Regal steht.
      // held merkt, wie viele davon beim Zaehlen fuer Bestellungen lagen, damit
      // der Verlauf beide Zahlen zeigen kann. NULL bei allem von vorher.
      const has = db.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('shelf_log') WHERE name = 'held'").get();
      if (!has.c) db.exec('ALTER TABLE shelf_log ADD COLUMN held INTEGER');
    }
  },
  {
    version: 120,
    description: 'Packliste: gescannte Paketetiketten, damit ein Paket mit zwei Etiketten erst nach beiden gepackt ist',
    fn(db) {
      // Ein Scan des Etiketts auf dem fertigen Paket setzt "Gepackt". Hat eine
      // Bestellung zwei Pakete (zu schwer fuer eins), ist sie erst gepackt, wenn
      // beide Etiketten gescannt sind; bis dahin steht hier, welche schon da
      // waren. label ist die Paketnummer aus Billbee, nie der gescannte Text.
      db.exec(`CREATE TABLE IF NOT EXISTS order_label_scans (
        channel          TEXT NOT NULL,
        channel_order_id TEXT NOT NULL,
        label            TEXT NOT NULL,
        scanned_by       TEXT,
        scanned_at       TEXT NOT NULL,
        PRIMARY KEY (channel, channel_order_id, label)
      )`);
    }
  },
  {
    version: 121,
    description: 'Alte Etiketten: Kulturen samt Nummer, die ein Neustart der Daten geloescht hat',
    fn(db) {
      // Nach dem Neustart der Daten (resetOperationalData) gab es die Nummern
      // wieder neu, und ein altes Etikett am Glas hiess beim Scannen ein
      // fremder Beutel. Hier steht, was so ein Etikett war: der Scan erkennt
      // es, nimmt die Kultur wieder auf und druckt ein neues (altesEtikettAufnehmen).
      // Ihre Nummern vergibt nextBarcodeNumber nie wieder.
      db.exec(`CREATE TABLE IF NOT EXISTS alte_etiketten (
        barcode     INTEGER PRIMARY KEY,
        entity_id   TEXT NOT NULL,
        type        TEXT NOT NULL,
        strain_id   INTEGER,
        species     TEXT,
        strain_text TEXT,
        parent_id   TEXT,
        ml          INTEGER,
        created     TEXT,
        archived_at TEXT NOT NULL
      )`);
    }
  },
  {
    version: 122,
    description: 'Regalbretter: Ebenen und Art je Regal, Hoechstzeiten und Zeltgrenzen je Art',
    fn(db) {
      // Ein Regal hat Bretter (levels, 0 = nicht unterteilt) und traegt eine Art.
      // Ein Beutel steht auf einem Brett, wenn sein Platz "<Regal>:<Ebene>" ist;
      // zoneIdOfLocation liest den Teil vor dem Doppelpunkt schon heute als Regal.
      const has = (table, col) =>
        db.prepare(`SELECT COUNT(*) AS c FROM pragma_table_info('${table}') WHERE name = ?`).get(col).c > 0;
      if (!has('racks', 'levels')) db.exec('ALTER TABLE racks ADD COLUMN levels INTEGER NOT NULL DEFAULT 0');
      if (!has('racks', 'strain_id')) db.exec('ALTER TABLE racks ADD COLUMN strain_id INTEGER');
      // Je Art: wie lange ein Block hoechstens in der Inkubation steht, wie lange
      // Koernerbrut hoechstens steht, wie lange ein Block im Zelt bleibt, und wie
      // viele Bloecke das Zelt mindestens und hoechstens haben soll. NULL = aus.
      // limits_set: wann eine dieser Zahlen zuletzt geaendert wurde. Von da an
      // laeuft die Frist, bevor die App etwas von selbst ausbucht.
      for (const col of ['inc_max_days', 'grain_max_days', 'tent_max_days', 'tent_min', 'tent_max']) {
        if (!has('mushroom_strains', col)) db.exec(`ALTER TABLE mushroom_strains ADD COLUMN ${col} INTEGER`);
      }
      if (!has('mushroom_strains', 'limits_set')) db.exec('ALTER TABLE mushroom_strains ADD COLUMN limits_set TEXT');
      // "Noch da": wer einen Beutel nach seiner Hoechstzeit bestaetigt, verschiebt
      // die Frage um zwei Wochen.
      db.exec(`CREATE TABLE IF NOT EXISTS bag_still_there (
        bag_id       TEXT PRIMARY KEY,
        confirmed_at TEXT NOT NULL,
        user_id      INTEGER
      )`);
      // Was die App von selbst ausgebucht hat, bis jemand "Stimmt" oder "Noch da"
      // sagt. scan_log_id ist der REMOVE mit dem Grund "auto".
      db.exec(`CREATE TABLE IF NOT EXISTS auto_bookouts (
        scan_log_id INTEGER PRIMARY KEY,
        bag_id      TEXT NOT NULL,
        loc         TEXT,
        created     TEXT NOT NULL,
        resolved    TEXT,
        resolved_at TEXT,
        resolved_by INTEGER
      )`);
    }
  },
  {
    version: 123,
    description: 'Koernerbrut-Plan: geplante Bloecke pro Woche je Art',
    fn(db) {
      // Wie viele Bloecke einer Art pro Woche entstehen sollen. NULL heisst: die
      // App nimmt, was in den letzten acht Wochen tatsaechlich angelegt wurde.
      // Daraus und aus dem Online-Verkauf rechnet sie, wie viel Koernerbrut die
      // Art pro Woche braucht (grainPlan).
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('mushroom_strains') WHERE name = 'week_blocks'")
        .get().c;
      if (!has) db.exec('ALTER TABLE mushroom_strains ADD COLUMN week_blocks INTEGER');
    }
  },
  {
    version: 124,
    description: 'Sojaschalen als Rohstoff: im Ansatz, in gespeicherten Mischungen, in der Charge',
    fn(db) {
      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };
      // Sojaschalen sind wie Kleie ein Teil der Trockenmischung, nicht wie Gips
      // obendrauf: was nicht Kleie, Mais oder Soja ist, sind Pellets. Sie kommen
      // vom Lager wie jeder Rohstoff, also brauchen sie Bestand und Mindestmenge.
      addCol('inventory', 'stock_soyhull', 'REAL DEFAULT 0');
      addCol('inventory', 'thresh_soyhull', 'REAL DEFAULT 0');
      addCol('recipes', 'soyhull_pct', 'REAL DEFAULT 0');
      addCol('substrate_batches', 'soyhull_pct', 'REAL DEFAULT 0');
      addCol('substrate_batches', 'soyhull_kg', 'REAL DEFAULT 0');
      // Die Charge haelt fest, woraus ihre Beutel sind, wie bei Kleie und Mais.
      addCol('batches', 'sub_soyhull', 'REAL DEFAULT 0');
    }
  },
  {
    version: 125,
    description: 'Kulturen in der Forschung: seit wann eine Kultur dort steht',
    fn(db) {
      // Eine Kultur, die beim Scannen in die Forschung gelegt wird, steht im
      // Reiter Forschung. NULL heisst: nicht dort. Ein Zeitpunkt statt eines
      // Hakens, weil die Liste danach sortiert und ihn anzeigt.
      const has = db.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('cultures') WHERE name='research_at'").get();
      if (!has.c) db.exec('ALTER TABLE cultures ADD COLUMN research_at TEXT');
    }
  },
  {
    version: 126,
    description: 'Calciumhydroxid in Mischung und Ansatz, Calciumcarbonat in der Mischung, pH am Ansatz',
    fn(db) {
      const addCol = (table, col, decl) => {
        const has = db.prepare(`SELECT COUNT(*) as c FROM pragma_table_info('${table}') WHERE name='${col}'`).get();
        if (!has.c) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      };
      // Calciumhydroxid geht wie Gips und Calciumcarbonat obendrauf auf die
      // Trockenmischung. Am Ansatz steht, was wirklich hineinkam; an der Mischung,
      // was sie vorsieht.
      addCol('substrate_batches', 'hydroxide_pct', 'REAL DEFAULT 0');
      addCol('substrate_batches', 'hydroxide_kg', 'REAL DEFAULT 0');
      addCol('recipes', 'hydroxide_pct', 'REAL DEFAULT 0');
      // Eine gespeicherte Mischung kannte bisher kein Calciumcarbonat: wer sie
      // speicherte, verlor es und musste es bei jedem Ansatz neu eintippen.
      addCol('recipes', 'calcium_pct', 'REAL DEFAULT 0');
      // Gemessen am fertig gemischten Substrat. NULL heisst: nicht gemessen. Der
      // pH der Chargen (batches.ph) ist ein anderer: der wird beim Beimpfen
      // gemessen, nach dem Sterilisieren.
      addCol('substrate_batches', 'mix_ph', 'REAL');
    }
  },
  {
    version: 127,
    description: 'Mischungen speichern: per-user can_mix capability',
    fn(db) {
      // Wie can_ship und can_release: ein Admin gibt es einzelnen Leuten, ohne sie
      // zum Admin zu machen. Eine gespeicherte Mischung steht danach jedem zur
      // Auswahl, der ansetzt, deshalb nicht für jeden. Default 0: die Migration
      // selbst gibt niemandem etwas.
      const cols = db.prepare('PRAGMA table_info(users)').all();
      if (!cols.some((c) => c.name === 'can_mix')) {
        db.exec('ALTER TABLE users ADD COLUMN can_mix INTEGER DEFAULT 0');
      }
    }
  },
  {
    version: 128,
    description: 'Substrat-Ansatz: client_uuid, damit dieselbe Anfrage nur einen Ansatz anlegt',
    fn(db) {
      // Bis createSubstrateBatch eine freie Kennung nahm, wies die vergebene sub_id
      // eine zweimal geschickte Anfrage ab. Jetzt trägt die Anfrage eine eigene
      // Kennung, wie ein Scan; NULL bei allem, was vorher angelegt wurde.
      const cols = db.prepare('PRAGMA table_info(substrate_batches)').all();
      if (!cols.some((c) => c.name === 'client_uuid')) {
        db.exec('ALTER TABLE substrate_batches ADD COLUMN client_uuid TEXT');
      }
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_substrate_batches_client_uuid ON substrate_batches(client_uuid) WHERE client_uuid IS NOT NULL'
      );
    }
  },
  {
    version: 129,
    description: 'Charge pruefen: ein kontaminierter Beutel schickt jemanden zu den anderen seiner Charge',
    fn(db) {
      // Eine Zeile je Anlass: offen, bis jemand die uebrigen Beutel der Charge
      // angesehen hat (checked_at). reports zaehlt die Meldungen, die waehrend
      // der offenen Pruefung dazukamen. how: 'checked' (von Hand) oder 'empty'
      // (kein Beutel der Charge mehr da, nichts mehr anzusehen).
      db.exec(`CREATE TABLE IF NOT EXISTS batch_checks (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id    TEXT NOT NULL,
        opened_at   TEXT NOT NULL,
        opened_by   INTEGER,
        reports     INTEGER NOT NULL DEFAULT 1,
        last_report TEXT NOT NULL,
        checked_at  TEXT,
        checked_by  INTEGER,
        how         TEXT
      )`);
      // Je Charge hoechstens eine offene Pruefung.
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_batch_checks_open ON batch_checks(batch_id) WHERE checked_at IS NULL'
      );
    }
  },
  {
    version: 130,
    description: 'Wix: die Zugangsdaten gehen, seit es den Kanal nicht mehr gibt',
    // Löscht die eine Zeile mit Absicht; ohne diese Angabe hielt der Preflight
    // das für verlorene Daten und ließ das Deploy nicht durch.
    loescht: ['sales_channel_config'],
    fn(db) {
      // Mit dem Wix-Kanal ist auch seine Karte in den Einstellungen weg, und mit
      // ihr der einzige Weg, den API-Key wieder zu leeren. Die Zeile hielte ihn
      // sonst fuer immer, ohne dass ihn noch etwas liest. Nur diese eine Zeile:
      // Bestellungen mit channel 'wix', ihre Positionen und Markierungen sind
      // Geschichte und bleiben, wie sie sind.
      //
      // secure_delete wie in v92, damit der Key nicht in den freien Seiten der
      // Datei liegen bleibt; openDb leert danach das WAL.
      db.exec('PRAGMA secure_delete = ON');
      const weg = db.prepare("DELETE FROM sales_channel_config WHERE channel = 'wix'").run().changes;
      db.exec('PRAGMA secure_delete = OFF');
      if (weg) _walLeeren = true;
    }
  },
  {
    version: 131,
    description: 'Pilzsorte: lateinischer Name fuer das Beutel-Etikett',
    fn(db) {
      // Der wissenschaftliche Name der Art. Er steht auf dem Beutel-Etikett
      // zwischen dem englischen Namen und dem Stamm. Leer heisst: nicht
      // eingetragen, das Etikett laesst ihn weg. Die Namen kommen ueber die
      // Pilzsorten-Seite, nicht aus dem Code.
      const has = db
        .prepare("SELECT COUNT(*) AS c FROM pragma_table_info('mushroom_strains') WHERE name = 'latin'")
        .get().c;
      if (!has) db.exec("ALTER TABLE mushroom_strains ADD COLUMN latin TEXT DEFAULT ''");
    }
  },
  {
    // 131 ist im Zweig für die lateinischen Namen der Pilzsorten vergeben.
    version: 132,
    description: 'Chargen: wer sie angelegt (beimpft) hat',
    fn(db) {
      // Die Benutzer-ID aus der Sitzung beim Anlegen. Ältere Chargen wissen es
      // nicht und bleiben NULL; ihr Etikett lässt die Ecke leer.
      const spalten = db.prepare('PRAGMA table_info(batches)').all();
      if (!spalten.some((s) => s.name === 'created_by')) {
        db.exec('ALTER TABLE batches ADD COLUMN created_by INTEGER');
      }
    }
  },
  {
    version: 133,
    description: 'Spritzen: angebrochen (Rest in ml), von gepackten Bestellungen ausgebucht',
    fn(db) {
      // rest_ml: was in einer angebrochenen Spritze noch ist. NULL heisst voll.
      // Aus einer 50er wird auf Bestellung eine 10er gefuellt; die 50er steht
      // dann mit 40 da (syncSyringeOrders).
      const spalten = db.prepare('PRAGMA table_info(cultures)').all();
      if (!spalten.some((s) => s.name === 'rest_ml')) db.exec('ALTER TABLE cultures ADD COLUMN rest_ml INTEGER');
      // Was eine gepackte Bestellung aus dem Labor genommen hat, damit
      // "Gepackt" zuruecknehmen es zuruecklegt. Eine Zeile ohne Kultur heisst:
      // erledigt, nichts zu buchen.
      db.exec(`CREATE TABLE IF NOT EXISTS syringe_order_booked (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        culture_id TEXT,
        ml INTEGER NOT NULL DEFAULT 0,
        whole INTEGER NOT NULL DEFAULT 0,
        prev_status TEXT,
        booked_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_syringe_order_booked_order ON syringe_order_booked(order_id)');
      // Was schon gepackt, verschickt oder storniert ist, bucht nichts mehr:
      // das hat jemand von Hand ausgebucht oder nie.
      db.prepare(
        `INSERT INTO syringe_order_booked(order_id, booked_at)
         SELECT o.id, ? FROM orders o
          WHERE o.status <> 'new'
             OR EXISTS (SELECT 1 FROM order_marks m
                         WHERE m.channel = o.channel AND m.channel_order_id = o.channel_order_id
                           AND m.kind = 'packed')`
      ).run(new Date().toISOString());
    }
  },
  {
    version: 134,
    description: 'Regal: was je SKU zuletzt an Billbee gemeldet wurde',
    fn(db) {
      // Wie bei den Spritzen (syringe_stock_sku): die Zahl, die Billbee zuletzt
      // angenommen hat, was Billbee danach als frei nannte, und der letzte Fehler.
      const spalten = db.prepare('PRAGMA table_info(shelf_item_skus)').all();
      const neu = [
        ['pushed_count', 'INTEGER'],
        ['pushed_at', 'TEXT'],
        ['billbee_stock', 'REAL'],
        ['last_error', 'TEXT'],
        ['last_try', 'TEXT']
      ];
      for (const [name, typ] of neu) {
        if (!spalten.some((x) => x.name === name)) db.exec(`ALTER TABLE shelf_item_skus ADD COLUMN ${name} ${typ}`);
      }
    }
  }
];
// Setzt eine Migration, die Text aus der Datei holt; openDb leert dann das WAL,
// in dem die alten Seiten sonst noch stuenden.
let _walLeeren = false;

function runMigrations(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied TEXT NOT NULL, description TEXT)'
  );
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_version')
      .all()
      .map((r) => r.version)
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    try {
      // Migrations that drop/recreate tables with FK references need foreign_keys OFF
      // BEFORE the transaction (the pragma is a no-op inside a transaction).
      if (m.disableForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN');
      if (m.fn) m.fn(db);
      else db.exec(m.sql);
      db.prepare('INSERT INTO schema_version(version, applied, description) VALUES(?, ?, ?)').run(
        m.version,
        new Date().toISOString(),
        m.description || ''
      );
      db.exec('COMMIT');
      if (m.disableForeignKeys) db.exec('PRAGMA foreign_keys = ON');
      console.log(`  Migration v${m.version} applied: ${m.description || ''}`);
    } catch (e) {
      db.exec('ROLLBACK');
      if (m.disableForeignKeys) db.exec('PRAGMA foreign_keys = ON');
      // Tolerate "duplicate column" errors — column may already exist from initial schema
      if (e.message && e.message.includes('duplicate column')) {
        db.exec('BEGIN');
        db.prepare('INSERT INTO schema_version(version, applied, description) VALUES(?, ?, ?)').run(
          m.version,
          new Date().toISOString(),
          m.description + ' (already exists)'
        );
        db.exec('COMMIT');
        console.log(`  Migration v${m.version} skipped (already applied): ${m.description || ''}`);
      } else {
        throw new Error(`Migration v${m.version} failed: ${e.message}`);
      }
    }
  }
}

// ── Open / Init ──────────────────────────────────────────────
function backfillBarcodes(db) {
  const queries = [
    {
      type: 'bag',
      sql: "SELECT bag_id AS id FROM bags WHERE bag_id NOT IN (SELECT entity_id FROM barcodes WHERE entity_type='bag') ORDER BY bag_id"
    },
    {
      type: 'culture',
      sql: "SELECT id FROM cultures WHERE id NOT IN (SELECT entity_id FROM barcodes WHERE entity_type='culture') ORDER BY created, id"
    },
    {
      type: 'zone',
      sql: "SELECT id FROM zones WHERE id NOT IN (SELECT entity_id FROM barcodes WHERE entity_type='zone') ORDER BY sort_order, id"
    },
    {
      type: 'rack',
      sql: "SELECT id FROM racks WHERE id NOT IN (SELECT entity_id FROM barcodes WHERE entity_type='rack') ORDER BY zone_id, sort_order, id"
    }
  ];
  const now = new Date().toISOString();
  let count = 0;
  for (const q of queries) {
    const missing = db.prepare(q.sql).all();
    if (missing.length) {
      let num = nextBarcodeNumber(db);
      const ins = db.prepare('INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?,?,?,?)');
      for (const r of missing) {
        ins.run(num++, q.type, r.id, now);
        count++;
      }
    }
  }
  if (count) console.log(`[barcode-backfill] Assigned ${count} missing barcodes`);
}

function openDb(dbPath) {
  const db = new Database(dbPath);
  // Scheitert danach etwas, eine Migration etwa, geht der Griff wieder zu.
  // Unter Windows hielte er die Datei sonst gesperrt, bis der Prozess endet,
  // und nichts koennte sie mehr ersetzen oder zurueckholen; so lief beim
  // Zurueckspielen der Weg zum Stand davor ins Leere (swapRestoredDatabase).
  try {
    _dbEinrichten(db, dbPath);
  } catch (e) {
    try {
      db.close();
    } catch {
      /* der erste Fehler ist der, der etwas erklaert */
    }
    throw e;
  }
  return db;
}

function _dbEinrichten(db, dbPath) {
  // R-16: stash the path on the handle so backupDb() can stat the source DB
  // for its disk-space pre-flight without having to plumb it through every
  // caller. Non-enumerable so it doesn't show up in stringification.
  Object.defineProperty(db, '_mpDbPath', { value: dbPath, enumerable: false, writable: false });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA wal_autocheckpoint = 1000');
  db.exec(SCHEMA);
  runMigrations(db);
  if (_walLeeren) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    _walLeeren = false;
  }
  // Die Schutz-Trigger des Verlaufs jedes Mal neu: CREATE TRIGGER IF NOT EXISTS
  // prueft nur den Namen. Eine zurueckgespielte Datei mit gleichnamigen, aber
  // wirkungslosen Triggern behielte sonst ihre.
  db.exec(`DROP TRIGGER IF EXISTS lab_history_no_update;
    DROP TRIGGER IF EXISTS lab_history_no_delete;
    CREATE TRIGGER lab_history_no_update BEFORE UPDATE ON lab_history
    BEGIN
      SELECT RAISE(ABORT, 'lab_history is append-only');
    END;
    CREATE TRIGGER lab_history_no_delete BEFORE DELETE ON lab_history
    BEGIN
      SELECT RAISE(ABORT, 'lab_history is append-only');
    END;`);
  // Dasselbe fuer die Pruefkette und die Zeitstempel.
  db.exec(`DROP TRIGGER IF EXISTS lab_history_chain_no_update;
    DROP TRIGGER IF EXISTS lab_history_chain_no_delete;
    DROP TRIGGER IF EXISTS lab_timestamps_no_update;
    DROP TRIGGER IF EXISTS lab_timestamps_no_delete;
    CREATE TRIGGER lab_history_chain_no_update BEFORE UPDATE ON lab_history_chain
    BEGIN
      SELECT RAISE(ABORT, 'lab_history_chain is append-only');
    END;
    CREATE TRIGGER lab_history_chain_no_delete BEFORE DELETE ON lab_history_chain
    BEGIN
      SELECT RAISE(ABORT, 'lab_history_chain is append-only');
    END;
    CREATE TRIGGER lab_timestamps_no_update BEFORE UPDATE ON lab_timestamps
    BEGIN
      SELECT RAISE(ABORT, 'lab_timestamps is append-only');
    END;
    CREATE TRIGGER lab_timestamps_no_delete BEFORE DELETE ON lab_timestamps
    BEGIN
      SELECT RAISE(ABORT, 'lab_timestamps is append-only');
    END;`);
  // Eintraege, die eine aeltere Version ohne Glied ans Ende geschrieben hat,
  // bekommen ihre Glieder, mit einem Vermerk im Verlauf (_ketteNachtragen).
  // BEGIN IMMEDIATE holt die Schreibsperre zuerst und wartet dafuer, wie
  // busy_timeout es sagt; erst lesen und dann schreiben wollen scheiterte
  // sofort, wenn ein anderer Prozess gerade schreibt. Scheitert es trotzdem,
  // startet der Server, und der naechste Eintrag versucht es (_verlauf).
  try {
    if (_ketteOffen(db)) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const n = _ketteNachtragen(db);
        db.exec('COMMIT');
        if (n) console.log(`[lab-chain] Linked ${n} history entries written without the chain, and recorded that`);
      } catch (e) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* SQLite hat schon zurueckgenommen; der erste Fehler erklaert es */
        }
        throw e;
      }
    }
  } catch (e) {
    console.error('[lab-chain] Could not link history entries written without the chain: ' + e.message);
  }
  // Ensure singleton rows exist
  db.prepare(`INSERT OR IGNORE INTO inventory(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO caldav_config(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO duckdns_config(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO print_bridge_config(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO harvest_feed_config(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO mcp_config(id) VALUES(1)`).run();
  db.prepare(`INSERT OR IGNORE INTO camera_calibration(id) VALUES(1)`).run();
  // Backfill: assign numeric barcodes to any entities missing them
  backfillBarcodes(db);
}

// ── Barcode Registry ────────────────────────────────────────
// Nie eine Nummer, die schon auf einem Etikett stand: auch keine, deren Zeile
// ein Neustart der Daten geloescht hat. Vorher zaehlte nur MAX(barcodes), und
// nach dem Neustart im August 2026 bekam ein Beutel die Nummer einer Petrischale,
// die noch im Labor stand. barcode_floor merkt sich der Neustart; die Nummern
// der alten Etiketten zaehlen ohnehin mit.
function nextBarcodeNumber(db) {
  let n = 1000000;
  const row = db.prepare('SELECT MAX(barcode) as m FROM barcodes').get();
  if (row && row.m != null) n = Math.max(n, row.m + 1);
  const floor = db.prepare("SELECT value FROM meta WHERE key = 'barcode_floor'").get();
  if (floor && Number.isFinite(Number(floor.value))) n = Math.max(n, Number(floor.value));
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='alte_etiketten'").get()) {
    const alt = db.prepare('SELECT MAX(barcode) as m FROM alte_etiketten').get();
    if (alt && alt.m != null) n = Math.max(n, alt.m + 1);
  }
  return n;
}
function _barcodeFloorAnheben(db, n) {
  if (!Number.isFinite(n)) return;
  const floor = db.prepare("SELECT value FROM meta WHERE key = 'barcode_floor'").get();
  if (floor && Number(floor.value) >= n) return;
  db.prepare(
    "INSERT INTO meta(key,value) VALUES('barcode_floor', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(String(n));
}

function assignBarcode(db, entityType, entityId) {
  // Return existing barcode if already assigned
  const existing = db
    .prepare('SELECT barcode FROM barcodes WHERE entity_type=? AND entity_id=?')
    .get(entityType, entityId);
  if (existing) return existing.barcode;
  const num = nextBarcodeNumber(db);
  db.prepare('INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?,?,?,?)').run(
    num,
    entityType,
    entityId,
    new Date().toISOString()
  );
  return num;
}

function assignBarcodes(db, entityType, entityIds) {
  const result = {};
  const existing = db
    .prepare(
      'SELECT barcode, entity_id FROM barcodes WHERE entity_type=? AND entity_id IN (' +
        entityIds.map(() => '?').join(',') +
        ')'
    )
    .all(entityType, ...entityIds);
  for (const r of existing) result[r.entity_id] = r.barcode;
  const missing = entityIds.filter((id) => !(id in result));
  if (missing.length) {
    let num = nextBarcodeNumber(db);
    const ins = db.prepare('INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?,?,?,?)');
    const now = new Date().toISOString();
    for (const id of missing) {
      ins.run(num, entityType, id, now);
      result[id] = num++;
    }
  }
  return result;
}

function lookupBarcode(db, barcode) {
  return db.prepare('SELECT entity_type, entity_id FROM barcodes WHERE barcode=?').get(barcode) || null;
}

function getAllBarcodes(db) {
  return db.prepare('SELECT barcode, entity_type, entity_id FROM barcodes ORDER BY barcode').all();
}

// ── Regal: fertige Ware, gezaehlt je Artikel ─────────────────
// Ein Artikel ist ein Fach im Regal mit einer Zahl. Sein Etikett traegt eine
// Nummer aus derselben Barcode-Liste wie Beutel und Kulturen (Typ 'shelf'), so
// erkennt der Scanner es ohne eigenes Format. Fehler hier sind fuer die Person
// gedacht, die tippt: sie sagen, was nicht geht und was hilft.
const SHELF_NAME_MAX = 60;
const SHELF_STEP_MAX = 10000;

// Was noch im Fach liegt, aber verkauft ist: Bestellungen, die das Regal schon
// abgebucht hat und die auf der Packliste noch nicht "Gepackt" sind. Die Zahl
// des Artikels (stock) ist, was frei ist; frei plus das hier steht im Regal.
// Welche Bestellungen zaehlen, sagt die Packliste selbst (order-board.js): so
// lange sie eine zeigt (BOARD_WINDOW_DAYS), nicht storniert, keine Erstattung,
// nicht in einem der DROPPED_STATES. Wer "Gepackt" nicht tippen kann, weil die
// Packliste eine unbezahlte Bestellung nur zaehlt, erfaehrt das an onBoard.
// Eine Abfrage fuer alle Artikel; itemId engt sie auf einen ein.
// Gibt eine Map item_id -> [{ ref, orderDate, qty, onBoard }].
function _shelfHeld(db, itemId) {
  // Hier geladen, nicht oben: db.js wird auch allein geladen (siehe scanShippingLabel).
  const orderBoard = require('./order-board.js');
  const since = new Date(Date.now() - orderBoard.BOARD_WINDOW_DAYS * 86400000).toISOString();
  const rows = db
    .prepare(
      `SELECT b.item_id AS itemId, o.id AS orderId, o.channel_order_id AS coid, o.channel, o.status, o.raw_json AS rawJson,
              COALESCE(o.order_date, o.imported) AS orderDate, b.qty
         FROM shelf_order_booked b
         JOIN orders o ON o.id = b.order_id
        WHERE b.qty > 0 AND (? IS NULL OR b.item_id = ?)
          AND COALESCE(o.order_date, o.imported) >= ?
          AND NOT EXISTS (SELECT 1 FROM order_marks m
                           WHERE m.channel = o.channel AND m.channel_order_id = o.channel_order_id
                             AND m.kind = 'packed')
        ORDER BY o.order_date, o.id`
    )
    .all(itemId == null ? null : Number(itemId), itemId == null ? null : Number(itemId), since);
  const out = new Map();
  const byOrder = new Map();
  for (const r of rows) {
    let raw = {};
    try {
      raw = r.rawJson ? JSON.parse(r.rawJson) : {};
    } catch {
      raw = {};
    }
    const order = { channel: r.channel, status: r.status, raw, items: [{ qty: r.qty }] };
    if (!orderBoard.isLiveOrder(order)) continue;
    const key = r.itemId + ':' + r.orderId;
    let h = byOrder.get(key);
    if (!h) {
      h = {
        ref: String(raw.OrderNumber || r.coid),
        orderDate: r.orderDate || null,
        qty: 0,
        // Unbezahlt und ohne Etikett: die Packliste zeigt sie nicht, Gepackt
        // gibt es dort fuer sie noch nicht.
        onBoard: orderBoard.isPaid(order) || orderBoard.billbeeState(order) !== 'open'
      };
      byOrder.set(key, h);
      if (!out.has(r.itemId)) out.set(r.itemId, []);
      out.get(r.itemId).push(h);
    }
    h.qty += r.qty;
  }
  return out;
}

function _shelfRow(db, r, heldMap) {
  const bc = db.prepare("SELECT barcode FROM barcodes WHERE entity_type='shelf' AND entity_id=?").get(String(r.id));
  const skus = db
    .prepare('SELECT sku, per_unit AS perUnit FROM shelf_item_skus WHERE item_id=? ORDER BY sku COLLATE NOCASE')
    .all(r.id);
  const heldOrders = (heldMap || _shelfHeld(db, r.id)).get(r.id) || [];
  const held = heldOrders.reduce((s, o) => s + o.qty, 0);
  return {
    id: r.id,
    name: r.name,
    // Frei: was noch verkauft werden kann. Daran haengen Alarm und Liste.
    stock: r.stock,
    // Verkauft, aber noch nicht gepackt: liegt noch im Fach. Im Regal steht
    // stock + held.
    held,
    heldOrders,
    minStock: r.min_stock,
    active: r.active === 1,
    sortOrder: r.sort_order,
    barcode: bc ? bc.barcode : null,
    skus,
    // Fuer welche Beutelgroesse Koernerbrut dieser Artikel beim Beimpfen
    // abgibt, oder null.
    spawnKg: r.spawn_kg == null ? null : r.spawn_kg,
    bild: r.bild || '',
    band: r.band || '',
    etikett: r.etikett || '',
    updated: r.updated
  };
}

// Die Bilder, die ein Etikett im Band tragen kann. Gezeichnet werden sie in
// app.js (ETIKETT_BILDER), dieselben Namen.
const ETIKETT_BILDER = ['glas', 'glas-leer', 'petri', 'spritze', 'koernerbeutel', 'growkit', 'cvg', 'weizen', 'baum'];
// Das Band: hoechstens zwei Zeilen, je eine kurze; der Etikett-Text darunter.
function _shelfBand(v) {
  const zeilen = String(v == null ? '' : v)
    .split(/\r?\n/)
    .map((z) => z.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  if (zeilen.length > 2) throw new Error('Das Band hat höchstens zwei Zeilen.');
  if (zeilen.some((z) => z.length > 16)) throw new Error('Eine Zeile im Band hat höchstens 16 Zeichen.');
  return zeilen.join('\n');
}
function _shelfEtikett(v) {
  const t = String(v == null ? '' : v)
    .trim()
    .replace(/\s+/g, ' ');
  if (t.length > 40) throw new Error('Der Etikett-Text hat höchstens 40 Zeichen.');
  return t;
}

// Im Regal (frei + held) steht nie weniger als 0 Beutel: ein Fach kann nicht
// leerer als leer sein. Darunter faellt es, wenn eine Bestellung gepackt oder
// Koernerbrut beimpft wurde mit Beuteln, die nie eingebucht waren (gemacht,
// aber kein Add, kein Zaehlen). Die waren also da; das holt sie nach, so dass
// das Fach bei 0 steht und frei nur noch sagt, was offenen Bestellungen fehlt.
// Nur direkt nach syncShelfOrders: der Import setzt eine Bestellung sofort auf
// storniert, damit faellt sie aus held, ihre Beutel legt aber erst der Abgleich
// zurueck. Dazwischen hielte der Boden sie fuer weg, und der Abgleich legte sie
// ein zweites Mal ins Fach. Ohne eigene Transaktion: laeuft auch innerhalb
// einer fremden. itemId engt auf einen Artikel ein. ref: die Bestellung
// (orders.id), deren Gepackt das Fach hebt; _unfloorShelfStock nimmt genau
// diese Zeilen zurueck. Gibt die Zahl der Korrekturen zurueck.
function floorShelfStock(db, itemId, ref) {
  const one = itemId == null ? null : Number(itemId);
  const rows = db.prepare('SELECT id, stock FROM shelf_items WHERE stock < 0 AND (? IS NULL OR id = ?)').all(one, one);
  if (!rows.length) return 0;
  const heldMap = _shelfHeld(db, one);
  const now = new Date().toISOString();
  let moves = 0;
  for (const r of rows) {
    const held = (heldMap.get(r.id) || []).reduce((s, o) => s + o.qty, 0);
    if (r.stock + held >= 0) continue;
    const running = -held;
    db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?').run(running, now, r.id);
    db.prepare("INSERT INTO shelf_log(time, item_id, kind, delta, running, held, ref) VALUES(?,?,'floor',?,?,?,?)").run(
      now,
      r.id,
      running - r.stock,
      running,
      held,
      ref == null ? null : String(ref)
    );
    moves++;
  }
  if (moves) incrementDataVersion(db);
  return moves;
}

// Gepackt zurueckgenommen, meist weil vertippt: dann waren die Beutel nie weg,
// und der Boden, den dieses Packen gezogen hat, hatte keinen Grund. Er wird
// zurueckgebucht wie ein Rueckgaengig (undoShelfMove), sonst stuenden Beutel
// im Regal, die es nicht gibt. ref wie bei floorShelfStock. Ohne eigene
// Transaktion. Gibt die Zahl der zurueckgenommenen Zeilen zurueck.
function _unfloorShelfStock(db, ref) {
  const rows = db
    .prepare("SELECT id, item_id, delta FROM shelf_log WHERE kind='floor' AND undone=0 AND ref=? ORDER BY id")
    .all(String(ref));
  if (!rows.length) return 0;
  const now = new Date().toISOString();
  for (const r of rows) {
    const cur = db.prepare('SELECT stock FROM shelf_items WHERE id=?').get(r.item_id);
    const running = cur.stock - r.delta;
    db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?').run(running, now, r.item_id);
    db.prepare('UPDATE shelf_log SET undone=1 WHERE id=?').run(r.id);
    db.prepare(
      "INSERT INTO shelf_log(time, item_id, kind, delta, running, ref, undone) VALUES(?,?,'undo',?,?,?,1)"
    ).run(now, r.item_id, -r.delta, running, String(ref));
  }
  incrementDataVersion(db);
  return rows.length;
}

function listShelfItems(db) {
  const held = _shelfHeld(db);
  return db
    .prepare('SELECT * FROM shelf_items ORDER BY active DESC, sort_order, name COLLATE NOCASE, id')
    .all()
    .map((r) => _shelfRow(db, r, held));
}

function getShelfItem(db, id) {
  const r = db.prepare('SELECT * FROM shelf_items WHERE id=?').get(Number(id));
  return r ? _shelfRow(db, r) : null;
}

function _shelfName(name) {
  const n = String(name == null ? '' : name)
    .replace(/\s+/g, ' ')
    .trim();
  if (!n) throw new Error('Der Artikel braucht einen Namen.');
  if (n.length > SHELF_NAME_MAX)
    throw new Error('Der Name ist zu lang fürs Etikett. Höchstens ' + SHELF_NAME_MAX + ' Zeichen.');
  return n;
}

function _shelfNameFrei(db, name, exceptId) {
  const clash = db
    .prepare('SELECT id FROM shelf_items WHERE active=1 AND lower(name)=lower(?) AND id<>?')
    .get(name, exceptId || 0);
  if (clash) throw new Error('„' + name + '“ steht schon im Regal. Nimm den vorhandenen Artikel.');
}

function createShelfItem(db, name) {
  const n = _shelfName(name);
  _shelfNameFrei(db, n, 0);
  const now = new Date().toISOString();
  let id;
  _blockTx(db, () => {
    const max = db.prepare('SELECT MAX(sort_order) AS m FROM shelf_items').get().m;
    id = db
      .prepare('INSERT INTO shelf_items(name, stock, active, sort_order, created, updated) VALUES(?,0,1,?,?,?)')
      .run(n, (max == null ? 0 : max) + 1, now, now).lastInsertRowid;
    assignBarcode(db, 'shelf', String(id));
    incrementDataVersion(db);
  });
  return getShelfItem(db, id);
}

// Name aendern oder aus der Liste nehmen. Geloescht wird nicht: das Etikett
// haengt vielleicht noch, und ein Scan soll sagen koennen, was es war.
function updateShelfItem(db, id, patch) {
  const cur = db.prepare('SELECT * FROM shelf_items WHERE id=?').get(Number(id));
  if (!cur) throw new Error('Den Artikel gibt es nicht mehr. Lade die Seite neu.');
  const name = patch.name !== undefined ? _shelfName(patch.name) : cur.name;
  const active = patch.active !== undefined ? (patch.active ? 1 : 0) : cur.active;
  let min = cur.min_stock;
  if (patch.minStock !== undefined) {
    min = Number(patch.minStock);
    if (!Number.isInteger(min) || min < 0 || min > SHELF_STEP_MAX)
      throw new Error('Der Alarm-Stand ist eine ganze Zahl ab 0.');
  }
  let spawnKg = cur.spawn_kg;
  if (patch.spawnKg !== undefined) {
    if (patch.spawnKg === null || patch.spawnKg === '' || Number(patch.spawnKg) === 0) spawnKg = null;
    else {
      const kg = Number(patch.spawnKg);
      if (!Number.isFinite(kg) || kg <= 0 || kg > 50)
        throw new Error('Die Beutelgröße ist eine Zahl in kg, größer als 0 und höchstens 50.');
      spawnKg = _spawnKgKey(kg);
    }
  }
  let bild = cur.bild || '';
  if (patch.bild !== undefined) {
    bild = String(patch.bild || '');
    if (bild && !ETIKETT_BILDER.includes(bild)) throw new Error('Dieses Bild gibt es nicht.');
  }
  const band = patch.band !== undefined ? _shelfBand(patch.band) : cur.band || '';
  const etikett = patch.etikett !== undefined ? _shelfEtikett(patch.etikett) : cur.etikett || '';
  if (active) _shelfNameFrei(db, name, cur.id);
  if (active && spawnKg != null) {
    const clash = db
      .prepare('SELECT name FROM shelf_items WHERE active=1 AND ROUND(spawn_kg, 1)=? AND id<>?')
      .get(spawnKg, cur.id);
    if (clash)
      throw new Error(
        'Körnerbrut ' + String(spawnKg).replace('.', ',') + ' kg nimmt schon aus „' + clash.name + '“. Dort erst lösen.'
      );
  }
  const now = new Date().toISOString();
  // Neu verknuepft: ab jetzt. Chargen von vorher nimmt der Artikel nicht nachtraeglich.
  const linked = spawnKg == null ? null : spawnKg === cur.spawn_kg ? cur.spawn_linked : now;
  db.prepare(
    'UPDATE shelf_items SET name=?, active=?, min_stock=?, spawn_kg=?, spawn_linked=?, bild=?, band=?, etikett=?, updated=? WHERE id=?'
  ).run(name, active, min, spawnKg, linked, bild || null, band || null, etikett || null, now, cur.id);
  incrementDataVersion(db);
  return getShelfItem(db, cur.id);
}

// Rein, raus oder gezaehlt. { delta: 5 } legt fuenf dazu, { delta: -2 } nimmt
// zwei raus, { count: 12 } heisst "im Regal stehen jetzt zwoelf". Gezaehlt wird
// das Fach, wie es ist: die Beutel ungepackter Bestellungen liegen da noch mit
// drin und sind schon verkauft, frei ist also das Gezaehlte minus die. Das kann
// unter 0 gehen: dann ist mehr verkauft als da ist, und das soll man sehen.
// Raus darf nicht mehr nehmen, als frei ist: dann stimmt die Zahl schon nicht,
// und das soll gezaehlt werden statt stumm auf 0 zu fallen.
function moveShelfStock(db, id, change, userId) {
  // Erst abgleichen: eine Stornierung, die der Abgleich noch nicht zurueckgelegt
  // hat, zaehlte sonst beim Zaehlen und beim Boden als weg und kaeme danach
  // doppelt. Dann auf "im Regal 0" heben, sonst verschwindet ein Add im alten Loch.
  syncShelfOrders(db);
  floorShelfStock(db, id);
  const cur = db.prepare('SELECT * FROM shelf_items WHERE id=?').get(Number(id));
  if (!cur) throw new Error('Den Artikel gibt es nicht mehr. Lade die Seite neu.');
  if (!cur.active) throw new Error('„' + cur.name + '“ ist aus der Regal-Liste genommen. Erst wieder aufnehmen.');
  let kind, delta;
  let held = null;
  let counted = null;
  if (change && change.count !== undefined && change.count !== null && change.count !== '') {
    const n = Number(change.count);
    if (!Number.isInteger(n) || n < 0 || n > SHELF_STEP_MAX) throw new Error('Der Bestand ist eine ganze Zahl ab 0.');
    kind = 'count';
    counted = n;
    held = (_shelfHeld(db, cur.id).get(cur.id) || []).reduce((s, o) => s + o.qty, 0);
    delta = n - held - cur.stock;
  } else {
    const d = Number(change && change.delta);
    if (!Number.isInteger(d) || d === 0 || Math.abs(d) > SHELF_STEP_MAX)
      throw new Error('Wie viele? Eine ganze Zahl größer als 0.');
    // Nur Raus: ein Add auf ein Minus (offene Bestellungen) muss immer gehen.
    if (d < 0 && cur.stock + d < 0)
      throw new Error(
        'Frei sind nur ' +
          Math.max(0, cur.stock) +
          ', ' +
          -d +
          ' können nicht raus. Beutel für eine Bestellung gehen mit „Gepackt“ unter Bestellungen raus, nicht hier. Sonst: Fach zählen und den Bestand eintragen.'
      );
    kind = d > 0 ? 'in' : 'out';
    delta = d;
  }
  const running = cur.stock + delta;
  const now = new Date().toISOString();
  let logId;
  _blockTx(db, () => {
    db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?').run(running, now, cur.id);
    logId = db
      .prepare('INSERT INTO shelf_log(time, item_id, kind, delta, running, held, user_id) VALUES(?,?,?,?,?,?,?)')
      .run(now, cur.id, kind, delta, running, held, userId || null).lastInsertRowid;
    incrementDataVersion(db);
  });
  const out = { item: getShelfItem(db, cur.id), logId: Number(logId) };
  if (kind === 'count') {
    out.counted = counted;
    out.held = held;
  }
  return out;
}

// Rueckgaengig: die Bewegung wird umgekehrt gebucht und als zurueckgenommen
// markiert. Rein, Raus und Bestellungen zaehlen nur dazu oder ab, ihre
// Reihenfolge ist egal; eine kann also auch zurueck, wenn danach eine
// Bestellung kam. Nach einem Zaehlen nicht mehr: das Zaehlen hat die Zahl
// gesetzt, und sie stumm zu verschieben waere falsch.
function undoShelfMove(db, logId, userId) {
  const row = db.prepare('SELECT * FROM shelf_log WHERE id=?').get(Number(logId));
  if (!row || row.kind === 'undo') throw new Error('Diese Buchung gibt es nicht.');
  if (row.kind === 'order')
    throw new Error('Eine Bestellung nimmt die App selbst zurück, wenn sie storniert wird. Sonst: Fach zählen.');
  if (row.kind === 'spawn')
    throw new Error('Das legt die App selbst zurück, wenn die Charge gelöscht wird. Sonst: Fach zählen.');
  if (row.undone) throw new Error('Das ist schon zurückgenommen.');
  const later = db
    .prepare("SELECT id FROM shelf_log WHERE item_id=? AND id>? AND undone=0 AND kind='count' LIMIT 1")
    .get(row.item_id, row.id);
  if (later) throw new Error('Danach wurde schon gezählt. Zähle das Fach und trag den Bestand ein.');
  const cur = db.prepare('SELECT * FROM shelf_items WHERE id=?').get(row.item_id);
  const running = cur.stock - row.delta;
  if (running < 0) throw new Error('Rückgängig ginge unter 0. Zähle das Fach und trag den Bestand ein.');
  const now = new Date().toISOString();
  _blockTx(db, () => {
    db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?').run(running, now, cur.id);
    db.prepare('UPDATE shelf_log SET undone=1 WHERE id=?').run(row.id);
    db.prepare(
      "INSERT INTO shelf_log(time, item_id, kind, delta, running, user_id, undone) VALUES(?,?,'undo',?,?,?,1)"
    ).run(now, cur.id, -row.delta, running, userId || null);
    incrementDataVersion(db);
  });
  return getShelfItem(db, cur.id);
}

function listShelfLog(db, itemId, limit) {
  return db
    .prepare(
      `SELECT l.id, l.time, l.kind, l.delta, l.running, l.held, l.undone, l.ref, u.username
         FROM shelf_log l LEFT JOIN users u ON u.id = l.user_id
        WHERE l.item_id=? AND l.kind<>'undo' ORDER BY l.id DESC LIMIT ?`
    )
    .all(Number(itemId), Math.min(Math.max(Number(limit) || 10, 1), 100))
    .map((r) => ({ ...r, undone: r.undone === 1 }));
}

// Eine Shop-SKU an ein Fach haengen, oder abhaengen (perUnit 0 / null).
// Bestellungen, die vor dem Anhaengen kamen, bucht der Abgleich nicht nach:
// sie sind laengst gepackt, und die Zahl im Regal war da schon gezaehlt.
function setShelfSku(db, itemId, sku, perUnit) {
  const item = db.prepare('SELECT id FROM shelf_items WHERE id=?').get(Number(itemId));
  if (!item) throw new Error('Den Artikel gibt es nicht mehr. Lade die Seite neu.');
  const s = String(sku == null ? '' : sku).trim();
  if (!s || s.length > 80 || /\s/.test(s)) throw new Error('Die SKU ist ein Wort ohne Leerzeichen, wie im Shop.');
  if (perUnit === null || perUnit === 0 || perUnit === '0') {
    db.prepare('DELETE FROM shelf_item_skus WHERE sku=? AND item_id=?').run(s, item.id);
    incrementDataVersion(db);
    return getShelfItem(db, item.id);
  }
  const n = perUnit === undefined || perUnit === '' ? 1 : Number(perUnit);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error('Beutel je Stück ist eine ganze Zahl ab 1.');
  const other = db.prepare('SELECT item_id FROM shelf_item_skus WHERE sku=?').get(s);
  if (other && other.item_id !== item.id) {
    const o = db.prepare('SELECT name FROM shelf_items WHERE id=?').get(other.item_id);
    throw new Error('Die SKU ' + s + ' hängt schon an „' + (o ? o.name : '?') + '“. Dort erst abhängen.');
  }
  if (other) db.prepare('UPDATE shelf_item_skus SET per_unit=? WHERE sku=?').run(n, s);
  else
    db.prepare('INSERT INTO shelf_item_skus(sku, item_id, per_unit, created) VALUES(?,?,?,?)').run(
      s,
      item.id,
      n,
      new Date().toISOString()
    );
  incrementDataVersion(db);
  return getShelfItem(db, item.id);
}

// ── Regal → Billbee ──
// Dasselbe wie bei den Spritzen (syringe-stock.js), fuer die Faecher im Regal:
// je Shop-SKU geht eine Zahl an Billbee, und Billbee gibt sie an die Shops.
// Eigener Schalter, aus bis jemand ihn einschaltet: in Billbee muss der
// Bestandsabgleich fuer diese Artikel erst an sein.
const SHELF_SYNC_KEY = 'shelf_stock_sync';
function shelfStockSyncEnabled(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(SHELF_SYNC_KEY);
  return !!(row && row.value === '1');
}
function setShelfStockSyncEnabled(db, on) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
    SHELF_SYNC_KEY,
    on ? '1' : '0'
  );
  incrementDataVersion(db);
}

/**
 * Jede SKU eines aktiven Fachs mit dem, was Billbee bekommt.
 *
 * Ein Fach bedient mehrere SKUs: aus zehn freien Beuteln gehen zehn einzelne,
 * fuenf 2er oder ein 6er. `free` ist also frei durch Beutel je Stueck,
 * abgerundet, und nie unter null (der Bestand selbst darf es sein).
 *
 * `stock` ist schon frei: eine Bestellung nimmt ihre Beutel beim Eintreffen
 * heraus (syncShelfOrders). Billbee zieht die offenen Bestellungen dieser SKU
 * aber selbst noch einmal ab (AutosubtractReservedAmount), bis sie verschickt
 * sind. Darum kommen sie hier wieder dazu: `report` = free + offen bestellt,
 * und der Shop zeigt free.
 */
function listShelfStock(db) {
  const ordered = new Map();
  for (const [sku, n] of _openOrderedBySku(db)) {
    const k = String(sku).toLowerCase();
    ordered.set(k, (ordered.get(k) || 0) + n);
  }
  return db
    .prepare(
      `SELECT s.sku, s.per_unit AS perUnit, s.pushed_count AS pushedCount, s.pushed_at AS pushedAt,
              s.billbee_stock AS billbeeStock, s.last_error AS lastError, s.last_try AS lastTry,
              i.id AS itemId, i.name, i.stock
         FROM shelf_item_skus s JOIN shelf_items i ON i.id = s.item_id
        WHERE i.active = 1
        ORDER BY i.sort_order, i.name COLLATE NOCASE, i.id, s.per_unit, s.sku COLLATE NOCASE`
    )
    .all()
    .map((r) => {
      const free = Math.max(0, Math.floor(r.stock / r.perUnit));
      const open = ordered.get(String(r.sku).toLowerCase()) || 0;
      return {
        itemId: r.itemId,
        name: r.name,
        sku: r.sku,
        perUnit: r.perUnit,
        stock: r.stock,
        free,
        ordered: open,
        report: free + open,
        pushedCount: r.pushedCount,
        pushedAt: r.pushedAt || null,
        billbeeStock: r.billbeeStock,
        lastError: r.lastError || null,
        lastTry: r.lastTry || null
      };
    });
}

/** Ergebnis eines Versuchs je SKU; ohne incrementDataVersion, wie recordSyringePush. */
function recordShelfPush(db, sku, r) {
  const now = new Date().toISOString();
  if (r.error) {
    db.prepare('UPDATE shelf_item_skus SET last_error = ?, last_try = ? WHERE sku = ?').run(r.error, now, sku);
    return;
  }
  db.prepare(
    `UPDATE shelf_item_skus
        SET pushed_count = ?, pushed_at = ?, billbee_stock = ?, last_error = NULL, last_try = ?
      WHERE sku = ?`
  ).run(r.count, now, r.billbeeStock != null ? r.billbeeStock : null, now, sku);
}

// Bestellungen aus dem Bestellungen-Hub (Billbee) gegen das Regal buchen.
// Je Bestellung und SKU wird nur der Unterschied zum schon Gebuchten gebucht:
// neu bestellt nimmt raus, storniert legt zurueck, ein zweiter Abgleich mit
// derselben Bestellung tut nichts. Storniert nach "Gepackt" legt nichts zurueck:
// die Beutel sind mit dem Paket raus. Der Bestand darf dabei unter 0 gehen: dann
// ist mehr verkauft als da war, und das soll man sehen, nicht wegrunden.
// Gibt die Zahl der gebuchten Zeilen zurueck.
function syncShelfOrders(db) {
  const maps = db.prepare('SELECT sku, item_id, per_unit, created FROM shelf_item_skus').all();
  if (!maps.length && !db.prepare('SELECT 1 FROM shelf_order_booked LIMIT 1').get()) return 0;
  const bySku = new Map(maps.map((m) => [m.sku.toLowerCase(), m]));
  // Was je Bestellung und SKU gebucht sein soll: alles, was in Bestellungen mit
  // einer zugeordneten SKU steht, und alles, was schon gebucht ist (vielleicht
  // ist die Zeile oder die Zuordnung inzwischen weg).
  const ordered = db
    .prepare(
      `SELECT o.id AS orderId, o.channel_order_id AS ref, o.status, o.imported, i.channel_sku AS sku, SUM(i.qty) AS n,
              EXISTS (SELECT 1 FROM order_marks m
                       WHERE m.channel = o.channel AND m.channel_order_id = o.channel_order_id
                         AND m.kind = 'packed') AS packed
         FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE i.qty > 0 AND i.channel_sku IS NOT NULL AND i.channel_sku <> ''
          AND lower(i.channel_sku) IN (SELECT lower(sku) FROM shelf_item_skus)
        GROUP BY o.id, lower(i.channel_sku)`
    )
    .all();
  const booked = db.prepare('SELECT order_id, sku, item_id, qty FROM shelf_order_booked').all();
  const key = (orderId, sku) => orderId + '\u0000' + String(sku).toLowerCase();
  const plan = new Map();
  for (const b of booked) plan.set(key(b.order_id, b.sku), { orderId: b.order_id, sku: b.sku, booked: b, want: null });
  for (const r of ordered) {
    const m = bySku.get(r.sku.toLowerCase());
    const k = key(r.orderId, r.sku);
    const p = plan.get(k) || { orderId: r.orderId, sku: r.sku, booked: null };
    // Vor dem Anhaengen der SKU gekommen und nie gebucht: nicht nachbuchen.
    if (!p.booked && String(r.imported) < String(m.created)) continue;
    // Gepackt und danach storniert oder erstattet: die Beutel sind beim Kunden,
    // nicht im Fach. Kommt das Paket zurueck, bucht man sie mit Rein ein. Das
    // gilt fuer eine Buchung, die noch steht: was schon zurueckgelegt ist,
    // bleibt es. Vor dieser Regel legte eine Stornierung auch Gepacktes
    // zurueck, und das Fach ist seither gezaehlt; nachgebucht ginge es ein
    // zweites Mal ab.
    const cancelled = r.status === 'cancelled' && !(r.packed && p.booked);
    p.want = { itemId: m.item_id, qty: cancelled ? 0 : r.n * m.per_unit };
    p.ref = r.ref;
    plan.set(k, p);
  }
  const refOf = db.prepare('SELECT channel_order_id AS ref FROM orders WHERE id=?');
  const getItem = db.prepare('SELECT stock FROM shelf_items WHERE id=?');
  const setStock = db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?');
  const logIns = db.prepare(
    "INSERT INTO shelf_log(time, item_id, kind, delta, running, ref) VALUES(?,?,'order',?,?,?)"
  );
  const now = new Date().toISOString();
  let moves = 0;
  const book = (itemId, delta, ref) => {
    if (!delta) return;
    const cur = getItem.get(itemId);
    if (!cur) return;
    const running = cur.stock + delta;
    setStock.run(running, now, itemId);
    logIns.run(now, itemId, delta, running, ref || null);
    moves++;
  };
  // Ein Savepoint, keine eigene Transaktion: Gepackt gleicht vorher ab, auch
  // mitten im Etikett-Scan (setOrderMark).
  withSavepoint(db, 'mt_shelf_orders', () => {
    for (const p of plan.values()) {
      const want = p.want || { itemId: p.booked.item_id, qty: 0 };
      // Schon so gebucht: nichts zu schreiben. Der Abgleich laeuft auch vor jedem
      // Gepackt und jeder Regalbuchung, und gebucht ist meist alles.
      if (p.booked && p.booked.item_id === want.itemId && p.booked.qty === want.qty) continue;
      const ref = p.ref || (refOf.get(p.orderId) || {}).ref;
      if (p.booked && p.booked.item_id !== want.itemId) {
        // Die SKU haengt jetzt an einem anderen Fach: dem alten zurueck, dem neuen ab.
        book(p.booked.item_id, p.booked.qty, ref);
        book(want.itemId, -want.qty, ref);
      } else {
        book(want.itemId, (p.booked ? p.booked.qty : 0) - want.qty, ref);
      }
      if (want.qty > 0)
        db.prepare(
          `INSERT INTO shelf_order_booked(order_id, sku, item_id, qty) VALUES(?,?,?,?)
           ON CONFLICT(order_id, sku) DO UPDATE SET item_id=excluded.item_id, qty=excluded.qty`
        ).run(p.orderId, p.sku, want.itemId, want.qty);
      else if (p.booked) db.prepare('DELETE FROM shelf_order_booked WHERE order_id=? AND sku=?').run(p.orderId, p.sku);
    }
    if (moves) incrementDataVersion(db);
  });
  return moves;
}

// ── Koernerbrut aus dem Regal ──
// Die sterilen Beutel im Regal sind dieselben, die beimpft werden. Steht ein
// Artikel fuer eine Beutelgroesse (spawn_kg), nimmt eine neue Charge Koernerbrut
// in dieser Groesse ihre Beutel aus ihm, in derselben Transaktion. Gebucht wird
// wie bei den Bestellungen nur der Unterschied zu dem, was die Charge schon
// genommen hat: Beutel ergaenzt nimmt mehr, Charge geloescht legt alles zurueck,
// ein zweiter Lauf tut nichts. Was einmal aus einem Artikel kam, geht auch
// dorthin zurueck, selbst wenn die Groesse inzwischen an einem anderen haengt.
//
// Nimmt nur, wer shelf_draw traegt: eine Charge, die die App beim Anlegen als
// heute angesetzt bekam. Bestand aus der Inventur (frueheres Datum) und alles von
// vor dem Verknuepfen bleibt, wie es ist. Der Bestand darf unter 0 gehen: die
// Beutel sind beimpft, und eine Zahl unter 0 sagt, dass das Fach gezaehlt
// werden will.
const _spawnKgKey = (kg) => Math.round(Number(kg) * 10) / 10;

function _bookShelfSpawn(db, batchId, userId) {
  const batch = db.prepare('SELECT batch_type, shelf_draw FROM batches WHERE batch_id=?').get(batchId);
  const want = new Map();
  if (batch && batch.batch_type === 'grain' && batch.shelf_draw) {
    for (const r of db
      .prepare(
        `SELECT COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
          WHERE b.batch_id = ?`
      )
      .all(batchId)) {
      const k = _spawnKgKey(r.kg);
      want.set(k, (want.get(k) || 0) + 1);
    }
  }
  const booked = new Map(
    db
      .prepare('SELECT kg, item_id, qty FROM shelf_spawn_booked WHERE batch_id=?')
      .all(batchId)
      .map((r) => [_spawnKgKey(r.kg), r])
  );
  const now = new Date().toISOString();
  const moves = [];
  for (const kg of new Set([...want.keys(), ...booked.keys()])) {
    const n = want.get(kg) || 0;
    const b = booked.get(kg);
    let itemId;
    let delta;
    if (b) {
      itemId = b.item_id;
      delta = b.qty - n;
    } else {
      if (!n) continue;
      const item = db
        .prepare('SELECT id FROM shelf_items WHERE active=1 AND ROUND(spawn_kg, 1)=? AND spawn_linked<=?')
        .get(kg, batch.shelf_draw);
      if (!item) continue;
      itemId = item.id;
      delta = -n;
    }
    if (n)
      db.prepare(
        `INSERT INTO shelf_spawn_booked(batch_id, kg, item_id, qty) VALUES(?,?,?,?)
         ON CONFLICT(batch_id, kg) DO UPDATE SET qty=excluded.qty`
      ).run(batchId, kg, itemId, n);
    else db.prepare('DELETE FROM shelf_spawn_booked WHERE batch_id=? AND ROUND(kg, 1)=?').run(batchId, kg);
    if (!delta) continue;
    const cur = db.prepare('SELECT name, stock FROM shelf_items WHERE id=?').get(itemId);
    if (!cur) continue;
    // Zurueckgelegt: erst das, was der Boden seit dem Nehmen dazugetan hat.
    const lift = delta > 0 ? _spawnFloorBack(db, itemId, batchId, delta) : 0;
    let running = cur.stock + delta;
    db.prepare(
      "INSERT INTO shelf_log(time, item_id, kind, delta, running, ref, user_id) VALUES(?,?,'spawn',?,?,?,?)"
    ).run(now, itemId, delta, running, batchId, userId || null);
    if (lift) {
      running -= lift;
      db.prepare(
        "INSERT INTO shelf_log(time, item_id, kind, delta, running, ref, user_id, undone) VALUES(?,?,'undo',?,?,?,?,1)"
      ).run(now, itemId, -lift, running, batchId, userId || null);
    }
    db.prepare('UPDATE shelf_items SET stock=?, updated=? WHERE id=?').run(running, now, itemId);
    moves.push({ itemId, name: cur.name, delta: delta - lift, stock: running });
  }
  return moves;
}

// Eine Charge, die mehr nahm, als gebucht war, liess das Fach unter 0; der
// Boden (floorShelfStock, alle 15 Minuten und vor jeder Buchung am Fach) hob
// es auf 0, ohne Bezug zur Charge: die fehlenden Beutel waren also doch da.
// Wird die Charge geloescht, kamen alle ihre Beutel zurueck und der Boden
// blieb, und im Fach standen Beutel, die es nie gab. Wer zurueckgibt, nimmt
// darum erst den Boden zurueck, den es seit dem ersten Nehmen dieser Charge
// gab, hoechstens so viel, wie er zurueckgibt; nichts, wenn seither gezaehlt
// wurde (das setzt den Bestand neu). Ganz verbrauchte Boden-Zeilen gelten als
// zurueckgenommen, damit kein Rueckgaengig sie ein zweites Mal abzieht.
// Gibt zurueck, wie viel abgezogen wird. Ohne eigene Transaktion.
function _spawnFloorBack(db, itemId, batchId, most) {
  const draw = db
    .prepare("SELECT MIN(id) AS id FROM shelf_log WHERE item_id=? AND kind='spawn' AND ref=? AND delta<0")
    .get(itemId, batchId);
  if (!draw || draw.id == null) return 0;
  // Seither gezaehlt: der Bestand ist der gezaehlte, der Boden davor zaehlt nicht mehr.
  const gezaehlt = db
    .prepare("SELECT 1 FROM shelf_log WHERE item_id=? AND kind='count' AND undone=0 AND id>? LIMIT 1")
    .get(itemId, draw.id);
  if (gezaehlt) return 0;
  const floors = db
    .prepare(
      `SELECT id, delta FROM shelf_log
        WHERE item_id=? AND kind='floor' AND undone=0 AND ref IS NULL AND delta>0 AND id>?
        ORDER BY id`
    )
    .all(itemId, draw.id);
  let back = 0;
  for (const f of floors) {
    if (back >= most) break;
    const take = Math.min(f.delta, most - back);
    back += take;
    if (take === f.delta) db.prepare('UPDATE shelf_log SET undone=1 WHERE id=?').run(f.id);
  }
  return back;
}

// Alle Chargen auf einmal, fuer den Lauf alle 15 Minuten: faengt, was an den
// Wegen vorbei geaendert wurde (eine Wiederherstellung loescht Chargen ohne
// deleteBatchById). Gibt die Zahl der Buchungen zurueck.
function syncShelfSpawn(db) {
  const ids = db
    .prepare(
      `SELECT batch_id FROM batches WHERE batch_type = 'grain' AND shelf_draw IS NOT NULL
       UNION SELECT batch_id FROM shelf_spawn_booked`
    )
    .all()
    .map((r) => r.batch_id);
  if (!ids.length) return 0;
  let moves = 0;
  _blockTx(db, () => {
    for (const id of ids) moves += _bookShelfSpawn(db, id, null).length;
    if (moves) incrementDataVersion(db);
  });
  return moves;
}

// Welche Faecher gerade auf ihren Alarm-Stand gefallen sind. Jedes nur einmal,
// bis es wieder darueber liegt; dann ist der Alarm wieder scharf.
function shelfLowAlerts(db) {
  const out = [];
  _blockTx(db, () => {
    for (const r of db.prepare('SELECT * FROM shelf_items').all()) {
      const low = r.active === 1 && r.stock <= r.min_stock;
      if (low && !r.low_alerted) {
        db.prepare('UPDATE shelf_items SET low_alerted=1 WHERE id=?').run(r.id);
        out.push({ id: r.id, name: r.name, stock: r.stock, minStock: r.min_stock });
      } else if (!low && r.low_alerted) {
        db.prepare('UPDATE shelf_items SET low_alerted=0 WHERE id=?').run(r.id);
        // Nachproduziert: die Meldung in der Glocke ist erledigt, bei allen.
        dismissNotificationsFor(db, 'shelf_low', 'shelf', String(r.id));
      }
    }
  });
  return out;
}

// ── Read All (assembles the JSON shape the client expects) ───
function readAll(db, opts = {}) {
  // Mushroom strains
  const mushroomStrains = listMushroomStrains(db);
  const msById = new Map(mushroomStrains.map((ms) => [ms.id, ms]));
  // Wer eine Charge angelegt hat, als Benutzername (batches.created_by, v132).
  const userNames = new Map(
    db
      .prepare('SELECT id, username FROM users')
      .all()
      .map((u) => [u.id, u.username])
  );

  // Batches + bags. Bulk-load bags in ONE query and group by batch_id instead
  // of running bagStmt.all() once per batch (the audit-flagged N+1 — at 200
  // batches that was 200 statement executions every time readAll fired,
  // and readAll is called by /api/data which polls on each SSE event).
  // The mix is joined in by name rather than by id: the client needs something
  // it can match against the substrate list, and the numeric key means nothing
  // on that side.
  const batchRows = db
    .prepare(
      `SELECT b.*, sb.sub_id AS substrate_sub_id
         FROM batches b
         LEFT JOIN substrate_batches sb ON sb.id = b.substrate_batch_id
        ORDER BY b.created`
    )
    .all();
  const bagsByBatch = new Map();
  for (const b of db.prepare('SELECT batch_id, bag_id, bag_kg FROM bags ORDER BY batch_id, bag_id').all()) {
    let arr = bagsByBatch.get(b.batch_id);
    if (!arr) {
      arr = [];
      bagsByBatch.set(b.batch_id, arr);
    }
    arr.push(b);
  }
  const batches = batchRows.map((r) => {
    const ms = r.strain_id ? msById.get(r.strain_id) : null;
    const bagRows = bagsByBatch.get(r.batch_id) || [];
    const bagWeights = {};
    for (const b of bagRows) bagWeights[b.bag_id] = b.bag_kg != null ? b.bag_kg : r.bag_kg || 3;
    return {
      batchId: r.batch_id,
      species: r.species,
      strain: r.strain,
      strainId: r.strain_id || null,
      strainName: ms ? ms.name : null,
      strainKuerzel: ms ? ms.kuerzel : null,
      strainLatin: ms ? ms.latin || null : null,
      strainDescriptor: ms ? ms.description || null : null,
      createdBy: r.created_by ? userNames.get(r.created_by) || null : null,
      qty: r.qty,
      days: r.days,
      // v67: which mix this Charge was portioned out of, so the substrate tab
      // can count its Chargen without asking the server once per row.
      substrateSubId: r.substrate_sub_id || null,
      substrateKg: r.substrate_kg || 0,
      substrate: {
        hardwood: r.sub_hardwood,
        wheatbran: r.sub_wheatbran,
        corn: r.sub_corn || 0,
        soyhull: r.sub_soyhull || 0,
        coir: r.sub_coir || 0,
        rh: r.sub_rh,
        gypsum: r.sub_gypsum === 1 ? true : false
      },
      bagKg: r.bag_kg,
      batchType: r.batch_type,
      grainRh: r.grain_rh || 0,
      grainKg: r.grain_kg || 0,
      // Gemessen beim Beimpfen; null, solange niemand gemessen hat.
      ph: r.ph == null ? null : r.ph,
      sourceId: r.source_id,
      notes: r.notes,
      strainText: r.strain_text || '',
      created: r.created,
      due: r.due,
      bags: bagRows.map((b) => b.bag_id),
      bagWeights
    };
  });

  // Scan log — include id for PATCH/DELETE targeting, join username
  const scanLog = db
    .prepare('SELECT s.*, u.username FROM scan_log s LEFT JOIN users u ON s.user_id = u.id ORDER BY s.id')
    .all()
    .map((r) => ({
      id: r.id,
      time: r.time,
      action: r.action,
      batch: r.batch,
      bag: r.bag,
      from: r.from,
      to: r.to,
      species: r.species,
      strain: r.strain,
      reason: r.reason || null,
      userId: r.user_id,
      user: r.username || null,
      // Must survive a readAll -> writeAll round trip. Without it every restore
      // silently drops the offline-replay idempotency keys, leaving the partial
      // unique index idx_scanlog_client_uuid nothing to match — so a
      // service-worker replay re-inserts a duplicate MOVE instead of hitting
      // ON CONFLICT DO NOTHING, and the bag-to-zone derivation drifts.
      client_uuid: r.client_uuid || null
    }));

  // Harvests — include id for targeting
  const harvests = db
    .prepare('SELECT * FROM harvests ORDER BY id')
    .all()
    .map((r) => ({
      id: r.id,
      time: r.time,
      batch: r.batch,
      bag: r.bag,
      species: r.species,
      strain: r.strain,
      grams: r.grams,
      flush: r.flush,
      quality: r.quality || null,
      notes: r.notes || null
    }));

  // Cultures
  const cultures = db
    .prepare('SELECT * FROM cultures ORDER BY created')
    .all()
    .map((r) => {
      const ms = r.strain_id ? msById.get(r.strain_id) : null;
      return {
        id: r.id,
        type: r.type,
        species: r.species,
        strain: r.strain,
        strainId: r.strain_id || null,
        strainName: ms ? ms.name : null,
        strainKuerzel: ms ? ms.kuerzel : null,
        strainLatin: ms ? ms.latin || null : null,
        strainDescriptor: ms ? ms.description || null : null,
        strainText: r.strain_text || '',
        ml: r.ml || null,
        restMl: r.rest_ml == null ? null : r.rest_ml,
        stueck: r.stueck || null,
        parentId: r.parent_id,
        source: r.source,
        status: r.status,
        notes: r.notes,
        created: r.created,
        researchAt: r.research_at || null
      };
    });

  // Manual tasks — include id for PATCH/DELETE targeting
  const manualTasks = db
    .prepare('SELECT * FROM manual_tasks ORDER BY id')
    .all()
    .map((r) => ({
      id: r.id,
      text: r.text,
      priority: r.priority,
      done: r.done === 1 ? true : false,
      created: r.created,
      assignee: r.assignee,
      dueDate: r.due_date,
      dueTime: r.due_time,
      dueEndTime: r.due_end_time,
      description: r.description,
      caldavUid: r.caldav_uid,
      caldavSynced: r.caldav_synced,
      private: r.private === 1 ? true : false,
      recurrence: r.recurrence || null,
      recurrenceUntil: r.recurrence_until || null,
      sequence: r.sequence || 0
    }));

  // Team members — include id for DELETE targeting
  const teamMembers = db
    .prepare('SELECT * FROM team_members ORDER BY id')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      added: r.added
    }));

  // Inventory (singleton)
  const inv = db.prepare('SELECT * FROM inventory WHERE id = 1').get();
  const invLogLimit = opts.inventoryLogLimit;
  const invLogRaw = invLogLimit
    ? db.prepare('SELECT * FROM inventory_log ORDER BY id DESC LIMIT ?').all(invLogLimit).reverse()
    : db.prepare('SELECT * FROM inventory_log ORDER BY id').all();
  const invLog = invLogRaw.map((r) => ({
    time: r.time,
    mat: r.mat,
    deltaKg: r.delta_kg,
    running: r.running,
    type: r.type,
    ref: r.ref,
    // I-22: surface the actor for clients that need it (audit views, KPIs).
    user_id: r.user_id != null ? r.user_id : null
  }));
  const inventory = {
    stock: {
      hardwood: inv.stock_hardwood,
      wheatbran: inv.stock_wheatbran,
      gypsum: inv.stock_gypsum,
      grain: inv.stock_grain,
      coir: inv.stock_coir || 0,
      corn: inv.stock_corn || 0,
      calcium: inv.stock_calcium || 0,
      soyhull: inv.stock_soyhull || 0
    },
    thresholds: {
      hardwood: { minKg: inv.thresh_hardwood },
      wheatbran: { minKg: inv.thresh_wheatbran },
      gypsum: { minKg: inv.thresh_gypsum },
      grain: { minKg: inv.thresh_grain },
      coir: { minKg: inv.thresh_coir || 0 },
      corn: { minKg: inv.thresh_corn || 0 },
      calcium: { minKg: inv.thresh_calcium || 0 },
      soyhull: { minKg: inv.thresh_soyhull || 0 }
    },
    avgComposition: {
      hwPct: inv.avg_hw_pct,
      wbPct: inv.avg_wb_pct,
      rhPct: inv.avg_rh_pct,
      bagKg: inv.avg_bag_kg,
      grainBagKg: inv.avg_grain_bag_kg,
      grainRhPct: inv.avg_grain_rh_pct != null ? inv.avg_grain_rh_pct : 52
    },
    labThresholds: {
      MC: inv.lab_thresh_mc || 0,
      PD: inv.lab_thresh_pd || 0,
      LC: inv.lab_thresh_lc || 0,
      G2G: inv.lab_thresh_g2g || 0,
      GS: inv.lab_thresh_gs || 0,
      SY: inv.lab_thresh_sy || 0
    },
    bagCountFrom: inv.bag_count_from || null,
    log: invLog
  };

  // CalDAV config
  const cal = db.prepare('SELECT * FROM caldav_config WHERE id = 1').get();
  const caldav = {
    enabled: cal.enabled === 1 ? true : false
  };

  // DuckDNS config (expose hasToken flag, never the actual token)
  const ddns = db.prepare('SELECT * FROM duckdns_config WHERE id = 1').get();
  const duckdns = {
    enabled: ddns.enabled === 1,
    domain: ddns.domain || '',
    hasToken: !!ddns.token,
    lastIpUpdate: ddns.last_ip_update || null,
    lastIp: ddns.last_ip || null,
    leEnabled: ddns.le_enabled === 1,
    leLastRenewal: ddns.le_last_renewal || null,
    leExpiry: ddns.le_expiry || null
  };

  // Calendar events
  const assigneeMap = getAllCalendarEventAssignees(db);
  const calendarEvents = db
    .prepare('SELECT * FROM calendar_events ORDER BY start_date')
    .all()
    .map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      startDate: r.start_date,
      endDate: r.end_date,
      allDay: r.all_day === 1,
      startTime: r.start_time,
      endTime: r.end_time,
      category: r.category,
      color: r.color,
      caldavUid: r.caldav_uid,
      caldavSynced: r.caldav_synced,
      created: r.created,
      recurrence: r.recurrence || null,
      recurrenceUntil: r.recurrence_until || null,
      teamAssignees: parseTeamAssignees(r.team_assignees),
      exceptionDates: parseExceptionDates(r.exception_dates),
      assignees: assigneeMap.get(r.id) || [],
      sequence: r.sequence || 0,
      locationId: r.location_id || null,
      pickupCapacity: r.pickup_capacity === null || r.pickup_capacity === undefined ? null : r.pickup_capacity
    }));

  // Zones + Racks
  const zones = getZonesWithRacks(db);

  // Suppliers
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY mat, name').all();

  // Pickup locations. Inactive ones ride along: an event that still points at a
  // retired location has to be able to name it rather than show a blank.
  const pickupLocations = db
    .prepare(
      'SELECT id, name, address, sort_order AS sortOrder, active FROM pickup_locations ORDER BY sort_order, name'
    )
    .all()
    .map((l) => ({ ...l, active: l.active === 1 }));

  // Barcodes
  const barcodes = getAllBarcodes(db);

  // Weekday → {theme, targetQty, strainId, note}, keyed by getDay() so the
  // client can look a day up directly. An empty object means no rhythm has been
  // set yet, which is what makes the editor offer one derived from history.
  // Snapshot any past day the rhythm applied to before reading them back, so a
  // day that was missed is a row that can carry forward rather than a gap.
  try {
    ensureRhythmTasks(db);
  } catch (e) {
    // A read must not fail because a snapshot could not be written.
  }
  const rhythmTasks = listRhythmTasks(db);
  const weekRhythm = {};
  for (const r of db.prepare('SELECT weekday, theme, target_qty, strain_id, note FROM week_rhythm').all()) {
    weekRhythm[r.weekday] = {
      theme: r.theme,
      targetQty: r.target_qty || null,
      strainId: r.strain_id || null,
      note: r.note || null
    };
  }

  const version = getDataVersion(db);
  return {
    mushroomStrains,
    staemme: listStaemme(db),
    // Carried in the main payload rather than fetched separately: the client needs
    // the remaining kilograms on every sync, and /api/data is already the request
    // every sync makes.
    substrateBatches: listSubstrateBatches(db),
    batches,
    scanLog,
    manualTasks,
    weekRhythm,
    rhythmTasks,
    recurringTasks: listRecurringTasks(db),
    harvests,
    cultures,
    inventory,
    teamMembers,
    caldav,
    duckdns,
    calendarEvents,
    zones,
    suppliers,
    pickupLocations,
    barcodes,
    // Etiketten von vor einem Neustart der Daten: der Scanner erkennt sie.
    alteEtiketten: listAlteEtiketten(db),
    // Was fertig im Regal steht: eine Zahl je Artikel. Der Scanner braucht sie
    // sofort, wenn ein Regal-Etikett gelesen wird.
    shelf: listShelfItems(db),
    // Ob Produkt-Zuordnung und Kunden etwas zu zeigen haben (orderHubInUse): die
    // Seite Bestellungen blendet beide aus, solange nicht.
    orderHub: orderHubInUse(db),
    // Ob es unter Bestellungen Versandetiketten zu kaufen gibt (shippingInUse).
    shipOn: shippingInUse(db),
    experiments: listExperiments(db),
    workPackages: listWorkPackages(db),
    // Forschungsproben samt Weitergaben: der Scanner oeffnet eine Probe sofort.
    researchSamples: listResearchSamples(db),
    projectNotes: listProjectNotes(db),
    projectDocsStamp: getProjectDocsStamp(db),
    // Ob ein Block gut ist und was zu ihm notiert wurde: das Beutel-Fenster
    // braucht es beim Scannen sofort.
    blockNotes: listBlockNotes(db),
    // Regalbretter (v122): was die App im Fruchtzelt von selbst ausgebucht hat
    // (Zelt zählen holt es zuerst zurück), wer wann "Noch da" gesagt hat, und die
    // Fristen, nach denen der Server rechnet — der Browser rechnet dieselben, um
    // einen Beutel über seiner Zeit auf seinem Brett mit "Noch da?" zu zeigen.
    autoBookouts: listAutoBookouts(db),
    stillThere: listStillThere(db),
    brettRules: { confirmDays: BRETT_CONFIRM_DAYS, checkDay: BRETT_CHECK_DAY, graceDays: BRETT_NACHFRIST_DAYS },
    // Wann der Server welchen Beutel über seiner Zeit ausbucht (brettFragen).
    brettFragen: brettFragen(db),
    // Chargen, die jemand ansehen soll, weil ein Beutel daraus kontaminiert war
    // (v129). Bis "Geprueft" stehen sie auf der Arbeit-Seite.
    batchChecks: listBatchChecks(db),
    version
  };
}

// ── Data Versioning ─────────────────────────────────────────
function getDataVersion(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get('data_version');
  return row ? parseInt(row.value, 10) : 0;
}
function incrementDataVersion(db) {
  const v = getDataVersion(db) + 1;
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
    'data_version',
    String(v)
  );
  return v;
}

// fn in einem SAVEPOINT: alles oder nichts, auch dann, wenn der Aufrufer schon
// eine Transaktion haelt. Ein BEGIN darin scheiterte mit "cannot start a
// transaction within a transaction"; ein SAVEPOINT verschachtelt sich. Das
// Aufraeumen hat seinen eigenen Schutz: ist der Savepoint schon weg, wuerde ein
// Fehler von dort den ersetzen, der den Abbruch erklaert.
function withSavepoint(db, name, fn) {
  db.exec('SAVEPOINT ' + name);
  try {
    const ergebnis = fn();
    db.exec('RELEASE ' + name);
    return ergebnis;
  } catch (e) {
    try {
      db.exec('ROLLBACK TO ' + name);
      db.exec('RELEASE ' + name);
    } catch {
      /* der erste Fehler ist der, der etwas erklaert */
    }
    throw e;
  }
}

// ── P-06: Bag-zone cache ────────────────────────────────────
// snapshotDailyKPIs and getProductionPipeline both used to do a full
// `SCAN scan_log` to derive the per-bag current zone, then iterate the
// rows in JS to derive zone counts. At 50K scans that's ~80 ms per
// snapshot blocking the writer.
//
// We maintain a process-lifetime in-memory map (bag -> zone_id) that we
// update incrementally on each scan_log insert. The cache is rebuilt
// once on first access (lazy) by reading scan_log once; thereafter every
// write path that inserts into scan_log calls applyScanEntryToBagZoneCache
// with the new entry, so reads are O(1).
//
// Cache key = the database object. We keep a WeakMap so multiple Database
// instances (e.g. in tests) don't cross-contaminate.
const _bagZoneCacheByDb = new WeakMap();

function _readBagZoneFromDb(db) {
  const map = new Map();
  // Resolve rack ids (underscores, e.g. INC_R1) to their zone once via a local
  // map — a plain split(':') leaves the rack id intact, so every rack-placed
  // bag was keyed under a non-existent "zone" and dropped from KPI snapshots
  // and the production pipeline.
  const rackZone = new Map();
  for (const r of db.prepare('SELECT id, zone_id FROM racks').all()) rackZone.set(r.id, r.zone_id);
  const resolve = (loc) => {
    if (!loc) return null;
    const base = String(loc).split(':')[0];
    return rackZone.get(base) || base;
  };
  const stmt = db.prepare('SELECT action, bag, "to" FROM scan_log ORDER BY id');
  for (const e of stmt.iterate()) {
    if (!e.bag) continue;
    const toZ = resolve(e.to);
    if (e.action === 'ADD' && toZ) map.set(e.bag, toZ);
    else if ((e.action === 'MOVE' || e.action === 'MOVE_BATCH') && toZ) map.set(e.bag, toZ);
    else if (e.action === 'REMOVE') map.delete(e.bag);
  }
  return map;
}

/** Get the bag→zone-id map for `db`. Builds once, then returned by
 * reference — DO NOT mutate from outside the helpers below. */
function getBagZoneMap(db) {
  let cached = _bagZoneCacheByDb.get(db);
  if (!cached) {
    cached = _readBagZoneFromDb(db);
    _bagZoneCacheByDb.set(db, cached);
  }
  return cached;
}

/** The bags that count as stock: placed in a zone, and that zone is not a
 * contamination zone. A contaminated bag still sits somewhere, but it is
 * nobody's stock — no strain total, no kg on hand, nothing a shop may sell
 * may count it. Per-zone views (zone overview, KPI role counts) read
 * getBagZoneMap instead, since they are meant to show the contam zone. */
function getStockBagZoneMap(db) {
  const contam = new Set(
    db
      .prepare("SELECT id FROM zones WHERE role = 'contaminated'")
      .all()
      .map((z) => z.id)
  );
  const out = new Map();
  for (const [bag, zone] of getBagZoneMap(db)) if (!contam.has(zone)) out.set(bag, zone);
  return out;
}

/** A bag that never had a place: no ADD, MOVE or REMOVE in the scan log. Since
 * #887 and #891 that is every bag of a new batch until someone scans it onto a
 * shelf. It stands in no zone, so getStockBagZoneMap does not know it, but it
 * is there: a count of stock includes it, as _grainKgOf in app.js does, and a
 * count per zone or rack has nowhere to put it. An SQL condition on a row of
 * `bags` named b, answered per bag through idx_scanlog_bag.
 *
 * Only for a batch from after that change (OHNE_PLATZ_AB), or one whose
 * creator is known (created_by, v132: written since, also on a batch dated
 * back). Before it, a new batch got its place when its labels printed, so an
 * older bag without one is a bag nobody scanned in or out: used, sold or
 * thrown away long ago, and counted as stock it went to the shop as for
 * sale and reopened old batches as new. Mirrored in app.js. */
const OHNE_PLATZ_AB = '2026-12-01';
const SQL_OHNE_PLATZ = `(NOT EXISTS (SELECT 1 FROM scan_log s WHERE s.bag = b.bag_id
   AND s.action IN ('ADD', 'MOVE', 'MOVE_BATCH', 'REMOVE'))
   AND EXISTS (SELECT 1 FROM batches nb WHERE nb.batch_id = b.batch_id
   AND (nb.created >= '${OHNE_PLATZ_AB}' OR nb.created_by IS NOT NULL)))`;

/** Apply a single scan_log entry to the cache (incremental update path).
 * Called from every write site that inserts into scan_log so consumers
 * never have to re-scan the table. */
function applyScanEntryToBagZoneCache(db, entry) {
  const cached = _bagZoneCacheByDb.get(db);
  if (!cached || !entry || !entry.bag) return; // not built yet — first read will build it
  const toZ = entry.to ? zoneIdOfLocation(db, entry.to) : null;
  if (entry.action === 'ADD' && toZ) cached.set(entry.bag, toZ);
  else if ((entry.action === 'MOVE' || entry.action === 'MOVE_BATCH') && toZ) cached.set(entry.bag, toZ);
  else if (entry.action === 'REMOVE') cached.delete(entry.bag);
}

/** Force a rebuild on next read. Used by writeAll (which replaces all of
 * scan_log) and by tests that mutate scan_log directly. */
function invalidateBagZoneCache(db) {
  _bagZoneCacheByDb.delete(db);
}

/** Resolve a scan_log location value to its owning zone id.
 * `loc` may be a zone id ("INC"), a rack id ("INC_R1", underscores), or the
 * legacy "ZONE:rack" colon form. Rack ids must be mapped back to their zone
 * via the racks table — a plain split(':') leaves the rack id intact, which
 * breaks the optimistic-concurrency zone check (rack moves wrongly 409) and
 * KPI/pipeline aggregation (rack-placed bags fall out of every zone bucket).
 * Mirrors the client-side toZone() in app.js. */
// The zone or rack part of a location: "INC_R1:2" (shelf 2 of rack INC_R1,
// v122) and the legacy "INC:R1" both give what stands before the colon.
function locationBase(loc) {
  return loc ? String(loc).split(':')[0] : loc;
}
// A shelf location is "<rack>:<level>", level a whole number from 1. Anything
// else, including the legacy "ZONE:rack" form, is not a shelf.
function shelfOfLocation(loc) {
  const m = loc ? /^([A-Z][A-Z0-9_]{0,29}):([1-9][0-9]?)$/.exec(String(loc)) : null;
  return m ? { rackId: m[1], level: Number(m[2]) } : null;
}
function zoneIdOfLocation(db, loc) {
  if (!loc) return null;
  const base = String(loc).split(':')[0];
  if (!base) return null;
  if (db.prepare('SELECT 1 FROM zones WHERE id = ?').get(base)) return base;
  const rack = db.prepare('SELECT zone_id FROM racks WHERE id = ?').get(base);
  if (rack && rack.zone_id) return rack.zone_id;
  return base;
}

// A section of an incoming payload is only allowed to rewrite its table when it
// actually carries rows. Every section below either DELETEs the table outright or
// diffs against an id set, so a bare `if (incoming.scanLog)` accepted `[]` — which
// is truthy — and truncated the table with nothing to re-insert. One malformed or
// half-serialised payload could therefore wipe the scan log or every batch (bags
// cascade) with no backup and no confirmation.
//
// Restore does not come through here (it closes, renames and reopens the DB file),
// and the client has no writer at all — saveData() was replaced by atomic REST
// endpoints — so nothing legitimately needs to clear a table this way. A caller
// that genuinely must may pass allowEmpty.
function _section(incoming, key, allowEmpty) {
  const v = incoming[key];
  if (!Array.isArray(v)) return !!v && typeof v === 'object'; // inventory/caldav are plain objects
  return allowEmpty ? true : v.length > 0;
}
// ── Write All (diff incoming JSON against DB, apply changes) ─
// Used by backup/restore only — normal mutations use atomic functions below
function writeAll(db, incoming, opts) {
  const allowEmpty = !!(opts && opts.allowEmpty);
  db.exec('BEGIN');
  try {
    // ── Batches ──
    if (_section(incoming, 'batches', allowEmpty)) {
      const existingIds = new Set(
        db
          .prepare('SELECT batch_id FROM batches')
          .all()
          .map((r) => r.batch_id)
      );
      const incomingIds = new Set(incoming.batches.map((b) => b.batchId));

      const wegIds = [...existingIds].filter((id) => !incomingIds.has(id));
      _verknuepfungGeht(db, 'batchId', wegIds, opts && opts.wer);
      for (const id of wegIds) {
        db.prepare('DELETE FROM batches WHERE batch_id = ?').run(id);
      }

      const upsertBatch = db.prepare(`
        INSERT INTO batches(batch_id, species, strain, strain_id, strain_text, qty, days, sub_hardwood, sub_wheatbran, sub_rh, sub_gypsum, bag_kg, batch_type, source_id, notes, created, due, grain_rh, sub_coir, grain_kg)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch_id) DO UPDATE SET
          species=excluded.species, strain=excluded.strain,
          strain_id=excluded.strain_id, strain_text=excluded.strain_text,
          qty=excluded.qty, days=excluded.days,
          sub_hardwood=excluded.sub_hardwood, sub_wheatbran=excluded.sub_wheatbran,
          sub_rh=excluded.sub_rh, sub_gypsum=excluded.sub_gypsum,
          bag_kg=excluded.bag_kg, batch_type=excluded.batch_type,
          source_id=excluded.source_id, notes=excluded.notes,
          created=excluded.created, due=excluded.due,
          grain_rh=excluded.grain_rh, sub_coir=excluded.sub_coir, grain_kg=excluded.grain_kg
      `);
      const deleteBags = db.prepare('DELETE FROM bags WHERE batch_id = ?');
      const insertBag = db.prepare('INSERT INTO bags(bag_id, batch_id, bag_kg) VALUES(?, ?, ?)');

      for (const b of incoming.batches) {
        const sub = b.substrate || {};
        upsertBatch.run(
          b.batchId,
          b.species,
          b.strain || null,
          b.strainId || null,
          b.strainText || '',
          b.qty,
          b.days,
          sub.hardwood || 0,
          sub.wheatbran || 0,
          sub.rh || 0,
          sub.gypsum ? 1 : 0,
          b.bagKg || 3,
          b.batchType || 'block',
          b.sourceId || null,
          b.notes || '',
          b.created,
          b.due,
          Number.isFinite(b.grainRh) ? b.grainRh : 0,
          sub.coir || 0,
          b.grainKg || 0
        );
        deleteBags.run(b.batchId);
        const bagIds = [];
        for (const item of b.bags || []) {
          if (typeof item === 'string') {
            insertBag.run(item, b.batchId, (b.bagWeights && b.bagWeights[item]) || b.bagKg || 3);
            bagIds.push(item);
          } else {
            insertBag.run(item.id, b.batchId, item.bagKg || b.bagKg || 3);
            bagIds.push(item.id);
          }
        }
        // Ensure all bags have barcode assignments
        if (bagIds.length) {
          assignBarcodes(db, 'bag', bagIds);
        }
      }
    }

    // ── Scan Log (replace all) ──
    if (_section(incoming, 'scanLog', allowEmpty)) {
      db.prepare('DELETE FROM scan_log').run();
      // P-06: scan_log was wiped — invalidate the in-memory bag-zone cache
      // so the next snapshotDailyKPIs / getProductionPipeline rebuilds it
      // from the freshly-imported rows.
      invalidateBagZoneCache(db);
      // I-11: preserve client_uuid on bulk import so re-imported scan entries
      // keep their idempotency keys. Older exports won't have the field; the
      // column is nullable.
      const ins = db.prepare(
        'INSERT INTO scan_log(time, action, batch, bag, "from", "to", species, strain, user_id, reason, client_uuid) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const e of incoming.scanLog) {
        ins.run(
          e.time,
          e.action,
          e.batch || null,
          e.bag || null,
          e.from || null,
          e.to || null,
          e.species || null,
          e.strain || null,
          e.userId ?? e.user_id ?? null,
          e.reason || null,
          e.client_uuid || e.clientUuid || null
        );
      }
    }

    // ── Harvests (replace all) ──
    if (_section(incoming, 'harvests', allowEmpty)) {
      db.prepare('DELETE FROM harvests').run();
      const ins = db.prepare(
        'INSERT INTO harvests(time, batch, bag, species, strain, grams, flush, quality, notes) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const h of incoming.harvests) {
        ins.run(
          h.time,
          h.batch || null,
          h.bag || null,
          h.species || null,
          h.strain || null,
          h.grams,
          h.flush || 1,
          h.quality || null,
          h.notes || null
        );
      }
    }

    // ── Cultures ──
    if (_section(incoming, 'cultures', allowEmpty)) {
      const existingIds = new Set(
        db
          .prepare('SELECT id FROM cultures')
          .all()
          .map((r) => r.id)
      );
      const incomingIds = new Set(incoming.cultures.map((c) => c.id));

      const wegIds = [...existingIds].filter((id) => !incomingIds.has(id));
      _verknuepfungGeht(db, 'cultureId', wegIds, opts && opts.wer);
      for (const id of wegIds) {
        db.prepare('DELETE FROM cultures WHERE id = ?').run(id);
      }

      const upsert = db.prepare(`
        INSERT INTO cultures(id, type, species, strain, strain_id, strain_text, parent_id, source, status, notes, created, ml, stueck)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          type=excluded.type, species=excluded.species, strain=excluded.strain,
          strain_id=excluded.strain_id, strain_text=excluded.strain_text,
          parent_id=excluded.parent_id, source=excluded.source, status=excluded.status,
          notes=excluded.notes, created=excluded.created, ml=excluded.ml, stueck=excluded.stueck
      `);
      const cultureIds = [];
      for (const c of incoming.cultures) {
        upsert.run(
          c.id,
          c.type,
          c.species || null,
          c.strain || null,
          c.strainId || null,
          c.strainText || '',
          c.parentId || null,
          c.source || null,
          c.status || 'active',
          c.notes || '',
          c.created,
          syringeMl(c.type, c.ml),
          duebelStueck(c.type, c.stueck)
        );
        cultureIds.push(c.id);
      }
      // Ensure all cultures have barcode assignments
      if (cultureIds.length) {
        assignBarcodes(db, 'culture', cultureIds);
      }
    }

    // ── Manual Tasks (replace all) ──
    if (_section(incoming, 'manualTasks', allowEmpty)) {
      db.prepare('DELETE FROM manual_tasks').run();
      const ins = db.prepare(
        'INSERT INTO manual_tasks(text, priority, done, created, assignee, due_date, due_time, due_end_time, description, caldav_uid, caldav_synced, private, recurrence, recurrence_until) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const t of incoming.manualTasks) {
        ins.run(
          t.text,
          t.priority || 'med',
          t.done ? 1 : 0,
          t.created,
          t.assignee || null,
          t.dueDate || null,
          t.dueTime || null,
          t.dueEndTime || null,
          t.description || null,
          cleanCaldavUid(t.caldavUid),
          t.caldavSynced || null,
          t.private ? 1 : 0,
          t.recurrence || null,
          t.recurrenceUntil || null
        );
      }
    }

    // ── Team Members ──
    if (_section(incoming, 'teamMembers', allowEmpty)) {
      db.prepare('DELETE FROM team_members').run();
      const ins = db.prepare('INSERT INTO team_members(name, role, added) VALUES(?, ?, ?)');
      for (const m of incoming.teamMembers) {
        ins.run(m.name, m.role || null, m.added);
      }
    }

    // ── Inventory (config only — stock is managed via delta endpoints) ──
    if (incoming.inventory) {
      const inv = incoming.inventory;
      const thresh = inv.thresholds || {};
      const avg = inv.avgComposition || {};
      const lt = inv.labThresholds || {};
      db.prepare(
        `
        UPDATE inventory SET
          thresh_hardwood=?, thresh_wheatbran=?, thresh_gypsum=?, thresh_grain=?,
          avg_hw_pct=?, avg_wb_pct=?, avg_rh_pct=?, avg_bag_kg=?, avg_grain_bag_kg=?, avg_grain_rh_pct=?,
          lab_thresh_mc=?, lab_thresh_pd=?, lab_thresh_lc=?, lab_thresh_g2g=?, lab_thresh_gs=?, lab_thresh_sy=?
        WHERE id=1
      `
      ).run(
        (thresh.hardwood && thresh.hardwood.minKg) ?? 50,
        (thresh.wheatbran && thresh.wheatbran.minKg) ?? 20,
        (thresh.gypsum && thresh.gypsum.minKg) ?? 5,
        (thresh.grain && thresh.grain.minKg) ?? 10,
        avg.hwPct ?? 75,
        avg.wbPct ?? 25,
        avg.rhPct ?? 63,
        avg.bagKg ?? 3,
        avg.grainBagKg ?? 1,
        avg.grainRhPct ?? 52,
        lt.MC ?? 0,
        lt.PD ?? 0,
        lt.LC ?? 0,
        lt.G2G ?? 0,
        lt.GS ?? 0,
        lt.SY ?? 0
      );
    }

    // Backups taken before v52 still carry an `assets` key (the removed
    // fixed-asset register). It is ignored rather than restored.

    // ── Calendar Events ──
    if (_section(incoming, 'calendarEvents', allowEmpty)) {
      const existingIds = new Set(
        db
          .prepare('SELECT id FROM calendar_events')
          .all()
          .map((r) => r.id)
      );
      const incomingIds = new Set(incoming.calendarEvents.map((e) => e.id));

      for (const id of existingIds) {
        if (!incomingIds.has(id)) {
          db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
        }
      }

      const upsert = db.prepare(`
        INSERT INTO calendar_events(id, title, description, start_date, end_date, all_day,
          start_time, end_time, category, color, caldav_uid, caldav_synced, created,
          recurrence, recurrence_until, team_assignees, exception_dates)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, description=excluded.description, start_date=excluded.start_date,
          end_date=excluded.end_date, all_day=excluded.all_day, start_time=excluded.start_time,
          end_time=excluded.end_time, category=excluded.category, color=excluded.color,
          caldav_uid=excluded.caldav_uid, caldav_synced=excluded.caldav_synced, created=excluded.created,
          recurrence=excluded.recurrence, recurrence_until=excluded.recurrence_until,
          team_assignees=excluded.team_assignees,
          exception_dates=excluded.exception_dates
      `);
      for (const e of incoming.calendarEvents) {
        upsert.run(
          e.id,
          e.title,
          e.description || null,
          e.startDate,
          e.endDate || null,
          e.allDay ? 1 : 0,
          e.startTime || null,
          e.endTime || null,
          e.category || 'custom',
          e.color || null,
          e.caldavUid || null,
          e.caldavSynced || null,
          e.created,
          e.recurrence || null,
          e.recurrenceUntil || null,
          serializeTeamAssignees(e.teamAssignees),
          serializeExceptionDates(e.exceptionDates)
        );
      }
      // Sync assignees
      db.prepare('DELETE FROM calendar_event_assignees').run();
      const insAssignee = db.prepare('INSERT OR IGNORE INTO calendar_event_assignees(event_id, user_id) VALUES(?, ?)');
      for (const e of incoming.calendarEvents) {
        if (e.assignees && e.assignees.length) {
          for (const a of e.assignees) insAssignee.run(e.id, a.userId);
        }
      }
    }

    // ── Zones & Racks ──
    if (_section(incoming, 'zones', allowEmpty)) {
      const existingZoneIds = new Set(
        db
          .prepare('SELECT id FROM zones')
          .all()
          .map((r) => r.id)
      );
      const existingRackIds = new Set(
        db
          .prepare('SELECT id FROM racks')
          .all()
          .map((r) => r.id)
      );
      const incomingZoneIds = new Set(incoming.zones.map((z) => z.id));
      const incomingRackIds = new Set(incoming.zones.flatMap((z) => (z.racks || []).map((r) => r.id)));

      // Delete racks removed from zones that still exist
      for (const id of existingRackIds) {
        if (!incomingRackIds.has(id)) {
          db.prepare('DELETE FROM racks WHERE id = ?').run(id);
        }
      }
      // Delete zones missing from incoming (cascades remaining racks)
      for (const id of existingZoneIds) {
        if (!incomingZoneIds.has(id)) {
          db.prepare('DELETE FROM zones WHERE id = ?').run(id);
        }
      }

      const upsertZone = db.prepare(`
        INSERT INTO zones(id, name, role, color, sort_order, created)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, role=excluded.role, color=excluded.color,
          sort_order=excluded.sort_order, created=excluded.created
      `);
      const zoneIds = [];
      const rackIds = [];
      for (const z of incoming.zones) {
        upsertZone.run(z.id, z.name, z.role, z.color, z.sortOrder || 0, z.created || new Date().toISOString());
        zoneIds.push(z.id);
      }

      const upsertRack = db.prepare(`
        INSERT INTO racks(id, zone_id, sort_order, created)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          zone_id=excluded.zone_id, sort_order=excluded.sort_order, created=excluded.created
      `);
      // Shelves and species (v122) only when the payload carries them: an older
      // backup or client has neither, and must not reset what was set since.
      const setLevels = db.prepare('UPDATE racks SET levels = ? WHERE id = ?');
      const setRackStrain = db.prepare('UPDATE racks SET strain_id = ? WHERE id = ?');
      for (const z of incoming.zones) {
        for (const r of z.racks || []) {
          upsertRack.run(r.id, z.id, r.sortOrder || 0, r.created || new Date().toISOString());
          if (r.levels !== undefined) setLevels.run(Math.max(0, parseInt(r.levels, 10) || 0), r.id);
          if (r.strainId !== undefined) setRackStrain.run(r.strainId ? Number(r.strainId) : null, r.id);
          rackIds.push(r.id);
        }
      }
      // Ensure all zones and racks have barcode assignments
      if (zoneIds.length) assignBarcodes(db, 'zone', zoneIds);
      if (rackIds.length) assignBarcodes(db, 'rack', rackIds);
    }

    // ── CalDAV Config ──
    if (incoming.caldav) {
      const c = incoming.caldav;
      db.prepare(`UPDATE caldav_config SET enabled=? WHERE id=1`).run(c.enabled ? 1 : 0);
    }
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ── Backup ───────────────────────────────────────────────────

// R-16: pre-flight disk-space check. VACUUM INTO with no free space leaves
// a half-written file behind and fails part-way through, so we'd rather
// fail loudly upfront. Node's fs.statfsSync was added in 18.15 but is not
// fully available on Windows in all Node 22 builds — treat any throw from
// statfsSync as "platform doesn't support this; log and continue".
function checkDiskSpace(targetPath, requiredBytes) {
  try {
    const dir = path.dirname(path.resolve(targetPath));
    const stats = fs.statfsSync(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (free < requiredBytes) {
      throw new Error(
        'Insufficient disk space: ' +
          Math.round(free / 1e6) +
          'MB free, ' +
          Math.round(requiredBytes / 1e6) +
          'MB required'
      );
    }
    return { free, required: requiredBytes, ok: true };
  } catch (e) {
    if (e.message && e.message.startsWith('Insufficient')) throw e;
    // statfsSync not supported (older Node, Windows without polyfill): skip.
    return { free: null, required: requiredBytes, ok: true, skipped: true, reason: e.message };
  }
}

function backupDb(db, destPath) {
  // The target goes in as a bound parameter, so no path is ever SQL text and
  // none needs refusing. VACUUM INTO takes any expression for its file name.
  // It used to be spliced in as a quoted literal behind a whitelist of plain
  // ASCII characters, and that whitelist refused every installation whose path
  // had an umlaut, a bracket, an ampersand or an 8.3 "~" in it: the nightly
  // backup failed there every night, and so did every update snapshot.
  if (typeof destPath !== 'string' || !destPath.length) {
    throw new Error('Backup path required');
  }
  // R-16: pre-flight disk-space check. Require ~3x the current DB size: the
  // VACUUM target file is up to 1x, plus headroom for SQLite's own working
  // copy. Errors here surface as backup failures rather than corrupting the
  // primary DB.
  try {
    const dbFile = db._mpDbPath || null;
    if (dbFile && fs.existsSync(dbFile)) {
      const dbSize = fs.statSync(dbFile).size;
      checkDiskSpace(destPath, 3 * dbSize);
    }
  } catch (spaceErr) {
    if (spaceErr.message && spaceErr.message.startsWith('Insufficient')) {
      throw spaceErr;
    }
    // Other errors from the space check (e.g. statSync race) shouldn't
    // block the backup itself — fall through to VACUUM.
  }
  db.prepare('VACUUM INTO ?').run(destPath);
  return Promise.resolve();
}

// ── Update CalDAV UID on a task after sync ──
function updateTaskCaldavUid(db, text, created, uid, synced) {
  // Same rule as the other two stores: a uid we would refuse to write is not
  // worth keeping. This one is reached by push-one's private+unassigned branch,
  // where writeIcsFile never runs and so never had a chance to object.
  db.prepare('UPDATE manual_tasks SET caldav_uid = ?, caldav_synced = ? WHERE text = ? AND created = ?').run(
    cleanCaldavUid(uid),
    synced,
    text,
    created
  );
  incrementDataVersion(db);
}

// ── Update batch due date (for calendar drag or CalDAV bidirectional sync) ──
function updateBatchDue(db, batchId, newDueISO) {
  const batch = db.prepare('SELECT created FROM batches WHERE batch_id = ?').get(batchId);
  if (!batch) return;
  const created = new Date(batch.created);
  const newDue = new Date(newDueISO);
  const newDays = Math.max(1, Math.round((newDue - created) / 86400000));
  db.prepare('UPDATE batches SET due = ?, days = ? WHERE batch_id = ?').run(newDueISO, newDays, batchId);
  incrementDataVersion(db);
}

// ── Update task due date (for calendar drag or CalDAV bidirectional sync) ──
function updateTaskDueDate(db, caldavUid, newDueDate) {
  // I-15: bump SEQUENCE so the change propagates to CalDAV clients.
  db.prepare(
    'UPDATE manual_tasks SET due_date = ?, caldav_synced = NULL, sequence = sequence + 1 WHERE caldav_uid = ?'
  ).run(newDueDate, caldavUid);
  incrementDataVersion(db);
}

// ── Read only CalDAV config (lightweight, for auth checks) ──
function readCaldavConfig(db) {
  const cal = db.prepare('SELECT * FROM caldav_config WHERE id = 1').get();
  if (!cal) return { enabled: false };
  return {
    enabled: cal.enabled === 1
  };
}

// ── Auth helpers ────────────────────────────────────────────
// S-14: account passwords used crypto.scryptSync's defaults — N=16384, about
// 16 MB and 30-50 ms — while the backup KDF a few hundred lines away in
// server.js already used N=131072. OWASP's current floor for scrypt is N=2^17,
// so the accounts were the weakest KDF in the codebase and the backup file the
// strongest, which is backwards.
//
// The parameters live in the salt column rather than in a new column or a
// migration: a salt written by this version carries the "s2$" prefix, one
// written before it is bare hex. Both formats verify, so nothing is locked out,
// and a row upgrades itself the next time its owner logs in. Because the marker
// travels with the row there is no way to apply the wrong cost to a hash.
//
// maxmem has to be raised explicitly — 128 * N * r is 128 MB here, well over
// Node's 32 MB default, and scryptSync throws rather than degrading.
const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 };
const SCRYPT_SALT_PREFIX = 's2$';

function scryptFor(password, salt) {
  return String(salt).startsWith(SCRYPT_SALT_PREFIX)
    ? crypto.scryptSync(password, salt, 64, SCRYPT_PARAMS)
    : crypto.scryptSync(password, salt, 64); // pre-S-14 row: Node's defaults
}

/** Hash a password with the current parameters. Returns { salt, hash } as stored. */
function hashPassword(password) {
  const salt = SCRYPT_SALT_PREFIX + crypto.randomBytes(16).toString('hex');
  return { salt, hash: scryptFor(password, salt).toString('hex') };
}

/** True when the stored row predates the current parameters and should be re-hashed. */
function passwordNeedsUpgrade(salt) {
  return !String(salt || '').startsWith(SCRYPT_SALT_PREFIX);
}

// S-18: the URL segment a user's personal CalDAV calendar lives at. This lives
// in db.js rather than server.js because createUser is what has to enforce it:
// /[^a-z0-9]+/ collapses '.', '_' and '-' to the same character, so bob.smith,
// bob_smith, bob-smith and Bob.Smith all produce the slug "bob-smith" — and
// checkCalendarAccess grants access on nothing more than a slug match. Two such
// accounts could read and write each other's personal calendar. createUser
// already rejected case-insensitive exact duplicates; it did not know about
// this weaker equality. The naming drift that produces it (erika.muster one
// month, erika_muster the next) is exactly what happens in practice.
function caldavSlug(username) {
  return String(username)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
}

/** Usernames that share a CalDAV slug. Empty on a healthy database. */
function findCaldavSlugCollisions(db) {
  const bySlug = new Map();
  for (const r of db.prepare('SELECT username FROM users').all()) {
    const slug = caldavSlug(r.username);
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(r.username);
  }
  return [...bySlug.entries()].filter(([, names]) => names.length > 1).map(([slug, names]) => ({ slug, names }));
}

function createUser(db, username, password, role) {
  // Login matches usernames case-insensitively (getUserByUsernameCaseInsensitive),
  // but the column's UNIQUE is case-sensitive. Without this guard 'Admin' could
  // be created alongside 'admin' and the ambiguous lookup would lock one of them
  // out. Reject case-insensitive duplicates up front.
  if (db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(username)) {
    throw new Error('Username already exists');
  }
  // S-18: and reject one that collides under the weaker CalDAV equality too.
  const slug = caldavSlug(username);
  const clash = db
    .prepare('SELECT username FROM users')
    .all()
    .find((u) => caldavSlug(u.username) === slug);
  if (clash) {
    throw new Error('Username conflicts with existing user: ' + clash.username + ' (same CalDAV calendar name)');
  }
  const { salt, hash } = hashPassword(password);
  const created = new Date().toISOString();
  db.prepare('INSERT INTO users(username, hash, salt, role, created) VALUES(?, ?, ?, ?, ?)').run(
    username,
    hash,
    salt,
    role || 'user',
    created
  );
  return { username, role: role || 'user', created };
}

function getUserByUsername(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
}

function getUserByUsernameCaseInsensitive(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
}

function verifyPassword(storedHash, salt, password) {
  const a = Buffer.from(storedHash, 'hex');
  const b = scryptFor(password, salt);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// S-15: sessions.token used to hold the very bytes the browser holds, so a
// single read of the database file — a stray backup, a filesystem snapshot, an
// ops copy handed to somebody for debugging — was every live session for up to
// seven days. The MCP token in the same schema was already stored as a SHA-256
// hash and compared with timingSafeEqual; sessions never got the same
// treatment. A plain digest is right here (unlike for passwords): the token is
// 32 bytes of CSPRNG output, so there is nothing to brute-force and nothing a
// KDF would add, and the lookup stays a single indexed equality.
function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId) {
  // Enforce session limit per user — evict oldest when at cap
  const count = db.prepare('SELECT COUNT(*) as count FROM sessions WHERE user_id = ?').get(userId).count;
  if (count >= MAX_SESSIONS_PER_USER) {
    db.prepare(
      `DELETE FROM sessions WHERE token IN (
      SELECT token FROM sessions WHERE user_id = ? ORDER BY created ASC LIMIT ?
    )`
    ).run(userId, count - MAX_SESSIONS_PER_USER + 1);
  }
  const token = crypto.randomBytes(32).toString('hex');
  const created = new Date().toISOString();
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  // The row stores the hash; the caller gets the token, once, for the cookie.
  db.prepare('INSERT INTO sessions(token, user_id, created, expires) VALUES(?, ?, ?, ?)').run(
    hashSessionToken(token),
    userId,
    created,
    expires
  );
  return token;
}

// Kachel-Reihenfolge je Benutzer. Der Server kennt die Kacheln nicht; er nimmt
// eine kurze Liste kurzer Kürzel an und gibt sie unverändert zurück — was davon
// eine Kachel ist, entscheidet die Oberfläche (wkTileOrder in app.js).
const TILE_ORDER_MAX = 20;
function normTileOrder(order) {
  if (!Array.isArray(order) || order.length > TILE_ORDER_MAX) return null;
  if (!order.every((id) => typeof id === 'string' && /^[a-z]{1,20}$/.test(id))) return null;
  return [...new Set(order)];
}
function getUserTileOrder(db, userId) {
  const row = db.prepare('SELECT tile_order FROM users WHERE id = ?').get(userId);
  if (!row || !row.tile_order) return null;
  try {
    return normTileOrder(JSON.parse(row.tile_order));
  } catch (_) {
    return null;
  }
}
function setUserTileOrder(db, userId, order) {
  const clean = order === null ? null : normTileOrder(order);
  if (order !== null && !clean) throw new Error('invalid tile order');
  db.prepare('UPDATE users SET tile_order = ? WHERE id = ?').run(clean ? JSON.stringify(clean) : null, userId);
  return clean;
}

function getSession(db, token) {
  // s.token is deliberately not selected — it is a hash now, and no caller
  // wanted it. Returning it would only invite somebody to treat it as the
  // cookie value again.
  return db
    .prepare(
      `SELECT s.user_id, s.expires, u.username, u.role, u.can_ship, u.can_release, u.can_mix
     FROM sessions s JOIN users u ON s.user_id = u.id
     WHERE s.token = ? AND s.expires > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .get(hashSessionToken(token));
}

function deleteSession(db, token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(hashSessionToken(token));
}

// Every credential that speaks for one user: browser sessions, OAuth access
// and refresh tokens, and any authorization code not yet exchanged. Kept in one
// place because there are three callers and forgetting one of the tables is
// exactly the bug S-11 was.
function deleteAuthArtifactsNoTxn(db, userId) {
  db.prepare('DELETE FROM oauth_tokens WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM oauth_codes WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  // S-25: CalDAV app passwords go too. They are deliberately independent of the
  // account password day to day — that is the whole point of them — but a
  // password change is the response to "this account may be compromised", and
  // somebody who had the account could have minted one. The cost is re-adding
  // the calendar on each device, which is the same trade every provider makes.
  db.prepare('DELETE FROM caldav_app_passwords WHERE user_id = ?').run(userId);
}

// S-11: a password change is the standard answer to "my account may be
// compromised", so it has to end every way in. Deleting the sessions alone left
// an attacker's OAuth access token valid for another hour and their refresh
// token for 30 days — and /mcp accepts a refresh-minted token with the victim's
// live role, admin included. Transactional so a failure halfway cannot leave
// the sessions gone and the tokens alive.
function revokeUserCredentials(db, userId) {
  db.exec('BEGIN');
  try {
    deleteAuthArtifactsNoTxn(db, userId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// After a backup is restored: the same grants as above, for every account.
// A backup holds them like any other row, so a session or a refresh token
// revoked after it was taken came back with the restore. CalDAV app passwords
// stay: they are secrets the backup holds like passwords, not grants, and the
// restore tells the admin about them instead.
function revokeAllCredentials(db) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM oauth_tokens').run();
    db.prepare('DELETE FROM oauth_codes').run();
    db.prepare('DELETE FROM sessions').run();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function deleteExpiredSessions(db) {
  db.prepare("DELETE FROM sessions WHERE expires < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')").run();
}

// R-10: periodic cleanup helpers (called from server.js setInterval).
// Both return the count of rows deleted so the caller can log totals.
function cleanupExpiredSessions(db) {
  const info = db.prepare("DELETE FROM sessions WHERE expires < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')").run();
  return info.changes;
}

function cleanupOldNotifications(db) {
  // Hold read notifications 30 days, then GC. Unread notifications are kept
  // forever so users don't lose anything they haven't seen.
  const info = db.prepare("DELETE FROM notifications WHERE read = 1 AND created < datetime('now', '-30 days')").run();
  return info.changes;
}

// ── Notifications ──
function createNotification(db, { userId, type, title, body, linkType, linkId }) {
  if (!userId || !type || !title) throw new Error('createNotification: userId, type, title required');
  const info = db
    .prepare(
      `INSERT INTO notifications(user_id, type, title, body, link_type, link_id, created, read)
       VALUES(?, ?, ?, ?, ?, ?, ?, 0)`
    )
    .run(userId, type, title, body || null, linkType || null, linkId || null, new Date().toISOString());
  return info.lastInsertRowid;
}

// S-20: like createNotification, but a no-op when that user already has an
// unread notification pointing at the same thing.
//
// /api/channels/ebay/deletion is unauthenticated by necessity — eBay calls it
// from its own infrastructure, and the POST carries no signature this server
// verifies yet. findCustomerByIdentity falls back to matching on email, so
// anyone who knows a customer's email address could send that notification
// repeatedly and get one row per admin per request. The handler deliberately
// does not erase anything, so the rows were the whole effect: a notification
// list buried under duplicates, which is how a real one gets missed.
//
// Unread is the right key rather than "ever seen": a second request about a
// customer whose first is still sitting unread adds nothing, while a request
// arriving after the admin has dealt with the last one is a new event and
// should say so.
function createNotificationOnce(db, payload) {
  const { userId, type, linkType, linkId } = payload || {};
  if (userId && type) {
    // `IS` rather than `=` so a NULL link matches a NULL link.
    const existing = db
      .prepare(
        `SELECT id FROM notifications
          WHERE user_id = ? AND type = ? AND read = 0 AND dismissed = 0 AND link_type IS ? AND link_id IS ?`
      )
      .get(userId, type, linkType || null, linkId || null);
    if (existing) return existing.id;
  }
  return createNotification(db, payload);
}

function listNotifications(db, userId, limit = 20) {
  const lim = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
  return db
    .prepare(
      // id DESC breaks ties when two rows share a created timestamp
      // (notifications inserted in the same millisecond).
      `SELECT id, user_id AS userId, type, title, body, link_type AS linkType, link_id AS linkId, created, read
       FROM notifications
       WHERE user_id = ? AND dismissed = 0
       ORDER BY created DESC, id DESC
       LIMIT ?`
    )
    .all(userId, lim);
}

function countUnreadNotifications(db, userId) {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0 AND dismissed = 0')
    .get(userId);
  return row ? row.c : 0;
}

// Erledigt: aus der Glocke weg, nur die eigenen. undo=true holt sie zurueck
// (gelesen bleiben sie, gesehen hat man sie ja). Gibt die Anzahl zurueck.
function dismissNotifications(db, userId, ids, undo = false) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const placeholders = ids.map(() => '?').join(',');
  const set = undo ? 'dismissed = 0' : 'dismissed = 1, read = 1';
  const info = db
    .prepare(`UPDATE notifications SET ${set} WHERE user_id = ? AND id IN (${placeholders})`)
    .run(userId, ...ids);
  return info.changes;
}

// Die Sache hinter einer Meldung ist erledigt (nachproduziert, gedeckt): bei
// allen aus der Glocke, nicht nur bei dem, der es getan hat.
function dismissNotificationsFor(db, type, linkType, linkId) {
  return db
    .prepare(
      `UPDATE notifications SET dismissed = 1, read = 1
        WHERE type = ? AND link_type IS ? AND link_id IS ? AND dismissed = 0`
    )
    .run(type, linkType, linkId).changes;
}

function markNotificationsRead(db, userId, ids) {
  if (ids == null) {
    // Mark all unread as read
    const info = db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0').run(userId);
    return info.changes;
  }
  if (!Array.isArray(ids) || !ids.length) return 0;
  const placeholders = ids.map(() => '?').join(',');
  const info = db
    .prepare(`UPDATE notifications SET read = 1 WHERE user_id = ? AND id IN (${placeholders})`)
    .run(userId, ...ids);
  return info.changes;
}

function countUsers(db) {
  return db.prepare('SELECT COUNT(*) as count FROM users').get().count;
}

function listUsers(db) {
  return db.prepare('SELECT id, username, role, can_ship, can_release, can_mix, created FROM users ORDER BY id').all();
}

/**
 * The same list with everything a non-admin has no business reading removed.
 *
 * What is left is what an assignee picker needs and nothing else. Kept here
 * rather than spelled out at each caller: GET /api/usernames and the MCP
 * list_users tool both want it, and two copies of a projection like this is how
 * one of them quietly stops matching after a column is added. It is an
 * allowlist for the same reason — a new users column is invisible to it until
 * somebody decides otherwise.
 */
function listUsersPublic(db) {
  return listUsers(db).map((u) => ({ id: u.id, username: u.username }));
}

function deleteUser(db, userId) {
  // I-16: clean up all auth artifacts so a freshly-recycled user_id can't
  // inherit OAuth grants/tokens/sessions from the deleted account. Wrap in
  // a transaction so a partial failure doesn't leave dangling tokens.
  db.exec('BEGIN');
  try {
    deleteAuthArtifactsNoTxn(db, userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function updateUserPassword(db, userId, hash, salt) {
  db.prepare('UPDATE users SET hash = ?, salt = ? WHERE id = ?').run(hash, salt, userId);
}

// Grant/revoke the per-user shipping capability (admins always qualify regardless).
function setUserCanShip(db, userId, canShip) {
  db.prepare('UPDATE users SET can_ship = ? WHERE id = ?').run(canShip ? 1 : 0, userId);
  incrementDataVersion(db);
}

// Grant/revoke the per-user release capability (admins always qualify regardless).
function setUserCanRelease(db, userId, canRelease) {
  db.prepare('UPDATE users SET can_release = ? WHERE id = ?').run(canRelease ? 1 : 0, userId);
  incrementDataVersion(db);
}

// Grant/revoke saving substrate mixes (admins always qualify regardless).
function setUserCanMix(db, userId, canMix) {
  db.prepare('UPDATE users SET can_mix = ? WHERE id = ?').run(canMix ? 1 : 0, userId);
  incrementDataVersion(db);
}

// Wer Mischungen speichern, umbenennen und wieder entfernen darf: ein Admin,
// oder wem ein Admin das Recht gab. Nur die 1 zählt, wie bei mayRelease.
function mayMix(actor) {
  if (!actor) return false;
  return actor.role === 'admin' || actor.can_mix === 1;
}

function resetUserPassword(db, userId, newPassword) {
  const { salt, hash } = hashPassword(newPassword);
  db.prepare('UPDATE users SET hash = ?, salt = ? WHERE id = ?').run(hash, salt, userId);
}

// ── Atomic CRUD functions ───────────────────────────────────

// -- Batches --
// `deltas` is an optional array of { mat, deltaKg, type, ref } applied inside
// the same transaction as the batch + bag inserts. Atomicity guarantee: if
// any delta or insert fails, the batch row, bag rows, inventory mutations,
// and inventory_log entries are all rolled back.
// ─── Substrate batches (v67) ──────────────────────────────────────────
// Two levels, because that is how the substrate actually moves. A mix is made
// once, in bulk, from raw materials — that is the only step that touches the
// shelf. Bags are then portioned out of that mix, possibly for several species,
// and cost nothing further except the spawn they are inoculated with.
//
// Everything below keeps those two apart: computeMixBatch prices a mix,
// createSubstrateBatch books it, and drawSubstrate moves kilograms out of it.

// Price a mix. `rec` is a blend, not a species — the substrate does not know
// what will be grown in it. Spawn is deliberately absent: it belongs to the bag
// batch, where the species is finally known.
//
// The subtlety is `residualPct`. Bagged pellets and bran already carry moisture,
// so reaching a target hydration takes more dry mix than (1 - moisture) implies.
// Leaving it out under-books every run by roughly 8% — on a large mix that is
// several kilos of pellets and bran that never leave the books.
function computeMixBatch(rec, targetKg, opts) {
  const num = (v, def) => (Number.isFinite(+v) ? +v : def);
  const target = num(targetKg, 0);
  if (!(target > 0)) throw new Error('Zielmenge muss groesser als 0 kg sein');
  const o = opts || {};
  const R0 = num(o.residualPct, 9) / 100;
  const flow = num(o.flowLmin, 10);

  const bran = num(rec.branPct, 0) / 100;
  const corn = num(rec.cornPct, 0) / 100;
  // Sojaschalen wie Kleie: ein Teil der Trockenmischung, nicht obendrauf.
  const soy = num(rec.soyhullPct, 0) / 100;
  const gyp = num(rec.gypsumPct, 0) / 100;
  // Calciumcarbonat wie Gips: ein Anteil der Trockenmischung, obendrauf.
  const calc = num(rec.calciumPct, 0) / 100;
  // Calciumhydroxid ebenso. Es hat keinen Bestand im Lager: es geht um Gramm,
  // und ein Rohstoff ohne eingetragenen Bestand wuerde jeden Ansatz als
  // "Lager reicht nicht" melden.
  const hyd = num(rec.hydroxidePct, 0) / 100;
  const moist = num(rec.moisturePct, 0) / 100;

  // Pellets are the remainder so the shares can never total anything but
  // 100%. A blend that leaves nothing over is a data error, not a 0 kg order.
  // The base is whatever the blend is not: pellets on a hardwood recipe, coir
  // on a CVG one. Taking the remainder rather than storing it keeps the shares
  // from drifting into a blend that does not total 100%.
  const baseMat = (rec.substrate || 'holzkleie') === 'cvg' ? 'coir' : 'hardwood';
  const pelletShare = 1 - bran - corn - soy;
  if (pelletShare <= 0) {
    throw new Error(
      'Kleie, Maismehl und Sojaschalen ergeben ' +
        ((bran + corn + soy) * 100).toFixed(0) +
        '% — kein Anteil fuer Pellets uebrig'
    );
  }
  if (!(moist > 0 && moist < 1)) throw new Error('Zielfeuchte muss zwischen 0 und 100 % liegen');
  // Jeder Rohstoff bringt seine eigene Restfeuchte mit: die Kleie ihre, alles
  // andere (Pellets bzw. Kokos, Mais, Sojaschalen) die der Pellets. Gerechnet
  // wird mit dem gewogenen Mittel ueber die Trockenmischung; ohne Kleie-Wert ist
  // es R0.
  const Rbran = o.residualBranPct == null || o.residualBranPct === '' ? R0 : num(o.residualBranPct, R0 * 100) / 100;
  const R = R0 + bran * (Rbran - R0);
  const denom = 1 + gyp + calc + hyd - R;
  if (!(denom > 0)) throw new Error('Restfeuchte zu hoch fuer dieses Rezept');

  const dryKg = (target * (1 - moist)) / denom;
  const waterL = target - dryKg * (1 + gyp + calc + hyd);
  // Negative water means the delivery is already wetter than the recipe target.
  // Clamping silently would hand over a mix that cannot reach spec.
  if (waterL < 0) {
    throw new Error(
      'Zielfeuchte ' +
        (moist * 100).toFixed(1) +
        ' % liegt unter der Restfeuchte der Sackware (' +
        (R * 100).toFixed(1) +
        ' %)'
    );
  }

  const pelletsKg = dryKg * pelletShare;
  const branKg = dryKg * bran;
  const cornKg = dryKg * corn;
  const soyhullKg = dryKg * soy;
  const gypsumKg = dryKg * gyp;
  const calciumKg = dryKg * calc;
  const hydroxideKg = dryKg * hyd;

  const deltas = [];
  const push = (mat, kg) => {
    if (kg > 0) deltas.push({ mat, deltaKg: -kg, type: 'mix' });
  };
  push(baseMat, pelletsKg);
  push('wheatbran', branKg);
  push('corn', cornKg);
  push('soyhull', soyhullKg);
  push('gypsum', gypsumKg);
  push('calcium', calciumKg);

  return {
    targetKg: target,
    dryKg,
    pelletsKg,
    branKg,
    cornKg,
    soyhullKg,
    gypsumKg,
    calciumKg,
    hydroxideKg,
    waterL,
    // What the mix will actually measure once the residual moisture is in it —
    // the figure to check the halogen analyser against, not the recipe target.
    // Named so the card and the detail view can label the line honestly rather
    // than always calling it pellets.
    baseMat,
    moisturePct: ((waterL + dryKg * R) / target) * 100,
    waterMinutes: flow > 0 ? waterL / flow : 0,
    // Die Anteile so, wie sie eingegeben wurden, nicht aus den Brüchen zurück-
    // gerechnet: (1 − 0,1 − 0,35) · 100 ergab 55,00000000000001, und so stand es
    // dann am Ansatz und an jeder Charge daraus.
    hardwoodPct: 100 - num(rec.branPct, 0) - num(rec.cornPct, 0) - num(rec.soyhullPct, 0),
    wheatbranPct: num(rec.branPct, 0),
    cornPct: num(rec.cornPct, 0),
    soyhullPct: num(rec.soyhullPct, 0),
    gypsumPct: num(rec.gypsumPct, 0),
    calciumPct: num(rec.calciumPct, 0),
    hydroxidePct: num(rec.hydroxidePct, 0),
    rhPct: num(rec.moisturePct, 0),
    deltas
  };
}

// Ein Rezept mit den Zahlen, die im Ansatz-Formular stehen.
//
// Das Rezept der Sorte war bisher die Vorschrift: wer einmal anders mischen
// wollte, musste das Rezept der Sorte umschreiben — und damit jeden künftigen
// Ansatz mit. Ein einzelner Versuchsansatz kostete also eine Änderung an der
// Sorte und eine zweite, um sie zurückzunehmen; die zweite vergisst man.
//
// Jetzt ist das Rezept die Vorlage, und der Ansatz darf davon abweichen. Was
// der Ansatz wirklich war, stand ohnehin schon in seinen eigenen Spalten
// (hardwood_pct, wheatbran_pct, … liegen seit jeher pro Ansatz in
// substrate_batches) — es gab nur keinen Weg, sie anders zu füllen als über die
// Sorte.
//
// Übernommen wird nur, was genannt ist; alles andere bleibt beim Rezept. Der
// Hartholzanteil steht nicht in der Liste, weil er keine Eingabe ist: er ist
// der Rest (1 − Kleie − Mais − Soja), und zwei Zahlen für dieselbe Größe driften.
function mixWithOverride(recipe, ov) {
  if (!ov || typeof ov !== 'object') return { recipe, adjusted: false };
  const out = { ...recipe };
  let adjusted = false;
  for (const k of ['branPct', 'cornPct', 'soyhullPct', 'gypsumPct', 'calciumPct', 'hydroxidePct', 'moisturePct']) {
    const v = ov[k];
    if (v == null || !Number.isFinite(+v)) continue;
    if (Math.abs(+v - (+recipe[k] || 0)) < 1e-9) continue;
    out[k] = +v;
    adjusted = true;
  }
  return { recipe: out, adjusted };
}

// Read a Sorte's recipe as a blend, plus the site-wide assumptions. Returns null
// when the Sorte has no usable recipe — Reishi and Cordyceps ship that way.
function getMixRecipe(db, strainId) {
  const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(strainId);
  if (!ms) throw new Error('Pilzsorte nicht gefunden');
  // A mix needs a hydration target; without one there is no arithmetic to do.
  // Gypsum is NOT required — CVG blends legitimately use none, and demanding it
  // reported a complete recipe as missing and sent the operator to re-enter one
  // that was already there.
  if (!(ms.rec_rh_pct > 0)) return null;
  const inv =
    db.prepare('SELECT residual_pct, residual_bran_pct, water_flow_lmin FROM inventory WHERE id=1').get() || {};
  return {
    strain: ms,
    recipe: {
      // Which base the blend is built on. Without it every mix was priced as
      // hardwood pellets, so a coir recipe drained the wrong shelf entirely.
      substrate: ms.rec_substrate || 'holzkleie',
      branPct: ms.rec_wheatbran_pct || 0,
      cornPct: ms.rec_corn_pct || 0,
      gypsumPct: ms.rec_gypsum_pct || 0,
      moisturePct: ms.rec_rh_pct || 0
    },
    spawnPct: ms.rec_spawn_pct || 0,
    blockKg: ms.rec_bag_kg || 0,
    opts: {
      residualPct: inv.residual_pct != null ? inv.residual_pct : 9,
      residualBranPct: inv.residual_bran_pct,
      flowLmin: inv.water_flow_lmin != null ? inv.water_flow_lmin : 10
    }
  };
}

// Read a stored mix (the recipes table) the same way. A Ansatz is species-
// neutral, so the form picks one of these rather than a Sorte; the Sorte path
// above stays for callers that still send recipeStrainId.
function getMixFromRecipe(db, recipeId) {
  const r = db.prepare('SELECT * FROM recipes WHERE id=?').get(recipeId);
  if (!r) throw new Error('Mischung nicht gefunden');
  if (!(r.rh_pct > 0)) return null;
  const inv =
    db.prepare('SELECT residual_pct, residual_bran_pct, water_flow_lmin FROM inventory WHERE id=1').get() || {};
  return {
    label: r.name,
    recipe: {
      substrate: 'holzkleie',
      branPct: r.wheatbran_pct || 0,
      cornPct: 0,
      soyhullPct: r.soyhull_pct || 0,
      gypsumPct: r.gypsum_pct || 0,
      calciumPct: r.calcium_pct || 0,
      hydroxidePct: r.hydroxide_pct || 0,
      moisturePct: r.rh_pct || 0
    },
    opts: {
      residualPct: inv.residual_pct != null ? inv.residual_pct : 9,
      residualBranPct: inv.residual_bran_pct,
      flowLmin: inv.water_flow_lmin != null ? inv.water_flow_lmin : 10
    }
  };
}

// Either source, one shape: { label, recipe, opts }. recipeId wins.
function resolveMix(db, b) {
  if (b.recipeId != null) return getMixFromRecipe(db, b.recipeId);
  const found = getMixRecipe(db, b.recipeStrainId);
  if (!found) return null;
  return {
    label: found.strain.name + ' (' + found.strain.kuerzel + ')',
    recipe: found.recipe,
    opts: found.opts,
    strainId: found.strain.id
  };
}

// Mix a batch of substrate. This is the only step that draws raw materials.
// Die Kennung, die der Ansatz wirklich bekommt. Das Telefon zählt die Ansätze
// des Tages in seiner eigenen Liste und schlägt die nächste Nummer vor; ist die
// Liste nicht aktuell (ein zweites Telefon hat eben gemischt, die Verbindung
// schlief), ist die Nummer schon vergeben. Bis hierher endete das in "UNIQUE
// constraint failed", nachdem man die Frage nach dem knappen Lager schon mit
// Ja beantwortet hatte — es sah aus, als verweigere das Lager den Ansatz. Jetzt
// nimmt der Server die nächste freie Nummer; die Quittung nennt sie.
// Caller holds the transaction.
function _freeSubId(db, wanted) {
  const taken = (id) => !!db.prepare('SELECT 1 FROM substrate_batches WHERE sub_id=?').get(id);
  if (!taken(wanted)) return wanted;
  const m = /^(.*-)(\d+)$/.exec(wanted);
  const stamm = m ? m[1] : wanted + '-';
  const breite = m ? m[2].length : 2;
  for (let n = m ? parseInt(m[2], 10) + 1 : 2; n < 10000; n++) {
    const id = stamm + String(n).padStart(breite, '0');
    if (!taken(id)) return id;
  }
  throw new Error('Keine freie Kennung für ' + wanted);
}

// Der Name, den der Mischende dem Ansatz gibt. Leer heißt: wie bisher nach der
// Mischung und ihren Abweichungen. Die Zahlen stehen ohnehin in eigenen
// Spalten, ein eigener Name verliert also nichts.
function _subNameOf(v) {
  if (v == null) return '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, 60);
}

function createSubstrateBatch(db, b, userId) {
  const found = resolveMix(db, b);
  if (!found) throw new Error('Diese Mischung hat noch keine Soll-Feuchte. Bitte zuerst im Rezept eintragen.');
  const adj = mixWithOverride(found.recipe, b.mix);
  const mix = computeMixBatch(adj.recipe, b.targetKg, found.opts);
  const label = _subNameOf(b.name) || mixLabel(found.label, found.recipe, mix);
  const water = waterPlan(db, mix.waterL, found.opts.flowLmin);
  const created = b.created || new Date().toISOString();
  // Dieselbe Anfrage noch einmal (doppelt geschickt, nach einem Zeitüberlauf
  // wiederholt): der Ansatz steht schon, nichts wird ein zweites Mal gebucht.
  const uuid = typeof b.clientUuid === 'string' && b.clientUuid ? b.clientUuid : null;
  if (uuid) {
    const da = db.prepare('SELECT sub_id, recipe_label FROM substrate_batches WHERE client_uuid=?').get(uuid);
    if (da) return { subId: da.sub_id, label: da.recipe_label, mix, water, replay: true };
  }
  db.exec('BEGIN');
  let subId = b.subId;
  try {
    subId = _freeSubId(db, b.subId);
    db.prepare(
      `INSERT INTO substrate_batches
         (sub_id, recipe_strain_id, recipe_label, target_kg, remaining_kg,
          hardwood_pct, wheatbran_pct, corn_pct, gypsum_pct, rh_pct,
          dry_kg, pellets_kg, bran_kg, corn_kg, gypsum_kg, water_l, moisture_pct,
          notes, created, status, water_now_l, calcium_pct, calcium_kg, steri_min,
          soyhull_pct, soyhull_kg, hydroxide_pct, hydroxide_kg, mix_ph, client_uuid)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      subId,
      found.strainId != null ? found.strainId : null,
      label,
      mix.targetKg,
      mix.targetKg,
      mix.hardwoodPct,
      mix.wheatbranPct,
      mix.cornPct,
      mix.gypsumPct,
      mix.rhPct,
      mix.dryKg,
      mix.pelletsKg,
      mix.branKg,
      mix.cornKg,
      mix.gypsumKg,
      mix.waterL,
      mix.moisturePct,
      b.notes || '',
      created,
      water.nowL,
      mix.calciumPct,
      mix.calciumKg,
      _steriMinOf(b.steriMin),
      mix.soyhullPct,
      mix.soyhullKg,
      mix.hydroxidePct,
      mix.hydroxideKg,
      _phOf(b.mixPh),
      uuid
    );
    for (const d of mix.deltas) {
      applyInventoryDeltaNoTxn(db, d.mat, d.deltaKg, 'mix', subId, userId || null);
    }
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { subId, label, mix, water };
}

// Der Name eines Ansatzes: das Rezept, und dahinter jede Zahl, in der er davon
// abweicht. Ohne das stuende in der Liste der Rezeptname ueber einer anderen
// Mischung, und zwei Ansaetze, die sich nur im Calciumcarbonat oder im Gips
// unterscheiden, saehen gleich aus — gerade die, die man vergleichen will.
// Calciumcarbonat und Calciumhydroxid stehen da, sobald der Ansatz davon
// anders nimmt als die Mischung vorsieht. Das Rezept einer Sorte kennt beide
// nicht; dort ist jede Menge eine Angabe dieses einen Ansatzes.
//
// Hier und nur hier gebaut. Die Vorschau gibt denselben Namen zurueck, damit
// Dialog, Formular und Liste nicht je ihre eigene Fassung pflegen.
function mixLabel(base, recipe, mix) {
  const r = recipe || {};
  const anders = (a, b) => Math.abs((+a || 0) - (+b || 0)) > 1e-9;
  const zahl = (v) => String(Math.round(v * 10) / 10).replace('.', ',');
  const teile = [];
  if (anders(mix.wheatbranPct, r.branPct) || anders(mix.cornPct, r.cornPct)) {
    teile.push(Math.round(mix.hardwoodPct) + '/' + Math.round(mix.wheatbranPct));
  }
  // Wie Gips beim Namen genannt: "50/0" sagte nicht, dass die andere Haelfte
  // Soja ist. Was sich an den Pellets mitaendert, folgt daraus.
  if (anders(mix.soyhullPct, r.soyhullPct)) teile.push('Soja ' + zahl(mix.soyhullPct) + ' %');
  if (anders(mix.gypsumPct, r.gypsumPct)) teile.push('Gips ' + zahl(mix.gypsumPct) + ' %');
  if (anders(mix.calciumPct, r.calciumPct)) teile.push('CaCO₃ ' + zahl(mix.calciumPct) + ' %');
  if (anders(mix.hydroxidePct, r.hydroxidePct)) teile.push('Ca(OH)₂ ' + zahl(mix.hydroxidePct) + ' %');
  if (anders(mix.rhPct, r.moisturePct)) teile.push(zahl(mix.rhPct) + ' % Feuchte');
  return (base || '') + teile.map((x) => ' · ' + x).join('');
}

// Sterilisierzeit in Minuten, oder null fuer "nicht eingetragen". Ein leeres
// Feld ist keine 0: 0 Minuten hiesse unsterilisiert.
function _steriMinOf(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error('Sterilisierzeit muss eine Zahl sein');
  if (n < 0 || n > 1440) throw new Error('Sterilisierzeit zwischen 0 und 1440 Minuten');
  return n;
}

// pH einer Charge, oder null fuer "nicht gemessen".
function _phOf(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error('pH muss eine Zahl sein');
  if (n < 0 || n > 14) throw new Error('pH liegt zwischen 0 und 14');
  return n;
}

function _mapSubstrateRow(r) {
  return {
    subId: r.sub_id,
    recipeStrainId: r.recipe_strain_id,
    recipeLabel: r.recipe_label,
    targetKg: r.target_kg,
    remainingKg: r.remaining_kg,
    usedKg: r.target_kg - r.remaining_kg,
    composition: {
      hardwoodPct: r.hardwood_pct,
      wheatbranPct: r.wheatbran_pct,
      cornPct: r.corn_pct,
      soyhullPct: r.soyhull_pct || 0,
      gypsumPct: r.gypsum_pct,
      calciumPct: r.calcium_pct || 0,
      hydroxidePct: r.hydroxide_pct || 0,
      rhPct: r.rh_pct
    },
    dryKg: r.dry_kg,
    pelletsKg: r.pellets_kg,
    branKg: r.bran_kg,
    cornKg: r.corn_kg,
    soyhullKg: r.soyhull_kg || 0,
    gypsumKg: r.gypsum_kg,
    calciumKg: r.calcium_kg || 0,
    hydroxideKg: r.hydroxide_kg || 0,
    // Am gemischten Substrat gemessen, vor dem Sterilisieren. phAvg weiter unten
    // ist der pH der Chargen beim Beimpfen, also danach.
    mixPh: r.mix_ph == null ? null : r.mix_ph,
    steriMin: r.steri_min == null ? null : r.steri_min,
    // Der pH der Chargen aus diesem Ansatz, gemessen beim Beimpfen: Mittel und
    // wie viele gemessen haben. Neben steriMin die Antwort auf "was macht die
    // Sterilisierzeit mit dem pH".
    phAvg: r.ph_avg == null ? null : r.ph_avg,
    phN: r.ph_n || 0,
    waterL: r.water_l,
    // moisturePct kommt aus dem Rezept — was der Ansatz treffen sollte.
    // actualRhPct ist, was jemand nachgemessen hat, und bleibt null, solange
    // niemand gemessen hat. Die beiden werden nie ineinander gerechnet.
    moisturePct: r.moisture_pct,
    actualRhPct: r.actual_rh_pct == null ? null : r.actual_rh_pct,
    actualRhAt: r.actual_rh_at || null,
    actualRhBy: r.actual_rh_by || null,
    actualWaterL: r.actual_water_l == null ? null : r.actual_water_l,
    waterNowL: r.water_now_l == null ? null : r.water_now_l,
    waterFactor: waterFactorOf(r),
    // Wie viele Beutel dieses Ansatzes im Autoklav geplatzt sind. 0 heisst
    // keiner, nicht "unbekannt" — siehe Migration 83.
    burstBags: r.burst_bags || 0,
    notes: r.notes || '',
    created: r.created,
    status: r.status
  };
}

// Everything a mix is: how it was made, what has come out of it, and what is
// left. The Chargen matter as much as the recipe — a mix that went wrong is
// diagnosed by what was made from it, not by re-reading its percentages.
function getSubstrateBatch(db, subId) {
  const row = db.prepare(SUBSTRATE_SELECT + ' WHERE s.sub_id=?').get(subId);
  if (!row) return null;
  const drawn = db
    .prepare(
      `SELECT batch_id, species, strain, strain_text, qty, bag_kg, substrate_kg, created, due, ph
         FROM batches WHERE substrate_batch_id=? ORDER BY created`
    )
    .all(row.id)
    .map((b) => ({
      batchId: b.batch_id,
      species: b.species,
      strain: b.strain_text || b.strain || '',
      qty: b.qty,
      bagKg: b.bag_kg,
      substrateKg: b.substrate_kg,
      created: b.created,
      due: b.due,
      ph: b.ph == null ? null : b.ph
    }));
  // What the mix actually took off the shelf, as booked — not as computed.
  const ledger = db
    .prepare(
      "SELECT mat, delta_kg AS deltaKg, time FROM inventory_log WHERE ref = ? AND type IN ('mix','mix-delete') ORDER BY id"
    )
    .all(subId);
  return { ..._mapSubstrateRow(row), drawn, ledger };
}

// A mix that went bad, or a remainder that got thrown out. No credit goes
// back to the shelf: the pellets were mixed and are gone either way. What
// changes is that it stops being offered to new Chargen and stops counting
// as substrate anybody can still use.
function writeOffSubstrateBatch(db, subId, note, userId) {
  db.exec('BEGIN');
  try {
    const row = db.prepare('SELECT * FROM substrate_batches WHERE sub_id=?').get(subId);
    if (!row) {
      db.exec('ROLLBACK');
      return false;
    }
    const lost = row.remaining_kg;
    // Who threw away 100 kg of substrate is worth knowing later, and it makes the
    // actor an argument this function actually uses rather than one it carries.
    const who = userId ? (db.prepare('SELECT username FROM users WHERE id=?').get(userId) || {}).username : null;
    const stamp =
      '[' +
      new Date().toISOString().slice(0, 10) +
      '] ' +
      (note || 'verworfen') +
      ' (' +
      lost.toFixed(1) +
      ' kg)' +
      (who ? ' — ' + who : '');
    db.prepare(
      "UPDATE substrate_batches SET status='written_off', remaining_kg=0, notes = CASE WHEN notes IS NULL OR notes='' THEN ? ELSE notes || ' · ' || ? END WHERE sub_id=?"
    ).run(stamp, stamp, subId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return { lostKg: lost };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Was beim Nachmessen herauskam.
//
// Getrennt von moisture_pct, das aus dem Rezept stammt und dort auch bleibt: der
// Ansatz ist gemischt, und was er treffen sollte, ändert sich nicht rückwirkend
// dadurch, dass er es nicht getroffen hat. Beide Zahlen nebeneinander sind die
// Auskunft — eine allein wäre nur wieder die halbe.
//
// Ein zweiter Aufruf überschreibt den Wert, statt eine Messreihe anzulegen: wer
// sich vertippt, will die Zahl korrigieren, und eine Historie von Tippfehlern
// beantwortet keine Frage, die jemand stellt. null löscht die Messung wieder.
// ── Wasser: lernen und zurueckhalten ─────────────────────────
// Die Rechnung kennt die Physik, aber nicht den Wasserzaehler, das Messgeraet
// und die Lieferung von heute. Jeder Ansatz, an dem jemand die gemessene
// Feuchte UND das tatsaechlich zugegebene Wasser eingetragen hat, sagt, wie
// viel Wasser das Ziel getroffen haette. Das Verhaeltnis zur Rechnung ist der
// Lernfaktor; der Median der letzten Ansaetze korrigiert den naechsten.
//
// Danach wird ein Teil zurueckgehalten: zu viel Wasser laesst sich nicht wieder
// herausholen, zu wenig laesst sich nach dem Messen nachgeben.
const WATER_HOLDBACK_DEFAULT_PCT = 10;
const WATER_LEARN_LAST = 5;

// Lernfaktor eines Ansatzes, oder null, wenn er nichts Belastbares sagt.
// Gerechnet wird mit dem, was gebucht ist (dry_kg, gypsum_kg): was die
// Trockenmischung an Wasser mitbrachte, ergibt sich aus gemessener Feuchte und
// zugegebenem Wasser; daraus folgt, welche Wassermenge das Ziel getroffen haette.
function waterFactorOf(r) {
  const W = r.actual_water_l;
  const a = r.actual_rh_pct / 100;
  const t = r.rh_pct / 100;
  if (!(W > 0) || !(r.water_l > 0) || !(r.dry_kg > 0) || !(a > 0 && a < 1) || !(t > 0 && t < 1)) return null;
  const solids = r.dry_kg + (r.gypsum_kg || 0) + (r.calcium_kg || 0) + (r.hydroxide_kg || 0);
  const ausMaterial = a * (solids + W) - W;
  const noetig = (t * solids - ausMaterial) / (1 - t);
  const f = noetig / r.water_l;
  // Ausserhalb dieses Bereichs ist eher eine Zahl vertippt als die Rechnung so
  // weit daneben; so ein Ansatz soll den naechsten nicht verbiegen.
  return Number.isFinite(f) && f >= 0.5 && f <= 1.5 ? f : null;
}

function learnedWaterFactor(db) {
  const rows = db
    .prepare(
      `SELECT water_l, dry_kg, gypsum_kg, calcium_kg, hydroxide_kg, rh_pct, actual_rh_pct, actual_water_l
         FROM substrate_batches
        WHERE actual_water_l > 0 AND actual_rh_pct IS NOT NULL ORDER BY created DESC LIMIT 50`
    )
    .all();
  const fs = [];
  for (const r of rows) {
    const f = waterFactorOf(r);
    if (f != null) fs.push(f);
    if (fs.length >= WATER_LEARN_LAST) break;
  }
  if (!fs.length) return { factor: 1, n: 0 };
  const sorted = fs.slice().sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  const factor = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { factor, n: fs.length };
}

// Was am Hahn zu tun ist: erst nowL, dann messen, dann hoechstens restL.
function waterPlan(db, waterL, flowLmin) {
  const { factor, n } = learnedWaterFactor(db);
  const holdbackPct = getResidualMoisture(db).holdbackPct;
  const plannedL = waterL * factor;
  const nowL = plannedL * (1 - holdbackPct / 100);
  const flow = flowLmin > 0 ? flowLmin : 0;
  return {
    calcL: waterL,
    factor,
    n,
    plannedL,
    holdbackPct,
    nowL,
    restL: plannedL - nowL,
    nowMinutes: flow ? nowL / flow : 0
  };
}

// Was tatsaechlich zugegeben wurde. null loescht es wieder.
function setSubstrateWater(db, subId, liters) {
  const row = db.prepare('SELECT id FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  let value = null;
  if (liters !== null && liters !== undefined && liters !== '') {
    const n = Number(liters);
    if (!Number.isFinite(n) || n <= 0 || n > 100000)
      throw new Error('Wassermenge muss eine positive Zahl in Litern sein');
    value = Math.round(n * 10) / 10;
  }
  db.prepare('UPDATE substrate_batches SET actual_water_l=? WHERE sub_id=?').run(value, subId);
  incrementDataVersion(db);
  return { subId, actualWaterL: value };
}

// Restfeuchte der Sackware, wie sie die Mischrechnung liest. branPct null
// heisst: wie die Pellets.
function getResidualMoisture(db) {
  const r =
    db.prepare('SELECT residual_pct, residual_bran_pct, water_holdback_pct FROM inventory WHERE id=1').get() || {};
  return {
    pelletsPct: r.residual_pct != null ? r.residual_pct : 9,
    branPct: r.residual_bran_pct == null ? null : r.residual_bran_pct,
    holdbackPct: r.water_holdback_pct != null ? r.water_holdback_pct : WATER_HOLDBACK_DEFAULT_PCT
  };
}
function setResidualMoisture(db, v) {
  const check = (x, name) => {
    if (x === null || x === undefined || x === '') return null;
    const n = Number(x);
    // Sackware unter 0 oder ueber 30 % ist ein Tippfehler, kein Messwert, und
    // ein Wert dort liesse die Wassermenge negativ werden.
    if (!Number.isFinite(n) || n < 0 || n > 30) throw new Error(name + ' muss zwischen 0 und 30 % liegen');
    return Math.round(n * 10) / 10;
  };
  const p = check(v.pelletsPct, 'Restfeuchte Pellets');
  const b = check(v.branPct, 'Restfeuchte Kleie');
  if (p === null) throw new Error('Restfeuchte Pellets fehlt');
  db.prepare('UPDATE inventory SET residual_pct=?, residual_bran_pct=? WHERE id=1').run(p, b);
  if (v.holdbackPct !== undefined) {
    const h = v.holdbackPct === null || v.holdbackPct === '' ? null : Number(v.holdbackPct);
    if (h !== null && (!Number.isFinite(h) || h < 0 || h > 50))
      throw new Error('Zurueckgehaltenes Wasser muss zwischen 0 und 50 % liegen');
    db.prepare('UPDATE inventory SET water_holdback_pct=? WHERE id=1').run(h === null ? null : Math.round(h * 10) / 10);
  }
  incrementDataVersion(db);
  return getResidualMoisture(db);
}

function setSubstrateMoisture(db, subId, pct, userId) {
  const row = db.prepare('SELECT id FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;

  let value = null;
  if (pct !== null && pct !== undefined && pct !== '') {
    const n = Number(pct);
    if (!Number.isFinite(n)) throw new Error('Ist-Feuchte muss eine Zahl sein');
    // Weit genug für jede reale Messung, eng genug, dass 650 statt 65 als das
    // durchfällt, was es ist. Ein Prozentsatz ausserhalb 0..100 ist kein
    // Messwert, sondern ein Tippfehler.
    if (n < 0 || n > 100) throw new Error('Ist-Feuchte muss zwischen 0 und 100 % liegen');
    value = Math.round(n * 10) / 10;
  }

  const who =
    value === null || !userId ? null : (db.prepare('SELECT username FROM users WHERE id=?').get(userId) || {}).username;
  db.prepare('UPDATE substrate_batches SET actual_rh_pct=?, actual_rh_at=?, actual_rh_by=? WHERE sub_id=?').run(
    value,
    value === null ? null : new Date().toISOString(),
    who || null,
    subId
  );
  incrementDataVersion(db);
  return { subId, actualRhPct: value };
}

// Der Kommentar am Ansatz.
//
// Schreibt in dasselbe notes-Feld, das beim Anlegen gefuellt wird. Ein zweites
// Textfeld daneben waere eine zweite Wahrheit, und niemand wuesste mehr, in
// welches von beiden er schaut.
//
// Das Verwerfen haengt seinen Stempel an genau dieses Feld an. Deshalb legt die
// Oberflaeche den bestehenden Text zum Bearbeiten vor, statt ein leeres Feld zu
// zeigen: was der Stempel festhaelt - wer wieviel weggeworfen hat - steht dann
// sichtbar da und kann nicht still ueberschrieben werden, ohne dass es jemand
// gesehen hat.
function setSubstrateNotes(db, subId, text) {
  const row = db.prepare('SELECT id FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  const clean = text == null ? '' : String(text).trim();
  // Dieselbe Grenze wie beim Verwerf-Vermerk nebenan, damit ein Feld nicht zwei
  // Laengen hat, je nachdem wer hineinschreibt.
  if (clean.length > 500) throw new Error('Kommentar darf hoechstens 500 Zeichen haben');
  db.prepare('UPDATE substrate_batches SET notes=? WHERE sub_id=?').run(clean, subId);
  incrementDataVersion(db);
  return { subId, notes: clean };
}

// Wie viele Beutel dieses Ansatzes im Autoklav geplatzt sind.
//
// Kein Zeitstempel und keine Person, anders als bei der Ist-Feuchte: die Zahl
// gehoert zum Ansatz und nicht zum Moment ihrer Eingabe, und die Zeitachse fuer
// "wie oft passiert das" ist das Anlegedatum des Ansatzes. Wer es nachtraegt,
// traegt keine zweite Beobachtung ein, sondern vervollstaendigt dieselbe.
function setSubstrateBurstBags(db, subId, count) {
  const row = db.prepare('SELECT id, target_kg FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  const n = Number(count == null || count === '' ? 0 : count);
  if (!Number.isFinite(n)) throw new Error('Geplatzte Beutel muss eine Zahl sein');
  if (!Number.isInteger(n)) throw new Error('Geplatzte Beutel muss eine ganze Zahl sein');
  if (n < 0) throw new Error('Geplatzte Beutel kann nicht negativ sein');
  // Die Obergrenze kommt aus dem Ansatz selbst: mehr Beutel, als er ueberhaupt
  // fuellen kann, ist ein Tippfehler und keine Zahl. Ein Beutel unter 1 kg ist
  // kein Block, also ist target_kg die grosszuegigste ehrliche Schranke — und
  // sie waechst mit dem Ansatz statt als runde Zahl danebenzustehen.
  const max = Math.max(1, Math.ceil(row.target_kg || 0));
  if (n > max) throw new Error('So viele Beutel hat der Ansatz nicht — hoechstens ' + max);
  db.prepare('UPDATE substrate_batches SET burst_bags=? WHERE sub_id=?').run(n, subId);
  incrementDataVersion(db);
  return { subId, burstBags: n };
}

// Nachgetragen wie die geplatzten Beutel: sterilisiert wird nach dem Mischen,
// und nicht jeder weiss die Zeit schon, wenn er den Ansatz anlegt. Leer setzt
// auf "nicht eingetragen" zurueck.
function setSubstrateSteriMin(db, subId, minutes) {
  const row = db.prepare('SELECT id FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  const v = _steriMinOf(minutes);
  db.prepare('UPDATE substrate_batches SET steri_min=? WHERE sub_id=?').run(v, subId);
  incrementDataVersion(db);
  return { subId, steriMin: v };
}

// Der pH des gemischten Substrats, nachgetragen wie die Sterilisierzeit: gemessen
// wird nach dem Mischen, angelegt wird der Ansatz davor. Leer setzt auf "nicht
// gemessen" zurueck.
function setSubstrateMixPh(db, subId, ph) {
  const row = db.prepare('SELECT id FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  const v = _phOf(ph);
  db.prepare('UPDATE substrate_batches SET mix_ph=? WHERE sub_id=?').run(v, subId);
  incrementDataVersion(db);
  return { subId, mixPh: v };
}

// Der Ansatz mit dem pH seiner Chargen. Nur gemessene Chargen gehen ein: eine
// ohne Messung zaehlt weder als 0 noch ueberhaupt. Einmal gruppiert und
// angehaengt, statt je Ansatz zweimal in batches zu suchen.
const SUBSTRATE_SELECT = `SELECT s.*, p.ph_avg, p.ph_n
  FROM substrate_batches s
  LEFT JOIN (SELECT substrate_batch_id, AVG(ph) AS ph_avg, COUNT(*) AS ph_n
               FROM batches WHERE ph IS NOT NULL AND substrate_batch_id IS NOT NULL
              GROUP BY substrate_batch_id) p ON p.substrate_batch_id = s.id`;

function listSubstrateBatches(db, opts) {
  const o = opts || {};
  const where = o.openOnly ? " WHERE s.status='open' AND s.remaining_kg > 0.0001" : '';
  return db
    .prepare(SUBSTRATE_SELECT + where + ' ORDER BY s.created DESC')
    .all()
    .map(_mapSubstrateRow);
}

// What a mix still holds is not a running total to be nudged up and down — it
// is derivable from the Chargen made out of it, and deriving it is what makes
// the two directions agree. The old add-and-cap arithmetic got both edges
// wrong: an overdrawn Charge handed back more than the mix had ever held, and
// a returned Charge silently reopened a mix that had been written off.
//
// `excludeBatchId` exists for the delete path, which has to recompute while the
// row it is removing is still there.
//
// Caller holds the transaction.
function _recalcSubstrateRemaining(db, subId, excludeBatchId) {
  const row = db.prepare('SELECT * FROM substrate_batches WHERE sub_id=?').get(subId);
  if (!row) return null;
  const taken = db
    .prepare(
      'SELECT COALESCE(SUM(substrate_kg), 0) AS kg FROM batches WHERE substrate_batch_id = ? AND batch_id IS NOT ?'
    )
    .get(row.id, excludeBatchId || null).kg;
  const remaining = Math.max(0, row.target_kg - taken);
  // A mix declared unusable stays unusable. Handing a Charge back to it must
  // not quietly put contaminated substrate back on the shelf.
  const off = row.status === 'written_off';
  const status = off ? 'written_off' : remaining > 0.0001 ? 'open' : 'used';
  db.prepare('UPDATE substrate_batches SET remaining_kg=?, status=? WHERE sub_id=?').run(
    off ? 0 : remaining,
    status,
    subId
  );
  return { row, taken, remaining, over: taken > row.target_kg + 1e-9 };
}

function deleteSubstrateBatch(db, subId, userId) {
  db.exec('BEGIN');
  try {
    const row = db.prepare('SELECT * FROM substrate_batches WHERE sub_id=?').get(subId);
    if (!row) {
      db.exec('ROLLBACK');
      return false;
    }
    const users = db.prepare('SELECT COUNT(*) c FROM batches WHERE substrate_batch_id=?').get(row.id).c;
    if (users > 0) {
      throw new Error(
        'Diese Substrat-Charge wird von ' + users + ' Charge(n) verwendet und kann nicht geloescht werden'
      );
    }
    // Credit back exactly what the ledger says this mix took — not a recomputed
    // figure. applyInventoryDeltaNoTxn clamps a deduction to available stock, so
    // a mix made while short took less than it asked for, and reversing the ask
    // would invent the difference.
    // Net of earlier 'mix-delete' rows: a deleted mix's id is handed out again
    // (_freeSubId only looks at substrate_batches), and summing 'mix' alone
    // credited the old mix's deductions a second time.
    const taken = db
      .prepare(
        "SELECT mat, -SUM(delta_kg) AS kg FROM inventory_log WHERE ref=? AND type IN ('mix','mix-delete') GROUP BY mat"
      )
      .all(subId);
    for (const t of taken) {
      if (t.kg > 0) applyInventoryDeltaNoTxn(db, t.mat, t.kg, 'mix-delete', subId, userId || null);
    }
    db.prepare('DELETE FROM substrate_batches WHERE sub_id=?').run(subId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return true;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Create a Charge of bags out of an existing mix. Nothing comes off the shelf
// here. The substrate was paid for when it was mixed, and the grain inside the
// spawn when the grain spawn was set up (createGrainBatch books it, dry). This
// used to book the spawn a second time — rec_spawn_pct of the wet block weight
// against the same raw-grain stock — so every kilo of grain left the shelf twice
// instead of once, when the grain spawn was made.
// spawnKg is still worked out and returned: how much spawn these bags took.
function createBagBatchFromSubstrate(db, b, userId) {
  const sub = db.prepare('SELECT * FROM substrate_batches WHERE sub_id=?').get(b.subId);
  if (!sub) throw new Error('Substrat-Charge nicht gefunden: ' + b.subId);
  const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(b.strainId);
  if (!ms) throw new Error('Pilzsorte nicht gefunden');

  const qty = Number(b.qty);
  if (!Number.isFinite(qty) || qty < 1) throw new Error('qty must be >= 1');
  const bagKg = Number.isFinite(+b.bagKg) && +b.bagKg > 0 ? +b.bagKg : ms.rec_bag_kg || 5;
  const drawKg = qty * bagKg;
  const spawnKg = drawKg * ((ms.rec_spawn_pct || 0) / 100);

  const days = Number.isFinite(+b.days) && +b.days >= 1 ? +b.days : ms.rec_inc_days || 14;
  const created = b.created || new Date().toISOString();
  const due = b.due || new Date(new Date(created).getTime() + days * 86400000).toISOString();

  // Bestand aus der Inventur (noBooking): die Charge stand schon, bevor sie in
  // der App war. Sie bleibt mit dem Ansatz verbunden — seine Mischung, sein
  // Maismehl —, zieht aber 0 kg daraus. Die Restmenge, die aus den gezogenen
  // Kilogramm abgeleitet wird (_recalcSubstrateRemaining), bleibt damit, wie sie
  // war.
  const bucht = b.noBooking !== true;
  const deltas = [];
  const res = insertBatch(
    db,
    {
      batchId: b.batchId,
      strainId: b.strainId,
      strain: b.strain || 'XXX',
      qty,
      days,
      bagKg,
      batchType: 'block',
      sourceId: b.sourceId || null,
      notes: b.notes || '',
      strainText: b.strainText || '',
      ph: b.ph,
      created,
      due,
      // The composition is the mix's, not the species' — the bags are made of
      // what was actually mixed, even if the Sorte's recipe has moved on since.
      substrate: {
        hardwood: sub.hardwood_pct,
        wheatbran: sub.wheatbran_pct,
        corn: sub.corn_pct,
        soyhull: sub.soyhull_pct || 0,
        rh: sub.rh_pct,
        gypsum: sub.gypsum_pct > 0
      },
      bags: b.bags && b.bags.length ? b.bags : _defaultBagIds(b.batchId, qty),
      // insertBatch performs the draw inside its own transaction. Doing it here
      // afterwards would leave a window where the bags exist and the mix still
      // says it is full — and the two disagreeing is the exact bookkeeping error
      // this whole change is meant to remove.
      substrateBatch: { subId: b.subId, id: sub.id, drawKg: bucht ? drawKg : 0 }
    },
    deltas,
    userId
  );
  const after = db.prepare('SELECT remaining_kg FROM substrate_batches WHERE sub_id=?').get(b.subId);
  return {
    ...res,
    drawKg: bucht ? drawKg : 0,
    spawnKg: bucht ? spawnKg : 0,
    // The due date is worked out here from the Sorte's incubation days, so the
    // caller has no other way to learn it — and the calendar push drops any
    // batch that arrives without one.
    created,
    due,
    remainingKg: after ? after.remaining_kg : 0,
    over: bucht && drawKg > sub.remaining_kg + 1e-9
  };
}

function _defaultBagIds(batchId, n) {
  const width = String(n).length;
  const out = [];
  for (let i = 1; i <= n; i++) out.push(batchId + '-' + String(i).padStart(width, '0'));
  return out;
}

function insertBatch(db, b, deltas, userId) {
  db.exec('BEGIN');
  try {
    const r = insertBatchNoTxn(db, b, deltas, userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// insertBatch inside a transaction the caller holds (zaehleKoernerbrut). Like
// appendScanEntriesNoTxn, the caller is responsible for BEGIN/COMMIT and for
// calling incrementDataVersion().
function insertBatchNoTxn(db, b, deltas, userId) {
  if (!Number.isFinite(b.qty) || b.qty < 1) throw new Error('qty must be >= 1');
  if (!Number.isFinite(b.days) || b.days < 1) throw new Error('days must be >= 1');
  // Resolve strainId → species + strain text
  const strainId = b.strainId || null;
  let species = b.species;
  let strain = b.strain || null;
  if (strainId) {
    const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(strainId);
    if (!ms) throw new Error('Pilzsorte nicht gefunden');
    species = ms.name + ' (' + ms.kuerzel + ')';
    if (!strain) strain = 'XXX';
  }
  // I-19: defensive substrate-composition check. Block batches must have
  // hardwood + wheatbran summing to 100% (within rounding). The client warns
  // before submit, but the API/MCP path is bypassable, so guard here too.
  // Skip when batchType is not 'block' (grain/liquid don't use this split) or
  // when both percentages are zero (caller opted out of detailed tracking).
  const batchType = b.batchType || 'block';
  if (batchType === 'block') {
    const sub0 = b.substrate || {};
    const hw0 = sub0.hardwood || 0;
    const wb0 = sub0.wheatbran || 0;
    // v67: corn meal can be part of the dry blend on a recipe that uses it,
    // so it counts towards the 100% exactly as pellets and bran do. Soy hulls
    // likewise: a 50/50 hardwood and soy hull Charge is 50 + 0 + 0 + 50.
    const cm0 = sub0.corn || 0;
    const sh0 = sub0.soyhull || 0;
    // Coir (CVG) is part of the same dry blend; the form counts it too. Left
    // out here, a 50/50 coir and hardwood block passed the form and was then
    // refused as "50%".
    const co0 = sub0.coir || 0;
    const summe = hw0 + wb0 + cm0 + sh0 + co0;
    if ((hw0 || wb0 || cm0 || sh0 || co0) && Math.abs(summe - 100) > 0.01) {
      throw new Error('Substrate composition must total 100% (got ' + summe.toFixed(1) + '%)');
    }
  }
  // Vor dem ersten Schreiben geprüft: ein vertippter pH soll nichts anlegen, nicht halb.
  const ph = _phOf(b.ph);
  const sub = b.substrate || {};
  // grain_rh applies to any batch with a grain portion (pure grain batches and
  // all-in-one block batches alike); pure block batches simply pass nothing.
  const grainRh = Number.isFinite(b.grainRh) ? b.grainRh : 0;
  db.prepare(
    `INSERT INTO batches(batch_id,species,strain,strain_id,qty,days,sub_hardwood,sub_wheatbran,sub_rh,sub_gypsum,bag_kg,batch_type,source_id,notes,strain_text,created,due,grain_rh,sub_coir,grain_kg,sub_soyhull) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    b.batchId,
    species,
    strain,
    strainId,
    b.qty,
    b.days,
    sub.hardwood || 0,
    sub.wheatbran || 0,
    sub.rh || 0,
    sub.gypsum ? 1 : 0,
    b.bagKg || 3,
    b.batchType || 'block',
    b.sourceId || null,
    b.notes || '',
    b.strainText || '',
    b.created,
    b.due,
    grainRh,
    sub.coir || 0,
    b.grainKg || 0,
    sub.soyhull || 0
  );
  if (ph != null) db.prepare('UPDATE batches SET ph=? WHERE batch_id=?').run(ph, b.batchId);
  // v132: wer die Charge angelegt, also beimpft hat — das QR-Etikett druckt die
  // ersten zwei Buchstaben unten links.
  if (userId) db.prepare('UPDATE batches SET created_by=? WHERE batch_id=?').run(userId, b.batchId);
  // v67: a Charge portioned out of a mix records which mix and how much,
  // and takes those kilograms out of it here — inside this transaction, so
  // bags and remaining substrate can never disagree.
  if (b.substrateBatch) {
    db.prepare(`UPDATE batches SET substrate_batch_id=?, substrate_kg=?, sub_corn=? WHERE batch_id=?`).run(
      b.substrateBatch.id,
      b.substrateBatch.drawKg,
      (b.substrate && b.substrate.corn) || 0,
      b.batchId
    );
    // The kilograms are already on the batch row, so the remainder is derived
    // rather than passed — one authority for it instead of two.
    _recalcSubstrateRemaining(db, b.substrateBatch.subId);
  }
  const ins = db.prepare('INSERT INTO bags(bag_id,batch_id,bag_kg) VALUES(?,?,?)');
  for (const item of b.bags || []) {
    if (typeof item === 'string') {
      ins.run(item, b.batchId, b.bagKg || 3);
    } else {
      ins.run(item.id, b.batchId, item.bagKg || b.bagKg || 3);
    }
  }
  const bagIds = (b.bags || []).map((x) => (typeof x === 'string' ? x : x.id));
  // Assign numeric barcodes to all new bags
  const bagBarcodes = assignBarcodes(db, 'bag', bagIds);
  // Apply inventory deltas inside the same transaction so an under-stock
  // failure or invalid material rolls the batch back too.
  // I-22: forward `userId` so each row in `inventory_log` records the actor.
  if (Array.isArray(deltas)) {
    for (const d of deltas) {
      applyInventoryDeltaNoTxn(db, d.mat, d.deltaKg, d.type || 'batch', d.ref || b.batchId, userId || null);
    }
  }
  // Koernerbrut, heute angesetzt: die Beutel kommen aus dem Regal
  // (_bookShelfSpawn). Der Aufrufer sagt es mit shelfDraw, wie er mit deltas
  // sagt, ob Korn abgeht; Bestand aus der Inventur schickt es nicht.
  let shelfMoves = [];
  if (batchType === 'grain' && b.shelfDraw === true) {
    db.prepare('UPDATE batches SET shelf_draw=? WHERE batch_id=?').run(new Date().toISOString(), b.batchId);
    shelfMoves = _bookShelfSpawn(db, b.batchId, userId);
  }
  return { bagBarcodes, shelfMoves };
}

function updateBatchField(db, batchId, fields) {
  // Note: qty is intentionally NOT in the allowed list. addBagsToBatch (post
  // I-23) and deleteBatchById both compute inventory deltas from the bag rows
  // they create/destroy and write the corresponding inventory_log entries; a
  // bare qty update here would mutate the count without any of that ledger
  // bookkeeping. Use addBagsToBatch to grow a batch.
  //
  // pH: nachgetragen oder korrigiert an der Charge. Vor BEGIN geprüft, damit
  // ein vertippter Wert nichts halb ändert; leer setzt auf "nicht gemessen".
  const hatPh = fields && 'ph' in fields;
  const ph = hatPh ? _phOf(fields.ph) : null;
  db.exec('BEGIN');
  try {
    if (hatPh) db.prepare('UPDATE batches SET ph=? WHERE batch_id=?').run(ph, batchId);
    // Handle strainId update: resolve species+strain from mushroom_strains
    if (fields.strainId != null) {
      const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(fields.strainId);
      if (!ms) throw new Error('Pilzsorte nicht gefunden');
      db.prepare('UPDATE batches SET strain_id=?,species=? WHERE batch_id=?').run(
        fields.strainId,
        ms.name + ' (' + ms.kuerzel + ')',
        batchId
      );
    }
    const allowed = ['notes', 'species', 'strain', 'days', 'due'];
    const cols = Object.keys(fields).filter((k) => allowed.includes(k));
    if (cols.length) {
      const sets = cols.map((c) => `${c}=?`).join(',');
      db.prepare(`UPDATE batches SET ${sets} WHERE batch_id=?`).run(...cols.map((c) => fields[c]), batchId);
    }
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Escape SQL LIKE wildcards (% _ and the escape char itself) so a literal
// value can be matched with `LIKE ? ESCAPE '\'`. Batch ids may contain '_',
// which LIKE would otherwise treat as "any single char".
function escapeLikePattern(s) {
  return String(s).replace(/[\\%_]/g, '\\$&');
}

function renameBatch(db, oldId, newId, wer) {
  db.exec('BEGIN');
  // Defer FK checks to COMMIT so we can update parent (batches) and child (bags)
  // without hitting a constraint violation mid-transaction. The schema uses
  // ON DELETE CASCADE but not ON UPDATE CASCADE, so without deferral SQLite
  // rejects any update to batches.batch_id while bags still reference the old value.
  db.exec('PRAGMA defer_foreign_keys = ON');
  try {
    const existing = db.prepare('SELECT batch_id FROM batches WHERE batch_id=?').get(oldId);
    if (!existing) throw new Error('Batch not found: ' + oldId);
    const conflict = db.prepare('SELECT batch_id FROM batches WHERE batch_id=?').get(newId);
    if (conflict) throw new Error('A batch with ID "' + newId + '" already exists');
    // A bag id is the Charge id, a dash and a suffix. Only that prefix is
    // rewritten, and only where it matches exactly (LIKE alone ignores case):
    // REPLACE would also rewrite the old id where it recurs in the suffix
    // ("1" in "1-11"), and the barcodes, which are rebuilt by prefix, would
    // then name a bag that no longer exists.
    const prefix = oldId + '-';
    const cut = prefix.length;
    const like = escapeLikePattern(oldId) + '-%';
    const newBagId = (bagId) => newId + bagId.slice(oldId.length);
    // Every bag of this Charge, old id to new. Tables without a batch column
    // are renamed through this list, so a bag of "C-1-2" (id "C-1-2-1") is
    // never taken for one of "C-1". Not only the bags table: a bag from before
    // it was kept complete is known by its scans and harvests alone, as
    // batchStockBags counts it. Left out, its barcode, its "Noch da" and the
    // reports filed by bag alone stayed on the old id.
    const bagIds = db
      .prepare(
        `SELECT bag_id AS bag FROM bags WHERE batch_id=?
         UNION SELECT bag FROM scan_log WHERE batch=?
         UNION SELECT bag FROM harvests WHERE batch=?
         UNION SELECT bag_id FROM block_notes WHERE batch_id=?
         UNION SELECT bag_id FROM contamination_reports WHERE batch_id=?`
      )
      .all(oldId, oldId, oldId, oldId, oldId)
      .map((r) => r.bag)
      .filter((id) => typeof id === 'string' && id.slice(0, cut) === prefix);
    // Prefix rename for a table that names the Charge in its own column.
    const renameBagsIn = (table, bagCol, batchCol) =>
      db
        .prepare(
          `UPDATE ${table} SET ${bagCol} = ? || substr(${bagCol}, ?)
            WHERE ${batchCol}=? AND ${bagCol} LIKE ? ESCAPE '\\' AND substr(${bagCol}, 1, ?)=?`
        )
        .run(newId, oldId.length + 1, oldId, like, cut, prefix);
    // Per-bag rename for a table that only has the bag id.
    const renameBagRows = (sql) => {
      const stmt = db.prepare(sql);
      for (const id of bagIds) stmt.run(newBagId(id), id);
    };
    renameBagsIn('bags', 'bag_id', 'batch_id');
    renameBagsIn('scan_log', 'bag', 'batch');
    // Entries without a batch still belong to their bag: a contamination report
    // filed by bag only books it out with batch NULL. Left on the old id, the
    // renamed bag would be back in stock. By the bag list, as for the tables
    // without a batch column.
    renameBagRows('UPDATE scan_log SET bag=? WHERE bag=? AND batch IS NULL');
    db.prepare('UPDATE scan_log SET batch=? WHERE batch=?').run(newId, oldId);
    // P-06: bag IDs were renamed in scan_log — invalidate the cache.
    invalidateBagZoneCache(db);
    renameBagsIn('harvests', 'bag', 'batch');
    db.prepare('UPDATE harvests SET batch=? WHERE batch=?').run(newId, oldId);
    // Side tables without a foreign key, so nothing else would carry them
    // over: the Blockbuch (block_comments points at block_notes, checked at
    // COMMIT), "Noch da", the automatic book-outs, and what the Charge drew
    // from the shelf. Left behind, the 15-minute shelf sync would credit the
    // bags back under the old id and draw them again under the new one.
    renameBagRows('UPDATE block_comments SET bag_id=? WHERE bag_id=?');
    renameBagsIn('block_notes', 'bag_id', 'batch_id');
    db.prepare('UPDATE block_notes SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    renameBagRows('UPDATE bag_still_there SET bag_id=? WHERE bag_id=?');
    renameBagRows('UPDATE auto_bookouts SET bag_id=? WHERE bag_id=?');
    db.prepare('UPDATE shelf_spawn_booked SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    db.prepare("UPDATE shelf_log SET ref=? WHERE kind='spawn' AND ref=?").run(newId, oldId);
    db.prepare('UPDATE inventory_log SET ref=? WHERE ref=?').run(newId, oldId);
    // I-06: contamination reports also reference batch_id and bag_id; without these
    // updates the reports would orphan and the contamination history for the batch would
    // disappear from the UI after a rename.
    // Bag ids first, while batch_id still names the old Charge. A report filed
    // with only a bag id has batch_id NULL and goes by the bag list instead.
    renameBagsIn('contamination_reports', 'bag_id', 'batch_id');
    renameBagRows('UPDATE contamination_reports SET bag_id=? WHERE bag_id=? AND batch_id IS NULL');
    db.prepare('UPDATE contamination_reports SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    db.prepare('UPDATE batches SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    db.prepare('UPDATE bags SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    // Reservierungen aus Bestellungen zeigen auch auf die Charge. Ohne diese
    // Zeile scheiterte das COMMIT am Fremdschluessel, sobald eine bestand.
    db.prepare('UPDATE order_allocations SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    // Charge pruefen (v129): die Pruefungen und ihre Glocken. Unter der alten
    // Kennung faende der 15-Minuten-Lauf keinen Beutel mehr und schloesse eine
    // offene Pruefung als leer, waehrend die Beutel noch stehen; und "Geprueft"
    // naehme keine Glocke mehr weg.
    db.prepare('UPDATE batch_checks SET batch_id=? WHERE batch_id=?').run(newId, oldId);
    db.prepare(
      "UPDATE notifications SET link_id=? WHERE type='batch_check' AND link_type='batch_check' AND link_id=?"
    ).run(newId, oldId);
    _verknuepfungUmbenannt(db, 'batchId', oldId, newId, wer);
    // Update barcode registry: rename entity_id for bags that were renamed
    renameBagRows("UPDATE barcodes SET entity_id=? WHERE entity_type='bag' AND entity_id=?");
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function renameCulture(db, oldId, newId, wer) {
  db.exec('BEGIN');
  db.exec('PRAGMA defer_foreign_keys = ON');
  try {
    const existing = db.prepare('SELECT id FROM cultures WHERE id=?').get(oldId);
    if (!existing) throw new Error('Culture not found: ' + oldId);
    const conflict = db.prepare('SELECT id FROM cultures WHERE id=?').get(newId);
    if (conflict) throw new Error('A culture with ID "' + newId + '" already exists');
    // Update parent_id references in child cultures
    db.prepare('UPDATE cultures SET parent_id=? WHERE parent_id=?').run(newId, oldId);
    // Update source_id references in batches
    db.prepare('UPDATE batches SET source_id=? WHERE source_id=?').run(newId, oldId);
    // Rename the culture itself
    db.prepare('UPDATE cultures SET id=? WHERE id=?').run(newId, oldId);
    _verknuepfungUmbenannt(db, 'cultureId', oldId, newId, wer);
    // Update barcode registry
    db.prepare("UPDATE barcodes SET entity_id=? WHERE entity_type='culture' AND entity_id=?").run(newId, oldId);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// A culture or bag id the request wants is already taken. server.js answers
// this with 409 and the ids (safeErr), so the phone can say which and fetch the
// current list instead of printing a label that already hangs on something.
function _idTaken(what, ids) {
  const e = new Error('A ' + what + ' with ID "' + ids[0] + '" already exists');
  e.code = 'ID_TAKEN';
  e.taken = ids;
  return e;
}

function addBagsToBatch(db, batchId, newBags, newQty, bagKg, userId) {
  db.exec('BEGIN');
  try {
    // I-23: read the full batch row so we can reuse its composition for
    // proportional inventory deduction. addBagsToBatch previously bumped
    // qty + bag rows without touching inventory, so growing 10→12 bags
    // silently consumed real substrate that never hit the ledger.
    const batch = db.prepare('SELECT * FROM batches WHERE batch_id=?').get(batchId);
    if (!batch) throw new Error('batch not found: ' + batchId);

    // Resolve bag weight: explicit param > batch's existing weight
    let weight = bagKg;
    if (weight == null) weight = batch.bag_kg || 3;

    // A phone numbers new bags from its own list, which can be stale: two
    // phones adding to the same Charge send the same ids. The second request's
    // bags used to be dropped by the insert below while the answer was still
    // "ok" with the barcodes of the first phone's bags, and the second phone
    // printed them again. Any id that is taken refuses the whole request. The
    // one exception is the same request again (a retry): every id already in
    // this Charge at this weight. That writes nothing — not the count, which
    // may be stale by now — and says replay, because a second phone sending
    // exactly the same looks no different here.
    const have = db.prepare('SELECT batch_id, bag_kg FROM bags WHERE bag_id=?');
    const taken = [];
    let same = 0;
    for (const id of newBags) {
      const r = have.get(id);
      if (!r) continue;
      taken.push(id);
      if (r.batch_id === batchId && r.bag_kg === weight) same++;
    }
    if (taken.length) {
      if (same < newBags.length) throw _idTaken('bag', taken);
      const bagBarcodes = assignBarcodes(db, 'bag', newBags);
      db.exec('COMMIT');
      return { bagBarcodes, shelfMoves: [], replay: true };
    }

    // Only bags that really went in cost anything. The check above leaves the
    // insert one thing to ignore: the same id twice in one request.
    const ins = db.prepare('INSERT OR IGNORE INTO bags(bag_id,batch_id,bag_kg) VALUES(?,?,?)');
    const inserted = [];
    for (const id of newBags) {
      if (ins.run(id, batchId, weight).changes > 0) inserted.push(id);
    }
    if (newQty != null) db.prepare('UPDATE batches SET qty=? WHERE batch_id=?').run(newQty, batchId);

    // I-23: compute and apply inventory deltas for the *added* bags only.
    // Reuses computeBatchMaterialDeltasForKg so the deduction math matches
    // what insertBatch would have charged for those bags originally. Negative
    // deltas are clamped against current stock by applyInventoryDeltaNoTxn —
    // the same lenient behaviour insertBatch already has when stock is short.
    const addedWetKg = weight * inserted.length;
    if (!(addedWetKg > 0)) {
      // Nothing new went in: no substrate, no stock.
    } else if (batch.substrate_batch_id) {
      // The substrate for these bags was bought when the mix was made. What
      // they cost now is more of that mix — and nothing off the shelf: the
      // grain in their spawn was booked when the grain spawn was set up
      // (see createBagBatchFromSubstrate).
      db.prepare('UPDATE batches SET substrate_kg = substrate_kg + ? WHERE batch_id=?').run(addedWetKg, batchId);
      const sub = db.prepare('SELECT sub_id FROM substrate_batches WHERE id=?').get(batch.substrate_batch_id);
      if (sub) _recalcSubstrateRemaining(db, sub.sub_id);
    } else {
      const deltas = computeBatchMaterialDeltasForKg(batch, addedWetKg);
      for (const d of deltas) {
        applyInventoryDeltaNoTxn(db, d.mat, -d.deltaKg, 'batch-grow', batchId, userId || null);
      }
    }

    // Assign numeric barcodes to new bags
    const bagBarcodes = assignBarcodes(db, 'bag', newBags);
    // Nimmt die Charge aus dem Regal, nehmen die neuen Beutel mit.
    const shelfMoves = _bookShelfSpawn(db, batchId, userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return { bagBarcodes, shelfMoves };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function deleteBatchById(db, batchId, userId) {
  db.exec('BEGIN');
  try {
    // Read batch before deleting so we can reverse inventory deductions
    const row = db
      .prepare(
        'SELECT qty, bag_kg, batch_type, sub_hardwood, sub_wheatbran, sub_rh, sub_gypsum, grain_rh, sub_coir, grain_kg, substrate_batch_id, substrate_kg FROM batches WHERE batch_id=?'
      )
      .get(batchId);
    if (row) {
      row.batch_id = batchId;
      // A Charge drawn from a mix never took raw materials — it took kilograms
      // of finished substrate, and those go back to the mix rather than to the
      // shelf. Charges made before 28.09.2026 also had their spawn booked
      // against raw grain (the second booking createBagBatchFromSubstrate no
      // longer makes); deleting one gives that back, from its own 'spawn' rows
      // in the ledger. A newer Charge has none, and gets nothing.
      if (row.substrate_batch_id && row.substrate_kg > 0) {
        const sub = db.prepare('SELECT sub_id FROM substrate_batches WHERE id=?').get(row.substrate_batch_id);
        if (sub) _recalcSubstrateRemaining(db, sub.sub_id, batchId);
      }
      const deltas = row.substrate_batch_id
        ? db
            .prepare(
              "SELECT mat, -SUM(delta_kg) AS deltaKg FROM inventory_log WHERE ref = ? AND type = 'spawn' GROUP BY mat"
            )
            .all(batchId)
        : computeBatchMaterialDeltas(db, row);
      // Only credit back what this batch actually took out. The MCP create_batch
      // tool deliberately passes deltas = null, so a batch created that way never
      // deducted anything — reversing its computed composition on delete invented
      // stock out of nothing. The HTTP path is asymmetric too:
      // applyInventoryDeltaNoTxn clamps a deduction to available stock via
      // Math.max(deltaKg, -cur), so creating a batch while short and then deleting
      // it left a permanent surplus. Both drift the running total upward and never
      // self-correct, so cap the credit at the recorded deduction for this batch.
      //
      // Every deduction, which means 'batch-grow' as well as 'batch'.
      // addBagsToBatch logs its substrate under 'batch-grow', while
      // computeBatchMaterialDeltas above reads the bags table and therefore
      // already counts the added bags. Counting the enlargement on the way out
      // but not on the way back in meant the extra substrate was deducted and
      // never returned: create a batch, add bags, delete it, and the difference
      // stayed missing from the shelf for good. That is a wrong number in the
      // one place the lab orders stock from, and it compounds per batch.
      //
      // This does not over-credit. The credit stays a Math.min against what was
      // actually taken, so it is capped against a larger, truer figure rather
      // than being turned into a sum — the two cases the cap exists for both
      // still hold: an MCP batch created with deltas = null still credits back
      // nothing, and a batch created while stock was short still nets to zero.
      const takenByMat = {};
      for (const r of db
        .prepare(
          "SELECT mat, SUM(delta_kg) AS total FROM inventory_log WHERE ref = ? AND type IN ('batch','batch-grow','spawn','batch-delete') GROUP BY mat"
        )
        .all(batchId))
        // Net of earlier 'batch-delete' rows: a Charge id comes back after a
        // delete (genBatchId counts up from the highest one left), and the old
        // Charge's deductions, already returned once, must not raise the cap
        // for the new one.
        takenByMat[r.mat] = Math.max(0, -(r.total || 0));
      for (const d of deltas) {
        const col = 'stock_' + d.mat;
        const credit = Math.min(d.deltaKg, takenByMat[d.mat] || 0);
        if (!(credit > 0)) continue;
        d.deltaKg = credit;
        db.prepare(`UPDATE inventory SET ${col} = ${col} + ? WHERE id=1`).run(d.deltaKg);
        const cur = db.prepare(`SELECT ${col} as val FROM inventory WHERE id=1`).get();
        // I-22: include user_id so the inventory ledger records who triggered the credit-back.
        db.prepare('INSERT INTO inventory_log(time,mat,delta_kg,running,type,ref,user_id) VALUES(?,?,?,?,?,?,?)').run(
          new Date().toISOString(),
          d.mat,
          d.deltaKg,
          cur.val,
          'batch-delete',
          batchId,
          userId || null
        );
      }
    }
    db.prepare('DELETE FROM harvests WHERE batch=?').run(batchId);
    db.prepare('DELETE FROM scan_log WHERE batch=?').run(batchId);
    // P-06: scan_log rows for this batch are gone — invalidate the cache.
    invalidateBagZoneCache(db);
    // I-07: keep contamination history (audit-relevant) by NULLing the FK
    // instead of deleting the report rows. The reports list (listContaminationReports)
    // already filters by batch_id only when set, so NULL rows remain visible in the
    // unfiltered view.
    db.prepare('UPDATE contamination_reports SET batch_id = NULL WHERE batch_id = ?').run(batchId);
    // Only NULL bag_id for bags of THIS batch ("batchId-%", wildcards escaped) —
    // a bare "batchId%" prefix would also clear e.g. "B-10"'s reports when
    // deleting "B-1".
    db.prepare("UPDATE contamination_reports SET bag_id = NULL WHERE bag_id LIKE ? ESCAPE '\\'").run(
      escapeLikePattern(batchId) + '-%'
    );
    _verknuepfungGeht(db, 'batchId', [batchId], _werZuId(db, userId));
    db.prepare('DELETE FROM batches WHERE batch_id=?').run(batchId);
    // Was die Charge aus dem Regal genommen hat, geht zurueck.
    _bookShelfSpawn(db, batchId, userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Compute material kg used by a batch row (positive values = what was consumed) */
function computeBatchMaterialDeltas(db, row) {
  const deltas = [];
  // Read actual per-bag weights from the bags table
  const bagWeightRows = db.prepare('SELECT bag_kg FROM bags WHERE batch_id = ?').all(row.batch_id);
  const fallbackKg = row.bag_kg || 3;
  if (row.batch_type === 'grain') {
    // grain_rh = % water added during hydration (e.g. 52 for wheat).
    // Dry grain used = wet bag weight * (1 - rh/100). rh=0 preserves legacy behaviour
    // for batches created before the hydration field existed.
    const rh = row.grain_rh || 0;
    let totalDryKg = 0;
    if (bagWeightRows.length) {
      for (const b of bagWeightRows) {
        const kg = b.bag_kg != null ? b.bag_kg : fallbackKg;
        totalDryKg += rh > 0 ? kg * (1 - rh / 100) : kg;
      }
    } else {
      const dryKgPerBag = rh > 0 ? fallbackKg * (1 - rh / 100) : fallbackKg;
      totalDryKg = row.qty * dryKgPerBag;
    }
    deltas.push({ mat: 'grain', deltaKg: totalDryKg });
  } else {
    const hw = row.sub_hardwood || 0;
    const wb = row.sub_wheatbran || 0;
    const coir = row.sub_coir || 0;
    const rh = row.sub_rh || 0;
    const gyp = row.sub_gypsum;
    if (hw || wb || coir) {
      let totalDryKg = 0;
      if (bagWeightRows.length) {
        for (const b of bagWeightRows) {
          const kg = b.bag_kg != null ? b.bag_kg : fallbackKg;
          totalDryKg += rh > 0 ? kg * (1 - rh / 100) : kg;
        }
      } else {
        const dryKgPerBag = rh > 0 ? fallbackKg * (1 - rh / 100) : fallbackKg;
        totalDryKg = row.qty * dryKgPerBag;
      }
      const hwUsed = totalDryKg * (hw / 100);
      const wbUsed = totalDryKg * (wb / 100);
      const coirUsed = totalDryKg * (coir / 100);
      if (hwUsed > 0) deltas.push({ mat: 'hardwood', deltaKg: hwUsed });
      if (wbUsed > 0) deltas.push({ mat: 'wheatbran', deltaKg: wbUsed });
      if (coirUsed > 0) deltas.push({ mat: 'coir', deltaKg: coirUsed });
      if (gyp) deltas.push({ mat: 'gypsum', deltaKg: totalDryKg * 0.01 });
    }
    // All-in-One raw-grain portion mixed into the block (grain_kg wet per bag).
    const grainKg = row.grain_kg || 0;
    if (grainKg > 0) {
      const grh = row.grain_rh || 0;
      const bagCount = bagWeightRows.length || row.qty;
      const grainDryPerBag = grh > 0 ? grainKg * (1 - grh / 100) : grainKg;
      const grainTotal = bagCount * grainDryPerBag;
      if (grainTotal > 0) deltas.push({ mat: 'grain', deltaKg: grainTotal });
    }
  }
  return deltas;
}

/**
 * I-23: Compute material kg consumed by adding `addedWetKg` (sum of new bags'
 * wet weights) to an existing batch. Reuses the batch's stored composition
 * (hardwood/wheatbran %, rh %, gypsum flag, grain_rh) so the deduction matches
 * what the original `insertBatch` deduction logic would have charged for those
 * bags. Returns deltas as positive consumption values; caller flips the sign
 * when applying to inventory. Returns [] when the batch has no composition
 * (legacy or zero-percent batches).
 */
function computeBatchMaterialDeltasForKg(batch, addedWetKg) {
  const deltas = [];
  if (!batch || !(addedWetKg > 0)) return deltas;
  if (batch.batch_type === 'grain') {
    const rh = batch.grain_rh || 0;
    const dryKg = rh > 0 ? addedWetKg * (1 - rh / 100) : addedWetKg;
    if (dryKg > 0) deltas.push({ mat: 'grain', deltaKg: dryKg });
    return deltas;
  }
  const hw = batch.sub_hardwood || 0;
  const wb = batch.sub_wheatbran || 0;
  const coir = batch.sub_coir || 0;
  const grainKg = batch.grain_kg || 0;
  if (!hw && !wb && !coir && !grainKg) return deltas;
  const rh = batch.sub_rh || 0;
  const dryKg = rh > 0 ? addedWetKg * (1 - rh / 100) : addedWetKg;
  const hwUsed = dryKg * (hw / 100);
  const wbUsed = dryKg * (wb / 100);
  const coirUsed = dryKg * (coir / 100);
  if (hwUsed > 0) deltas.push({ mat: 'hardwood', deltaKg: hwUsed });
  if (wbUsed > 0) deltas.push({ mat: 'wheatbran', deltaKg: wbUsed });
  if (coirUsed > 0) deltas.push({ mat: 'coir', deltaKg: coirUsed });
  if (batch.sub_gypsum) deltas.push({ mat: 'gypsum', deltaKg: dryKg * 0.01 });
  // All-in-One grain portion scales with the number of added bags
  // (addedWetKg of substrate / substrate bag_kg).
  if (grainKg > 0 && batch.bag_kg > 0) {
    const grh = batch.grain_rh || 0;
    const bags = addedWetKg / batch.bag_kg;
    const grainDryPerBag = grh > 0 ? grainKg * (1 - grh / 100) : grainKg;
    const grainTotal = bags * grainDryPerBag;
    if (grainTotal > 0) deltas.push({ mat: 'grain', deltaKg: grainTotal });
  }
  return deltas;
}

// -- Scan Log --
// Append scan entries inside an existing transaction. Caller is responsible for BEGIN/COMMIT
// and for calling incrementDataVersion(). Returns the inserted row IDs (or the
// existing row id if a client_uuid collision triggered the ON CONFLICT branch).
//
// I-11: client_uuid is the offline-queue idempotency key. SQLite UPSERT
// (ON CONFLICT DO NOTHING) makes the INSERT a no-op when the same UUID is
// replayed; we then look up the original row id so callers (and the
// `_serverId` reconciliation on the client) still see a real id.
function appendScanEntriesNoTxn(db, entries, userId) {
  // I-11: SQLite UPSERT against the partial unique index needs the index's
  // exact WHERE clause in the conflict target ("partial index conflict
  // resolution", https://www.sqlite.org/lang_upsert.html). Without the
  // WHERE clause the planner can't match the partial index and raises
  // "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint".
  const insIdempotent = db.prepare(
    'INSERT INTO scan_log(time,action,batch,bag,"from","to",species,strain,user_id,reason,client_uuid) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(client_uuid) WHERE client_uuid IS NOT NULL DO NOTHING'
  );
  // Fallback for entries without a client_uuid. ON CONFLICT against a partial
  // index whose WHERE rejects NULL never fires for NULL keys anyway, but
  // keeping a separate plain INSERT keeps the call site explicit and avoids
  // depending on that subtle planner detail.
  const insPlain = db.prepare(
    'INSERT INTO scan_log(time,action,batch,bag,"from","to",species,strain,user_id,reason,client_uuid) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  );
  const lookupByUuid = db.prepare('SELECT id FROM scan_log WHERE client_uuid = ?');
  const ids = [];
  for (const e of entries) {
    const stmt = e.client_uuid ? insIdempotent : insPlain;
    const r = stmt.run(
      e.time,
      e.action,
      e.batch || null,
      e.bag || null,
      e.from || null,
      e.to || null,
      e.species || null,
      e.strain || null,
      userId || null,
      e.reason || null,
      e.client_uuid || null
    );
    if (r.changes === 0 && e.client_uuid) {
      // Replay: row already exists. Return the existing id so the client can
      // still reconcile its in-memory entry with a server id.
      const existing = lookupByUuid.get(e.client_uuid);
      ids.push(existing ? existing.id : null);
    } else {
      ids.push(r.lastInsertRowid);
      // P-06: keep the in-memory bag→zone cache in sync incrementally so
      // snapshotDailyKPIs / getProductionPipeline don't have to re-scan
      // scan_log on every call. A REPLAY (changes === 0) is a no-op for
      // the cache because the original entry already updated it.
      applyScanEntryToBagZoneCache(db, e);
    }
  }
  return ids;
}

function appendScanEntries(db, entries, userId) {
  db.exec('BEGIN');
  try {
    const ids = appendScanEntriesNoTxn(db, entries, userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return ids;
  } catch (err) {
    db.exec('ROLLBACK');
    // appendScanEntriesNoTxn already mutated the in-memory bag-zone cache; the
    // rollback undid the rows but not the cache, so force a rebuild on next read.
    invalidateBagZoneCache(db);
    throw err;
  }
}

// ── Alte Etiketten (vor einem Neustart der Daten) ────────────
// Kulturen, die noch im Labor stehen koennen, mit ihrer Nummer. `quelle` ist
// eine andere Datenbank (die Sicherung von vor dem Neustart), sonst diese.
// Nur, was es in `db` nicht mehr gibt; schon gesicherte Nummern bleiben.
// Gibt die Zahl der neu gesicherten zurueck.
function alteEtikettenSichern(db, quelle, now = new Date()) {
  const q = quelle || db;
  // Eine Sicherung ist so alt wie der Neustart, vor dem sie entstand: Spalten,
  // die spaeter dazukamen (ml seit Migration 102, strain_text, strain_id), fehlen
  // dort. Was fehlt, ist leer.
  const da = new Set(
    q
      .prepare("SELECT name FROM pragma_table_info('cultures')")
      .all()
      .map((r) => r.name)
  );
  const spalte = (n) => (da.has(n) ? 'c.' + n : 'NULL AS ' + n);
  const rows = q
    .prepare(
      `SELECT b.barcode, c.id, c.type, ${spalte('strain_id')}, ${spalte('species')}, ${spalte('strain_text')},
              ${spalte('parent_id')}, ${spalte('ml')}, ${spalte('created')}
         FROM cultures c JOIN barcodes b ON b.entity_type = 'culture' AND b.entity_id = c.id
        WHERE c.status IN ('active', 'stored')`
    )
    .all();
  const gibtEs = db.prepare('SELECT 1 FROM cultures WHERE id = ?');
  const rein = db.prepare(
    `INSERT INTO alte_etiketten(barcode, entity_id, type, strain_id, species, strain_text, parent_id, ml, created, archived_at)
     VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(barcode) DO NOTHING`
  );
  let n = 0;
  for (const r of rows) {
    if (quelle && gibtEs.get(r.id)) continue;
    const ml = Object.prototype.hasOwnProperty.call(r, 'ml') ? r.ml : null;
    n += Number(
      rein.run(
        r.barcode,
        r.id,
        r.type,
        r.strain_id == null ? null : r.strain_id,
        r.species || null,
        r.strain_text || null,
        r.parent_id || null,
        ml == null ? null : ml,
        r.created || null,
        now.toISOString()
      ).changes
    );
  }
  if (quelle) {
    const m = quelle.prepare('SELECT MAX(barcode) AS m FROM barcodes').get();
    if (m && m.m != null) _barcodeFloorAnheben(db, m.m + 1);
  }
  return n;
}

function listAlteEtiketten(db) {
  return db
    .prepare(
      `SELECT a.barcode, a.entity_id AS id, a.type, COALESCE(s.name, a.species) AS species,
              a.strain_text AS strainText, a.created
         FROM alte_etiketten a LEFT JOIN mushroom_strains s ON s.id = a.strain_id
        ORDER BY a.barcode`
    )
    .all();
}

// Ein altes Etikett wurde gescannt: die Kultur kommt mit ihrer alten Kennung
// zurueck in die App, mit einer neuen Nummer fuer das neue Etikett. Steht die
// Kennung schon wieder in der App (jemand hat sie von Hand aufgenommen), bleibt
// es bei der. Danach ist das alte Etikett erledigt.
function altesEtikettAufnehmen(db, barcode) {
  const a = db.prepare('SELECT * FROM alte_etiketten WHERE barcode = ?').get(Number(barcode));
  if (!a) throw new Error('Dieses alte Etikett kennt die App nicht.');
  if (!db.prepare('SELECT 1 FROM cultures WHERE id = ?').get(a.entity_id)) {
    const parent =
      a.parent_id && db.prepare('SELECT 1 FROM cultures WHERE id = ?').get(a.parent_id) ? a.parent_id : null;
    const strainOk = a.strain_id != null && db.prepare('SELECT 1 FROM mushroom_strains WHERE id = ?').get(a.strain_id);
    insertCultures(db, [
      {
        id: a.entity_id,
        type: a.type,
        species: a.species,
        strainId: strainOk ? a.strain_id : null,
        strainText: a.strain_text || '',
        parentId: parent,
        status: 'active',
        notes: '',
        created: a.created || new Date().toISOString(),
        ml: a.ml
      }
    ]);
  }
  db.prepare('DELETE FROM alte_etiketten WHERE barcode = ?').run(a.barcode);
  const neu = assignBarcode(db, 'culture', a.entity_id);
  return { id: a.entity_id, barcode: neu };
}

// The newest n scans of one user, and only theirs. This used to take the newest
// n rows of the whole log: with several people scanning at once, undoing your
// own last moves took back a colleague's. The app's undo deletes each entry by
// its id (locUndo); this is what is left for "my last n". Without a user it
// takes back nothing. Returns how many rows went.
function deleteLastScanEntries(db, n, userId) {
  db.exec('BEGIN');
  try {
    const r = db
      .prepare('DELETE FROM scan_log WHERE id IN (SELECT id FROM scan_log WHERE user_id = ? ORDER BY id DESC LIMIT ?)')
      .run(userId ?? null, n);
    // P-06: rows removed — incremental update not possible without re-reading,
    // so invalidate and let the next read rebuild from scratch.
    invalidateBagZoneCache(db);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return Number(r.changes);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Clean-slate reset (admin "Neustart"): clears operational rows so the farm can
// start over with fresh bags, while KEEPING everything you would otherwise have
// to set up again — zones/racks, Sorten + recipes, users, suppliers, inventory
// and all settings. Irreversible; the HTTP layer takes a verified backup first
// and requires a typed confirmation.
//
// Categories are opt-in via opts so the operator chooses at the moment they run
// it. Returns per-table row counts for the confirmation message.
function resetOperationalData(db, opts, wer) {
  opts = opts || {};
  const counts = {};
  // Table names below are internal literals, never user input.
  const wipe = (table, where) => {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) return;
    const info = db.prepare('DELETE FROM ' + table + (where ? ' WHERE ' + where : '')).run();
    if (info.changes) counts[table] = info.changes;
  };
  db.exec('BEGIN');
  try {
    if (opts.growing) {
      // The reset keeps experiments, but their runs lose the link to every
      // batch and culture it clears. Record that in the lab history first.
      _verknuepfungGeht(db, 'batchId', null, wer);
      _verknuepfungGeht(db, 'cultureId', null, wer);
      // Children before parents. bags also cascades from batches, but clearing
      // it explicitly keeps the reported counts honest.
      wipe('contamination_photos');
      wipe('contamination_reports');
      wipe('harvests');
      // A release says "this much of the harvest is set aside for sale". With
      // the harvests gone it would still say it, and keep offering produce that
      // no longer exists in any record.
      wipe('harvest_release');
      // "Noch da" and the automatic book-outs (v122) are about bags that are
      // about to be gone.
      wipe('bag_still_there');
      wipe('auto_bookouts');
      wipe('batch_checks');
      wipe('scan_log');
      wipe('bags');
      wipe('batches');
      // What each grain Charge drew from the shelf. It has no key on batches on
      // purpose, so the 15-minute sync can return the bags of a deleted Charge.
      // After a reset those bags are not coming back: left in place, the sync
      // would put every bag ever drawn back on the shelf.
      wipe('shelf_spawn_booked');
      // The mixes go with the bags: what is left of a mix is a physical thing
      // on a shelf, and a clean slate means that shelf was emptied too.
      wipe('substrate_batches');
      // Kulturen im Labor überleben den Neustart oft: die Schale steht noch im
      // Kühlschrank, mit Etikett. Was sie war, bleibt in alte_etiketten — der
      // Scan nimmt sie damit wieder auf und druckt ein neues Etikett.
      alteEtikettenSichern(db);
      wipe('cultures');
      // Die höchste Nummer bleibt die Untergrenze: ein Etikett, dessen Zeile
      // gleich weg ist, klebt noch irgendwo, und seine Nummer darf nie ein
      // anderes Ding bekommen (nextBarcodeNumber).
      const hoechste = db.prepare('SELECT MAX(barcode) AS m FROM barcodes').get();
      if (hoechste && hoechste.m != null) _barcodeFloorAnheben(db, hoechste.m + 1);
      // Barcodes pointing at rows we just cleared; zone and rack barcodes stay valid.
      wipe('barcodes', "entity_type IN ('bag','culture','batch')");
    }
    if (opts.orders) {
      wipe('order_allocations');
      wipe('order_sync_log');
      wipe('order_items');
      wipe('shipments');
      wipe('orders');
      wipe('customer_identities');
      wipe('customers');
      // A pickup names the order it is for. With the orders gone it is a time
      // and a place for something nobody can look up. Unconfirmed ones the
      // receiver still holds open come back on the next reply anyway.
      wipe('pickups');
      wipe('pickup_cancellations');
    }
    if (opts.planning) {
      wipe('calendar_event_assignees');
      wipe('calendar_events');
      wipe('manual_tasks');
      wipe('notifications');
      wipe('maintenance_log');
      wipe('kpi_snapshots');
    }
    if (opts.stock) {
      // Material quantities and their ledger. Thresholds and the average
      // composition are configuration the operator tuned — not operational data
      // — so they survive; only the amounts and their history reset, ready for a
      // fresh physical count. The ledger goes with them: its rows reference
      // batch ids that a growing reset has just cleared, and a running total
      // carried over from deleted batches is exactly the drift this is meant to
      // clear out.
      wipe('inventory_log');
      // Every material column, read from the table, so one added later is not
      // left holding a figure the cleared ledger no longer explains.
      const stockCols = db
        .prepare('PRAGMA table_info(inventory)')
        .all()
        .map((c) => c.name)
        .filter((n) => /^stock_[a-z0-9_]+$/.test(n));
      if (stockCols.length) {
        const info = db
          .prepare('UPDATE inventory SET ' + stockCols.map((n) => n + '=0').join(', ') + ' WHERE id=1')
          .run();
        if (info.changes) counts.inventory = info.changes;
      }
    }
    invalidateBagZoneCache(db);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    invalidateBagZoneCache(db);
    throw e;
  }
  return counts;
}

function getScanEntryById(db, id) {
  return db.prepare('SELECT id, user_id, action, time FROM scan_log WHERE id = ?').get(id);
}

function deleteScanEntryById(db, id) {
  const info = db.prepare('DELETE FROM scan_log WHERE id = ?').run(id);
  if (info.changes > 0) {
    invalidateBagZoneCache(db); // P-06: row removed — rebuild cache lazily
    incrementDataVersion(db);
  }
  return info.changes > 0;
}

function clearScanLog(db) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM scan_log').run();
    invalidateBagZoneCache(db); // P-06
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// -- Harvests --
function insertHarvest(db, h) {
  if (!Number.isFinite(h.grams) || h.grams < 0) throw new Error('grams must be >= 0');
  const r = db
    .prepare('INSERT INTO harvests(time,batch,bag,species,strain,grams,flush,quality,notes) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(
      h.time,
      h.batch || null,
      h.bag || null,
      h.species || null,
      h.strain || null,
      h.grams,
      h.flush || 1,
      h.quality || null,
      h.notes || null
    );
  incrementDataVersion(db);
  return r.lastInsertRowid;
}

// -- Cultures --
// I-20: allowed parent types per child type. Enforced in insertCultures and
// updateCulture. Block batches are not cultures, so they're not in this map.
// G2G and GS both denote grain spawn cultures and share the same parent rules.
// Existing rows in the DB may already violate these rules — we don't run any
// retroactive cleanup, just enforce the constraint going forward.
const VALID_CULTURE_PARENT_TYPES = {
  // A slant is mostly streaked from a good plate, sometimes from a liquid
  // culture or another slant. Bought or from a print it has no parent, which
  // is why a parent stays optional for every type.
  MC: ['MC', 'PD', 'LC', 'SY'],
  // A plate streaked from a liquid culture is how an LC is checked and cleaned up.
  // A syringe drawn from an LC inoculates plates, new LCs and grain in one go.
  PD: ['MC', 'PD', 'LC', 'SY'],
  LC: ['MC', 'PD', 'LC', 'SY'],
  G2G: ['MC', 'PD', 'LC', 'SY', 'G2G', 'GS'],
  GS: ['MC', 'PD', 'LC', 'SY', 'G2G', 'GS'],
  // A syringe is drawn from something liquid or from a plate — never from grain,
  // which cannot be drawn into a syringe at all. Or it is refilled from a bigger
  // syringe: its ml then leave that one (_spritzeUmfuellen), so a 50 split into
  // a 20 and three 10s is still 50 ml in stock, not 100.
  SY: ['MC', 'PD', 'LC', 'SY'],
  // Impfdübel: a bag of wooden dowels inoculated from a liquid culture, a
  // syringe or a plate. Grain spawn inoculates them too, but a grain bag is not
  // a culture; it is written off in the scan log as "spawn:<Dübel id>".
  DU: ['MC', 'PD', 'LC', 'SY']
};

// Die Groessen, in denen Spritzen abgefuellt werden. Eine Spritze ohne Angabe
// ist eine 10er: so war jede, bevor es die Wahl gab (Migration 102).
const SYRINGE_SIZES = [10, 20, 50];
// Wie viele Duebel in einem Beutel Impfduebel sind, fuers Etikett ("ca. 100").
// Nur bei DU; eine leere oder unsinnige Angabe ist keine.
function duebelStueck(type, n) {
  if (type !== 'DU') return null;
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 && v <= 100000 ? v : null;
}
function syringeMl(type, ml) {
  if (type !== 'SY') return null;
  const n = Number(ml);
  return SYRINGE_SIZES.includes(n) ? n : 10;
}

function validateCultureParent(db, type, parentId) {
  if (!parentId) return null;
  const parent = db.prepare('SELECT type FROM cultures WHERE id = ?').get(parentId);
  if (!parent) return 'parent culture not found: ' + parentId;
  const allowed = VALID_CULTURE_PARENT_TYPES[type];
  if (!allowed) return 'unknown culture type: ' + type;
  if (allowed.length === 0) return type + ' cultures cannot have a parent';
  if (!allowed.includes(parent.type)) {
    return type + ' parent must be one of [' + allowed.join(', ') + '], got ' + parent.type;
  }
  return null;
}

// Eine Spritze aus einer anderen gefuellt: was in die neue geht, fehlt in der
// alten. ml > 0 nimmt, ml < 0 gibt zurueck (die neue wurde geloescht oder ihre
// Groesse korrigiert). Die alte steht dann angebrochen da (rest_ml), leer ist
// sie verbraucht. Aus einer, die schon raus ist, geht nichts mehr ab: sie
// bleibt nur die Herkunft. Mehr als drin ist nimmt es nicht, leer ist leer.
function _spritzeUmfuellen(db, parentId, ml) {
  const p = db
    .prepare('SELECT type, status, COALESCE(ml, 10) AS ml, rest_ml AS rest FROM cultures WHERE id = ?')
    .get(parentId);
  if (!p || p.type !== 'SY' || !ml) return;
  if (ml > 0) {
    if (!SYRINGE_STOCK_STATUSES.includes(p.status)) return;
    const rest = Math.max(0, (p.rest == null ? p.ml : p.rest) - ml);
    db.prepare(
      "UPDATE cultures SET rest_ml = ?, status = CASE WHEN ? <= 0 THEN 'used' ELSE status END WHERE id = ?"
    ).run(rest, rest, parentId);
    return;
  }
  // Zurueck nur in eine, aus der genommen wurde: angebrochen im Bestand, oder
  // vom Umfuellen leer und darum verbraucht.
  if (p.rest == null) return;
  const leer = p.status === 'used' && p.rest === 0;
  if (!SYRINGE_STOCK_STATUSES.includes(p.status) && !leer) return;
  const rest = p.rest - ml;
  db.prepare(
    "UPDATE cultures SET rest_ml = ?, status = CASE WHEN status = 'used' THEN 'active' ELSE status END WHERE id = ?"
  ).run(rest >= p.ml ? null : rest, parentId);
}

function insertCultures(db, cultures) {
  if (!cultures.length) return;
  const ins = db.prepare(
    `INSERT INTO cultures(id,type,species,strain,strain_id,parent_id,source,status,notes,created,strain_text,ml,stueck) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  // A phone numbers new cultures from its own list, which can be stale: two
  // phones making the same kind on the same day send the same ids. This used to
  // be an upsert, so the second request rewrote the first culture (size,
  // lineage, notes, date, and status back to active — a used syringe was in
  // stock again) and both phones printed the same barcode. Now a taken id
  // refuses the whole request (_idTaken, 409). The same request again (a
  // retry) finds every row exactly as it would write it; that writes nothing
  // and says replay, because a second phone sending the very same content
  // looks no different here.
  const have = db.prepare(
    'SELECT id,type,species,strain,strain_id,parent_id,source,status,notes,created,strain_text,ml,stueck FROM cultures WHERE id=?'
  );
  const taken = [];
  let same = 0;
  // Wrap the whole batch so a validation failure on culture N doesn't leave
  // cultures 1..N-1 committed without barcodes or a version bump (the callers
  // — POST /api/cultures and the MCP create_culture tool — don't wrap it).
  db.exec('BEGIN');
  try {
    for (const c of cultures) {
      // Reject self-cycles up front so the lineage walker never has to discover them.
      if (c.parentId && c.parentId === c.id) {
        throw new Error('Culture parent_id must not equal its own id (self-cycle rejected)');
      }
      // I-20: validate parent type against the child type (defence-in-depth —
      // the UI dropdown already filters by allowed types, but the API and MCP
      // tools accept arbitrary parentId so the constraint is enforceable here).
      const err = validateCultureParent(db, c.type, c.parentId || null);
      if (err) throw new Error('Invalid culture parent: ' + err);
      // Eine Groesse, die es nicht gibt, ist ein Fehler beim Anlegen; keine
      // Angabe ist die 10er, wie jede Spritze vor der Wahl.
      if (c.type === 'SY' && c.ml != null && !SYRINGE_SIZES.includes(Number(c.ml))) {
        throw new Error('Spritzen gibt es in ' + SYRINGE_SIZES.join(', ') + ' ml, nicht in ' + c.ml);
      }

      // Resolve strainId if provided
      const strainId = c.strainId || null;
      let species = c.species || null;
      let strain = c.strain || null;
      if (strainId) {
        const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(strainId);
        if (ms) {
          species = ms.name;
          strain = ms.kuerzel;
        }
      }
      const row = [
        c.id,
        c.type,
        species,
        strain,
        strainId,
        c.parentId || null,
        c.source || null,
        c.status || 'active',
        c.notes || '',
        c.created,
        c.strainText || '',
        syringeMl(c.type, c.ml),
        duebelStueck(c.type, c.stueck)
      ];
      // Checked as the loop goes, after the rows before it went in: the same
      // id twice in one request finds the first one taken.
      const old = have.get(c.id);
      if (old) {
        taken.push(c.id);
        if (Object.values(old).every((v, i) => v === row[i])) same++;
        continue;
      }
      ins.run(...row);
      // Aus einer Spritze umgefuellt: die ml gehen dort ab.
      if (c.type === 'SY' && c.parentId) _spritzeUmfuellen(db, c.parentId, row[11]);
    }
    if (taken.length) {
      if (same < cultures.length) throw _idTaken('culture', taken);
      const cultureBarcodes = assignBarcodes(
        db,
        'culture',
        cultures.map((c) => c.id)
      );
      db.exec('COMMIT');
      return { cultureBarcodes, replay: true };
    }
    // Assign numeric barcodes to all new cultures
    const cultureBarcodes = assignBarcodes(
      db,
      'culture',
      cultures.map((c) => c.id)
    );
    incrementDataVersion(db);
    db.exec('COMMIT');
    return { cultureBarcodes };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function updateCulture(db, id, fields) {
  // Defence-in-depth: even though parent_id isn't in the allowed list today,
  // reject self-cycle attempts up front.
  if ((fields.parentId != null && fields.parentId === id) || (fields.parent_id != null && fields.parent_id === id)) {
    throw new Error('Culture parent_id must not equal its own id (self-cycle rejected)');
  }
  // I-20: if a future update path ever lets parent_id through the allowed
  // list, validate the parent type against the child's existing type. This
  // covers both the camelCase and snake_case spellings.
  const incomingParent = fields.parentId != null ? fields.parentId : fields.parent_id != null ? fields.parent_id : null;
  if (incomingParent) {
    const cur = db.prepare('SELECT type FROM cultures WHERE id = ?').get(id);
    if (cur) {
      const err = validateCultureParent(db, cur.type, incomingParent);
      if (err) throw new Error('Invalid culture parent: ' + err);
    }
  }
  // Handle strainId update
  if (fields.strainId != null) {
    const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(fields.strainId);
    if (!ms) throw new Error('Pilzsorte nicht gefunden');
    db.prepare('UPDATE cultures SET strain_id=?,species=?,strain=? WHERE id=?').run(
      fields.strainId,
      ms.name,
      ms.kuerzel,
      id
    );
  }
  // Eine Spritze mit der falschen Groesse angelegt: die Groesse ist korrigierbar,
  // aber nur an einer Spritze und nur auf eine, die es gibt.
  if (fields.ml != null) {
    const cur = db.prepare('SELECT type FROM cultures WHERE id = ?').get(id);
    if (!cur || cur.type !== 'SY') throw new Error('Eine Größe hat nur eine Spritze');
    if (!SYRINGE_SIZES.includes(Number(fields.ml))) {
      throw new Error('Spritzen gibt es in ' + SYRINGE_SIZES.join(', ') + ' ml, nicht in ' + fields.ml);
    }
    fields.ml = Number(fields.ml);
    // Umgefuellt und die Groesse war falsch: die Herkunft bekommt den
    // Unterschied zurueck oder gibt ihn ab.
    const alt = db.prepare('SELECT parent_id, COALESCE(ml, 10) AS ml, status FROM cultures WHERE id = ?').get(id);
    if (alt.parent_id && SYRINGE_STOCK_STATUSES.includes(alt.status)) {
      _spritzeUmfuellen(db, alt.parent_id, fields.ml - alt.ml);
    }
    // Ein Rest, der in die neue Groesse nicht passt, war keiner.
    db.prepare('UPDATE cultures SET rest_ml = NULL WHERE id = ? AND rest_ml >= ?').run(id, fields.ml);
  }
  // In die Forschung und wieder heraus: true setzt den Zeitpunkt, false loescht
  // ihn. Ein zweites true laesst den ersten Zeitpunkt stehen.
  if (fields.research !== undefined) {
    if (typeof fields.research !== 'boolean') throw new Error('research must be true or false');
    if (fields.research) {
      db.prepare('UPDATE cultures SET research_at=? WHERE id=? AND research_at IS NULL').run(
        new Date().toISOString(),
        id
      );
    } else {
      db.prepare('UPDATE cultures SET research_at=NULL WHERE id=?').run(id);
    }
  }
  const allowed = ['status', 'notes', 'species', 'strain', 'source', 'strain_text', 'ml'];
  // Map camelCase to snake_case for DB
  if (fields.strainText != null && fields.strain_text == null) {
    fields.strain_text = fields.strainText;
  }
  const cols = Object.keys(fields).filter((k) => allowed.includes(k));
  if (!cols.length && fields.strainId == null) {
    if (fields.research !== undefined) incrementDataVersion(db);
    return;
  }
  if (cols.length) {
    const sets = cols.map((c) => `${c}=?`).join(',');
    db.prepare(`UPDATE cultures SET ${sets} WHERE id=?`).run(...cols.map((c) => fields[c]), id);
  }
  incrementDataVersion(db);
}

/** Get a single culture by ID with strain info and lineage (parent + children) */
function getCultureById(db, id) {
  const r = db.prepare('SELECT * FROM cultures WHERE id=?').get(id);
  if (!r) return null;
  let strainName = null,
    strainKuerzel = null;
  if (r.strain_id) {
    const ms = db.prepare('SELECT name, kuerzel FROM mushroom_strains WHERE id=?').get(r.strain_id);
    if (ms) {
      strainName = ms.name;
      strainKuerzel = ms.kuerzel;
    }
  }
  const parent = r.parent_id
    ? db.prepare('SELECT id, type, species, strain, status FROM cultures WHERE id=?').get(r.parent_id)
    : null;
  const children = db
    .prepare('SELECT id, type, species, strain, status, created FROM cultures WHERE parent_id=? ORDER BY created')
    .all(id);
  const batches = db
    .prepare(
      'SELECT batch_id, species, strain, batch_type, created, due FROM batches WHERE source_id=? ORDER BY created'
    )
    .all(id)
    .map((b) => ({
      batchId: b.batch_id,
      species: b.species,
      strain: b.strain,
      batchType: b.batch_type,
      created: b.created,
      due: b.due
    }));
  return {
    id: r.id,
    type: r.type,
    species: r.species,
    strain: r.strain,
    strainId: r.strain_id || null,
    strainName,
    strainKuerzel,
    strainText: r.strain_text || '',
    ml: r.ml || null,
    restMl: r.rest_ml == null ? null : r.rest_ml,
    stueck: r.stueck || null,
    parentId: r.parent_id,
    parent: parent || null,
    source: r.source,
    status: r.status,
    notes: r.notes,
    created: r.created,
    researchAt: r.research_at || null,
    children,
    batches
  };
}

// Ist aus dieser Kultur schon etwas angesetzt: eine Kultur oder eine Charge?
function cultureHasOffspring(db, id) {
  return !!(
    db.prepare('SELECT 1 FROM cultures WHERE parent_id = ? LIMIT 1').get(id) ||
    db.prepare('SELECT 1 FROM batches WHERE source_id = ? LIMIT 1').get(id)
  );
}

function deleteCulture(db, id, wer) {
  return withSavepoint(db, 'mt_kultur_weg', () => {
    _verknuepfungGeht(db, 'cultureId', [id], wer);
    // Eine umgefuellte, die noch da ist, gibt ihre ml der Spritze zurueck, aus
    // der sie kam. Eine verkaufte oder verbrauchte nicht: die ml sind weg.
    const sy = db
      .prepare("SELECT parent_id, COALESCE(ml, 10) AS ml, status FROM cultures WHERE id = ? AND type = 'SY'")
      .get(id);
    const info = db.prepare('DELETE FROM cultures WHERE id=?').run(id);
    if (info.changes > 0 && sy && sy.parent_id && SYRINGE_STOCK_STATUSES.includes(sy.status)) {
      _spritzeUmfuellen(db, sy.parent_id, -sy.ml);
    }
    if (info.changes > 0) incrementDataVersion(db);
    return info.changes > 0;
  });
}

// -- Tasks --
// S-23: what a CalDAV uid is allowed to look like — the one definition.
//
// It ends up as a file name (`<uid>.ics`) inside the calendar directory, so the
// separators and NUL have to be out; with those gone a uid cannot address a
// second path component and traversal is impossible on POSIX and Windows alike.
// This is the charset the sync-back paths in server.js have always demanded of
// a uid on the way *out* of a file; it had no counterpart on the way in, which
// is how a request body's caldavUid could name a path.
//
// Kept here rather than in server.js because both the file writer and the two
// rows that store the value need it, and two copies of a rule like this is how
// one of them quietly stops matching.
// 200 and not 120: the read-side regexes have no cap at all, and every
// difference between the two is a value one of them accepts and the other
// refuses. 200 is the length this codebase already uses for an id
// (validateLengths on calendar events, cultures, batches), and `uid + '.ics'`
// still fits any filesystem's 255-byte name limit — which is the only reason
// there is a cap here at all.
const CALDAV_UID_RE = /^[A-Za-z0-9\-_.@]{1,200}$/;

function isValidCaldavUid(uid) {
  return typeof uid === 'string' && CALDAV_UID_RE.test(uid);
}

/** A uid we would refuse to write is not worth storing — it becomes null and
 *  the next sync mints a fresh one, instead of leaving a row that can never
 *  reach a calendar and never says why. */
function cleanCaldavUid(uid) {
  return isValidCaldavUid(uid) ? uid : null;
}

function insertTask(db, t) {
  const r = db
    .prepare(
      'INSERT INTO manual_tasks(text,priority,done,created,assignee,due_date,due_time,due_end_time,description,caldav_uid,caldav_synced,private,recurrence,recurrence_until) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      t.text,
      t.priority || 'med',
      t.done ? 1 : 0,
      t.created,
      t.assignee || null,
      t.dueDate || null,
      t.dueTime || null,
      t.dueEndTime || null,
      t.description || null,
      cleanCaldavUid(t.caldavUid),
      t.caldavSynced || null,
      t.private ? 1 : 0,
      t.recurrence || null,
      t.recurrenceUntil || null
    );
  incrementDataVersion(db);
  return r.lastInsertRowid;
}

function updateTaskById(db, id, fields) {
  const map = {
    done: 'done',
    caldavUid: 'caldav_uid',
    caldavSynced: 'caldav_synced',
    text: 'text',
    priority: 'priority',
    assignee: 'assignee',
    dueDate: 'due_date',
    dueTime: 'due_time',
    dueEndTime: 'due_end_time',
    description: 'description',
    private: 'private',
    recurrence: 'recurrence',
    recurrenceUntil: 'recurrence_until'
  };
  const entries = Object.entries(fields).filter(([k]) => map[k]);
  if (!entries.length) return;
  // I-15: bump SEQUENCE on any meaningful update (RFC 5545 §3.8.7.4) so
  // CalDAV clients see the change. Skip pure caldavSynced bookkeeping
  // updates so we don't spuriously invalidate cached calendar entries.
  const meaningful = entries.some(([k]) => k !== 'caldavSynced' && k !== 'caldavUid');
  const sets = entries.map(([k]) => `${map[k]}=?`).join(',') + (meaningful ? ', sequence=sequence+1' : '');
  // The fourth place that stores a caldav uid, and the last one that did not go
  // through the rule. Same reason as the other three: a uid we would refuse to
  // write is not worth keeping, and the next sync mints a fresh one.
  const vals = entries.map(([k, v]) => {
    if (k === 'done' || k === 'private') return v ? 1 : 0;
    if (k === 'caldavUid') return cleanCaldavUid(v);
    return v;
  });
  db.prepare(`UPDATE manual_tasks SET ${sets} WHERE id=?`).run(...vals, id);
  incrementDataVersion(db);
}

function readTaskById(db, id) {
  const r = db.prepare('SELECT * FROM manual_tasks WHERE id=?').get(id);
  if (!r) return null;
  return {
    id: r.id,
    text: r.text,
    priority: r.priority,
    done: r.done === 1,
    created: r.created,
    assignee: r.assignee,
    dueDate: r.due_date,
    dueTime: r.due_time,
    dueEndTime: r.due_end_time,
    description: r.description,
    caldavUid: r.caldav_uid,
    caldavSynced: r.caldav_synced,
    private: r.private === 1,
    recurrence: r.recurrence || null,
    recurrenceUntil: r.recurrence_until || null,
    // The pushes write this row, and taskToVTODO writes 0 for a row without it.
    sequence: r.sequence || 0
  };
}

// Check whether a user is allowed to modify or delete a task.
// Admins can always modify. Otherwise, the user must be named in the
// task's assignee field (comma-separated) OR the task must be
// unassigned (null/empty assignee means "for everyone").
/** The assignee column is a comma-separated list. One place that says so. */
function taskAssignees(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function canUserModifyTask(db, username, taskId, isAdmin) {
  if (isAdmin) return true;
  const r = db.prepare('SELECT assignee FROM manual_tasks WHERE id=?').get(taskId);
  if (!r) return false;
  const assignees = taskAssignees(r.assignee);
  if (!assignees.length) return true;
  return assignees.includes(username);
}

/**
 * May this user see this task at all?
 *
 * The task dialog has a checkbox reading "only visible to the assigned person".
 * It was honoured in exactly one place — autoPushTaskCaldav skips the shared
 * calendar for it — and nowhere else. readAll selected every row with no
 * filter, GET /api/data handed the payload to any authenticated session, and
 * the client read the flag only in the edit dialog, never in a render path. One
 * request therefore returned every note somebody had marked private, which for
 * a task list means sickness, warnings and personnel matters.
 *
 * Takes the row rather than an id: the callers already hold whole rows, and a
 * SELECT per task turns one payload into hundreds of queries.
 *
 * ⚠️ **Fails closed when the row does not carry `private`.** A mapper that
 * forgets the column must not silently come to mean "public" — that is exactly
 * how the MCP briefing kept handing out what the web payload had started
 * filtering. Every task mapper in this file carries it; the guard is for the
 * next one.
 *
 * ⚠️ **A private task with no assignee stays visible, and that is deliberate.**
 * There is no created_by column, so such a row belongs to nobody; hiding it
 * would lose the note for whoever typed it, with no way to get it back. The
 * checkbox's own words say nothing about the case where there is no assigned
 * person. Making that case impossible is a question for the dialog, not for a
 * read filter that would eat data to answer it.
 */
function canUserSeeTask(db, task, username, isAdmin) {
  if (isAdmin) return true;
  if (!task || task.private === undefined) return false;
  if (!task.private) return true;
  const assignees = taskAssignees(task.assignee);
  if (!assignees.length) return true;
  if (assignees.includes(username)) return true;
  // ⚠️ **The assignee picker offers two namespaces, and only one of them can
  // log in.** app.js merges `users[].username` with `team_members[].name`, and
  // a team member is a free-text row with no account and no key to one. A
  // private task assigned only to such a name would otherwise be visible to
  // nobody but an admin — including whoever typed it, who cannot get it back
  // because there is no created_by column. That is the same data loss the
  // no-assignee case above is written to avoid, so it takes the same answer:
  // when there is no account to keep it for, it is not kept from anyone.
  const konten = db
    .prepare('SELECT COUNT(*) AS n FROM users WHERE username IN (' + assignees.map(() => '?').join(',') + ')')
    .get(...assignees);
  return !(konten && konten.n > 0);
}

function readTaskByCaldavUid(db, caldavUid) {
  const r = db.prepare('SELECT * FROM manual_tasks WHERE caldav_uid = ?').get(caldavUid);
  if (!r) return null;
  return {
    id: r.id,
    text: r.text,
    priority: r.priority,
    done: r.done === 1,
    created: r.created,
    assignee: r.assignee,
    dueDate: r.due_date,
    dueTime: r.due_time,
    dueEndTime: r.due_end_time,
    description: r.description,
    caldavUid: r.caldav_uid,
    caldavSynced: r.caldav_synced,
    private: r.private === 1,
    recurrence: r.recurrence || null,
    recurrenceUntil: r.recurrence_until || null
  };
}

function readBatchById(db, batchId) {
  const r = db.prepare('SELECT * FROM batches WHERE batch_id=?').get(batchId);
  if (!r) return null;
  const bagRows = db.prepare('SELECT bag_id, bag_kg FROM bags WHERE batch_id = ? ORDER BY bag_id').all(batchId);
  return mapBatchRow(r, bagRows, db);
}

function deleteTaskById(db, id) {
  db.prepare('DELETE FROM manual_tasks WHERE id=?').run(id);
  incrementDataVersion(db);
}

// -- Team Members --
function insertMember(db, m) {
  const r = db.prepare('INSERT INTO team_members(name,role,added) VALUES(?,?,?)').run(m.name, m.role || null, m.added);
  incrementDataVersion(db);
  return r.lastInsertRowid;
}

function deleteMember(db, id) {
  db.prepare('DELETE FROM team_members WHERE id=?').run(id);
  incrementDataVersion(db);
}

// -- CalDAV Config --
function updateCaldavCfg(db, c) {
  db.prepare('UPDATE caldav_config SET enabled=? WHERE id=1').run(c.enabled ? 1 : 0);
  incrementDataVersion(db);
}

// -- DuckDNS Config --
function getDuckdnsCfg(db) {
  const row = db.prepare('SELECT * FROM duckdns_config WHERE id = 1').get();
  return {
    enabled: row.enabled === 1,
    domain: row.domain || '',
    token: row.token || '',
    lastIpUpdate: row.last_ip_update || null,
    lastIp: row.last_ip || null,
    fallbackLast: row.fallback_last || null,
    leEnabled: row.le_enabled === 1,
    leLastRenewal: row.le_last_renewal || null,
    leExpiry: row.le_expiry || null
  };
}

// Writes only the fields `cfg` carries; one it leaves out keeps its stored
// value. All four used to be written every time, so a request that sent only
// some of them reset the rest: without `leEnabled` the certificate renewal was
// switched off, without `enabled` the updater stopped, without `domain` the
// name was wiped. Rotating the token with a request that carried nothing but
// the token would have done all three.
function updateDuckdnsCfg(db, cfg) {
  const sets = [];
  const vals = [];
  if (cfg.enabled !== undefined) {
    sets.push('enabled=?');
    vals.push(cfg.enabled ? 1 : 0);
  }
  if (cfg.domain !== undefined) {
    sets.push('domain=?');
    vals.push(cfg.domain || '');
  }
  if (cfg.token !== undefined) {
    sets.push('token=?');
    vals.push(cfg.token || '');
  }
  if (cfg.leEnabled !== undefined) {
    sets.push('le_enabled=?');
    vals.push(cfg.leEnabled ? 1 : 0);
  }
  if (!sets.length) return;
  db.prepare('UPDATE duckdns_config SET ' + sets.join(',') + ' WHERE id=1').run(...vals);
  incrementDataVersion(db);
}

function updateDuckdnsStatus(db, fields) {
  const sets = [];
  const vals = [];
  if (fields.lastIpUpdate !== undefined) {
    sets.push('last_ip_update=?');
    vals.push(fields.lastIpUpdate);
  }
  if (fields.lastIp !== undefined) {
    sets.push('last_ip=?');
    vals.push(fields.lastIp);
  }
  // Written only by scripts/duckdns-fallback.js. Kept apart from
  // last_ip_update so that neither writer can silence the other's alarm.
  if (fields.fallbackLast !== undefined) {
    sets.push('fallback_last=?');
    vals.push(fields.fallbackLast);
  }
  if (fields.leLastRenewal !== undefined) {
    sets.push('le_last_renewal=?');
    vals.push(fields.leLastRenewal);
  }
  if (fields.leExpiry !== undefined) {
    sets.push('le_expiry=?');
    vals.push(fields.leExpiry);
  }
  if (sets.length) db.prepare('UPDATE duckdns_config SET ' + sets.join(',') + ' WHERE id=1').run(...vals);
}

// -- Harvest Feed Config --
//
// One row, same shape as the other integrations. `secret` never leaves this
// file towards a client: the API hands out `hasSecret` instead, and an update
// that omits it keeps the stored one — otherwise loading the form and pressing
// Save would silently blank it.
/**
 * "250,500,1000" back into [250, 500, 1000].
 *
 * A split and not a validator. What may go in is decided once, on the way in
 * (harvestFeed.packSizes) — repeating the rules here would mean two places to
 * change and one of them forgotten. Unreadable entries are dropped rather than
 * thrown on: a hand-edited row must not make the settings page unopenable.
 */
function splitPackSizes(raw) {
  return (
    String(raw || '')
      .split(',')
      // ⚠️ Number and not parseInt, for the same reason as over there, and this
      // is where it was caught: parseInt('9e9') is 9 and parseInt('500g') is 500.
      // The feed itself re-checks the range and would have dropped the 9, so the
      // damage was confined to the settings page — which offered a 9 g box.
      .map((s) => Number(String(s).trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  );
}

function getHarvestFeedCfg(db) {
  const row = db.prepare('SELECT * FROM harvest_feed_config WHERE id = 1').get();
  if (!row) return null;
  return {
    enabled: row.enabled === 1,
    url: row.url || '',
    secret: row.secret || '',
    intervalMin: row.interval_min ?? 15,
    freshDays: row.fresh_days ?? 3,
    plannedDays: row.planned_days ?? 28,
    leadDays: row.lead_days ?? 0,
    strain: row.strain !== 0,
    site: row.site || '',
    packSizes: splitPackSizes(row.pack_sizes),
    lastAt: row.last_at || null,
    lastOk: row.last_ok === null || row.last_ok === undefined ? null : row.last_ok === 1,
    lastError: row.last_error || null
  };
}

function updateHarvestFeedCfg(db, cfg) {
  db.prepare(
    `UPDATE harvest_feed_config
        SET enabled=?, url=?, secret=?, interval_min=?, fresh_days=?,
            planned_days=?, lead_days=?, strain=?, site=?, pack_sizes=?, release_mode=?
      WHERE id=1`
  ).run(
    cfg.enabled ? 1 : 0,
    cfg.url || '',
    cfg.secret || '',
    cfg.intervalMin ?? 15,
    cfg.freshDays ?? 3,
    cfg.plannedDays ?? 28,
    cfg.leadDays ?? 0,
    cfg.strain === false ? 0 : 1,
    cfg.site || '',
    // Stored as text, canonical: ascending, deduplicated, comma-separated. The
    // caller has already put it through harvestFeed.packSizes; anything else
    // that reaches here is written as it comes and read back leniently.
    Array.isArray(cfg.packSizes) ? cfg.packSizes.join(',') : String(cfg.packSizes || ''),
    // The column stays and is always 1. Dropping it would cost a migration, and
    // an older build reading this database would read the missing switch as
    // "off" and go back to publishing harvest totals — the exact failure this
    // change exists to remove.
    1
  );
  incrementDataVersion(db);
}

/**
 * Record how the last attempt went.
 *
 * Kept apart from the config write so a failing receiver cannot bump the data
 * version every quarter of an hour — and so "when did this last work?" survives
 * a restart. Without it, a feed that quietly stopped delivering looks exactly
 * like one that is working.
 */
function updateHarvestFeedStatus(db, { at, ok, error }) {
  db.prepare('UPDATE harvest_feed_config SET last_at=?, last_ok=?, last_error=? WHERE id=1').run(
    at || new Date().toISOString(),
    ok ? 1 : 0,
    ok ? null : String(error || '').slice(0, 500)
  );
}

// -- Release for sale --
//
// One row per species: how much of it a shop may sell, and until when. Grams,
// because that is what the scale says and what `harvests` stores — the
// conversion to whatever a shop lists in belongs at the far end, once.

/** Today as YYYY-MM-DD, local time. A release runs out at the end of a day, not at UTC midnight. */
function localDay(at) {
  const d = at || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Every species string this database has ever used, verbatim.
 *
 * The species string is a join key: the feed sends it as it stands ("Lions Mane
 * (LM)") and a receiver matches on it literally. Offering this list instead of a
 * text field is what stops a hand-typed "Lions Mane" from being recorded as a
 * release that matches nothing and disappears without an error.
 *
 * ⚠️ Both tables, not just `harvests`. Produce can be set aside before it
 * comes off the rack — a sale is often planned that way — and a species
 * that is only planned has no harvest row yet. Reading `harvests` alone would
 * leave exactly those out of the list, which sends the person back to typing.
 *
 * Same columns buildPayload() reads, and that is the point: what can be picked
 * is what the receiver will be matching on.
 */
function listKnownSpecies(db) {
  return db
    .prepare(
      `SELECT species FROM harvests WHERE species IS NOT NULL AND species <> ''
       UNION
       SELECT species FROM batches  WHERE species IS NOT NULL AND species <> ''
       ORDER BY species`
    )
    .all()
    .map((r) => r.species);
}

/** Every release, expired ones included — they are the interesting ones in a list. */
function listHarvestReleases(db, at) {
  const today = localDay(at);
  return db
    .prepare('SELECT species, grams, valid_until, note, updated FROM harvest_release ORDER BY species')
    .all()
    .map((r) => ({
      species: r.species,
      grams: r.grams || 0,
      validUntil: r.valid_until || null,
      note: r.note || '',
      updated: r.updated,
      expired: !!(r.valid_until && r.valid_until < today)
    }));
}

/**
 * Only what may actually go out right now, keyed by species.
 *
 * Expired and zero rows are dropped rather than reported as 0, so a caller
 * cannot accidentally read "released: 0" as "released, none left" — the two
 * mean different things to a shop and only one of them should be published.
 */
function activeHarvestReleases(db, at) {
  const today = localDay(at);
  const out = new Map();
  for (const r of db.prepare('SELECT species, grams, valid_until FROM harvest_release').all()) {
    if (!(r.grams > 0)) continue;
    if (r.valid_until && r.valid_until < today) continue;
    out.set(r.species, { grams: r.grams, validUntil: r.valid_until || null });
  }
  return out;
}

/**
 * May this user set produce aside for sale?
 *
 * Twin of requireShipping()'s rule in server.js, and here for the same reason it
 * exists there: recording a harvest is lab work that every worker does, but a
 * release names the quantity a shop may publicly offer. Every other write to
 * `harvest_release` sits behind requireAdmin, so without this the harvest route
 * would be a way around it.
 *
 * Not requireAdmin, though. The whole point of releasing at the scale is that the
 * person holding the bag does it, and that person is usually not an admin —
 * admin-only would move the decision back to a desk, which is the arrangement this
 * feature replaced. So: a capability an admin grants, exactly like can_ship.
 */
function mayRelease(actor) {
  if (!actor) return false;
  return actor.role === 'admin' || actor.can_release === 1;
}

function setHarvestRelease(db, { species, grams, validUntil, note }, at) {
  const name = String(species || '').trim();
  if (!name) throw new Error('setHarvestRelease: species required');
  const g = Number(grams);
  if (!Number.isFinite(g) || g < 0) throw new Error('setHarvestRelease: grams must be a number >= 0');
  const until = validUntil ? String(validUntil).slice(0, 10) : null;
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('setHarvestRelease: validUntil must be YYYY-MM-DD');
  db.prepare(
    `INSERT INTO harvest_release(species, grams, valid_until, note, updated) VALUES(?,?,?,?,?)
     ON CONFLICT(species) DO UPDATE SET grams=excluded.grams, valid_until=excluded.valid_until,
                                        note=excluded.note, updated=excluded.updated`
    // `at` and not the wall clock, so a row's `updated` cannot contradict the
    // window derived from the same instant. listHarvestReleases shows `updated`
    // in the settings table, where a back-dated release stamped "now" reads as a
    // system that disagrees with itself.
  ).run(name, g, until, String(note || '').slice(0, 200), (at || new Date()).toISOString());
  incrementDataVersion(db);
}

/**
 * Put more of a species aside, straight from the scale.
 *
 * The twin of setHarvestRelease, and the difference is the whole point: this one
 * **adds**. Two harvests in one afternoon both go into the same crate, so a set
 * would silently overwrite the first — and the person typing the second number
 * is looking at a bag, not at the table. setHarvestRelease stays for that table,
 * where someone can see the number they are replacing.
 *
 * An expired or emptied row is not extended, it is **replaced**. A release that
 * has run out is a crate that is gone; adding to it would otherwise land grams
 * behind a date already in the past, where nothing publishes them and nobody
 * can see why. Same for a row sitting at zero.
 *
 * `days` sets the expiry for a row that starts fresh, and defaults to the feed's
 * own freshness window. An existing, still-valid row keeps its own date: a crate
 * that should be empty on Wednesday does not become fresher because something was
 * added on Wednesday. Extending is a decision, and it belongs in the table where
 * it is visible.
 *
 * ⚠️ Both gates live **here** and not in the route: whoever records a harvest next
 * — a second endpoint, the MCP tool, an importer — inherits them instead of having
 * to remember them.
 *
 * `actor` is **required**, and that is the point rather than an inconvenience. A
 * release decides the amount a shop may publicly offer, so it is the one part of
 * recording a harvest that is not a lab act. An optional permission argument is
 * one a caller forgets; a required one refuses to run without an answer.
 *
 * @param {{role?: string, can_release?: number}} arg1.actor who is asking. Admin,
 *   or a user an admin granted `can_release`.
 * @returns {{grams: number, validUntil: string|null, fresh: boolean}} the row as
 *   it now stands, and whether this call started it.
 */
function addHarvestRelease(db, { species, grams, days, actor }, at) {
  const name = String(species || '').trim();
  if (!name) throw new Error('addHarvestRelease: species required');
  const g = Number(grams);
  if (!Number.isFinite(g) || g <= 0) throw new Error('addHarvestRelease: grams must be a number > 0');
  if (!mayRelease(actor)) throw new Error('addHarvestRelease: not allowed to release for sale');

  const now = at || new Date();
  const today = localDay(now);
  const row = db.prepare('SELECT grams, valid_until FROM harvest_release WHERE species = ?').get(name);
  const running = !!row && row.grams > 0 && !(row.valid_until && row.valid_until < today);

  if (running) {
    db.prepare('UPDATE harvest_release SET grams = grams + ?, updated = ? WHERE species = ?').run(
      g,
      now.toISOString(),
      name
    );
    incrementDataVersion(db);
    // No second SELECT: better-sqlite3 is synchronous, so nothing can have
    // interleaved between the read above and this add. Re-reading would only
    // suggest the arithmetic is in doubt and send the next reader hunting for a
    // concurrency story that is not there.
    return { grams: row.grams + g, validUntil: row.valid_until || null, fresh: false };
  }

  // `>= 0`, not `> 0`. freshDays 0 is a real setting — only today's harvests count
  // as fresh — and it has to mean "expires tonight", not "never expires". The
  // likely error is the forgotten release, so the fail-safe direction is a window
  // that closes; an open-ended crate is the one outcome the date exists to avoid.
  const n = Math.floor(Number(days === undefined || days === null ? getHarvestFeedCfg(db).freshDays : days));
  let until = null;
  if (Number.isFinite(n) && n >= 0) {
    const d = new Date(now.getTime());
    d.setDate(d.getDate() + n);
    until = localDay(d);
  }
  setHarvestRelease(db, { species: name, grams: g, validUntil: until, note: '' }, now);
  return { grams: g, validUntil: until, fresh: true };
}

function deleteHarvestRelease(db, species) {
  const info = db.prepare('DELETE FROM harvest_release WHERE species = ?').run(String(species || ''));
  if (info.changes) incrementDataVersion(db);
  return info.changes;
}

// -- Pickups --
//
// Rows here originate outside this machine: they arrive in the reply to an
// outbound harvest feed push. harvest-feed.js validates the protocol before
// anything gets this far; the clamps below are the second fence, so that a
// caller which skipped that step still cannot write an unbounded string.
//
// The whole table is upsert-by-id. See migration v60 for why.

/** How many pickup rows this table will hold. See storePickup(). */
const PICKUP_MAX_ROWS = 5000;
const PICKUP_TEXT_MAX = 200;

function clampText(v, max) {
  if (v === null || v === undefined) return null;
  const s = String(v).slice(0, max || PICKUP_TEXT_MAX);
  return s || null;
}

/**
 * Store one pickup, keyed by its id.
 *
 * Returns 'inserted', 'updated' or 'unchanged'. The caller uses that to decide
 * whether anything worth telling anyone about happened: a receiver repeats every
 * open pickup on every push, so most writes here are a no-op and must not look
 * like news.
 *
 * A row that arrives again after it was confirmed goes back to unconfirmed.
 * That is deliberate. Still being sent means the receiver never registered the
 * confirmation, and confirming again is cheap; the alternative is a pickup that
 * repeats forever because we decided once that we had already answered.
 */
function storePickup(db, p) {
  const id = String((p && p.id) || '').trim();
  if (!id) throw new Error('storePickup: id required');
  if (id.length > 128) throw new Error('storePickup: id too long');

  const next = {
    order_ref: clampText(p.order, 64),
    slot: clampText(p.slot, 64),
    slot_text: clampText(p.slotText, 120),
    place: clampText(p.place, 120),
    from_time: clampText(p.from, 32),
    to_time: clampText(p.to, 32),
    tz: clampText(p.zone, 64),
    // Stored as JSON rather than a child table: the list is small, it is never
    // queried across rows, and it belongs to whoever sent it — a schema for
    // someone else's line items would go stale without anyone noticing.
    items: p.items && p.items.length ? JSON.stringify(p.items).slice(0, 8000) : null,
    overbooked: p.overbooked === true ? 1 : 0
  };

  const now = new Date().toISOString();
  // A booking for an id that was withdrawn earlier: the newer statement wins,
  // and the stale receipt goes. Leaving it would put the id in `pickupsDone` as
  // a withdrawal at the same time as the row exists as a pickup.
  db.prepare('DELETE FROM pickup_cancellations WHERE id = ?').run(id);

  const old = db.prepare('SELECT * FROM pickups WHERE id = ?').get(id);
  if (!old) {
    // A receiver that invents a fresh id every time would otherwise grow this
    // file without limit. Refusing beats deleting the oldest: the ones already
    // here have been shown to someone, and dropping those to make room for junk
    // is the wrong way round.
    const total = db.prepare('SELECT COUNT(*) AS c FROM pickups').get().c;
    if (total >= PICKUP_MAX_ROWS) throw new Error('storePickup: pickup table is full (' + total + ' rows)');
    db.prepare(
      `INSERT INTO pickups(id, order_ref, slot, slot_text, place, from_time, to_time, tz, items,
                           overbooked, received, updated, acked_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
    ).run(
      id,
      next.order_ref,
      next.slot,
      next.slot_text,
      next.place,
      next.from_time,
      next.to_time,
      next.tz,
      next.items,
      next.overbooked,
      now,
      now
    );
    incrementDataVersion(db);
    return 'inserted';
  }

  const same = Object.keys(next).every((k) => (old[k] ?? null) === next[k]);
  if (same && old.acked_at === null) return 'unchanged';

  db.prepare(
    `UPDATE pickups SET order_ref=?, slot=?, slot_text=?, place=?, from_time=?, to_time=?, tz=?,
                        items=?, overbooked=?, updated=?, acked_at=NULL
      WHERE id=?`
  ).run(
    next.order_ref,
    next.slot,
    next.slot_text,
    next.place,
    next.from_time,
    next.to_time,
    next.tz,
    next.items,
    next.overbooked,
    now,
    id
  );
  // Re-arming the confirmation is not something a screen should redraw for.
  if (!same) incrementDataVersion(db);
  return 'updated';
}

/**
 * Withdraw pickups the receiver has taken back.
 *
 * The pickup row goes; a receipt stays behind so the withdrawal can be
 * confirmed on the next push. Both halves are idempotent, and they have to be:
 * the receiver reports a withdrawal whether or not its earlier reply got
 * through, because it has no way of telling. An id that was never stored here
 * is therefore the ordinary case and not an error — it deletes nothing, records
 * the receipt, and returns quietly.
 *
 * Returns what happened, because "removed 0 of 3" and "removed 3 of 3" are the
 * difference between a receiver repeating itself and one that is out of step.
 */
function cancelPickups(db, ids) {
  const out = { removed: 0, recorded: 0, skipped: 0 };
  if (!Array.isArray(ids) || !ids.length) return out;
  const at = new Date().toISOString();
  const del = db.prepare('DELETE FROM pickups WHERE id = ?');
  const known = db.prepare('SELECT 1 AS x FROM pickup_cancellations WHERE id = ?');
  const ins = db.prepare('INSERT INTO pickup_cancellations(id, at, acked_at) VALUES(?,?,NULL)');
  // Still being sent means the confirmation never registered at the far end, so
  // say it again. Same reasoning as the re-arm in storePickup().
  const rearm = db.prepare('UPDATE pickup_cancellations SET acked_at=NULL WHERE id=?');
  let room = PICKUP_MAX_ROWS - db.prepare('SELECT COUNT(*) AS c FROM pickup_cancellations').get().c;
  let inserted = 0;

  db.exec('BEGIN');
  try {
    for (const raw of ids) {
      const id = String(raw || '').trim();
      // Junk in the list must not cost the ids beside it.
      if (!id || id.length > 128) {
        out.skipped++;
        continue;
      }
      out.removed += del.run(id).changes;
      if (known.get(id)) {
        rearm.run(id);
        out.recorded++;
        continue;
      }
      // Same ceiling as the pickups table, for the same reason: a receiver
      // inventing ids must not be able to grow this file without limit.
      if (room <= 0) {
        out.skipped++;
        continue;
      }
      ins.run(id, at);
      room--;
      inserted++;
      out.recorded++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  // A repeat that only re-armed a confirmation changed nothing anyone can see.
  if (out.removed || inserted) incrementDataVersion(db);
  return out;
}

/**
 * The ids the receiver has not been told about yet — bookings and withdrawals
 * alike, because it is waiting on both and stops repeating either one only when
 * it comes back in `pickupsDone`.
 *
 * ⚠️ Twin of the query in buildPayload() in harvest-feed.js, which is the one
 * that actually fills the outgoing field. A test asserts the two agree; if you
 * change what counts as unconfirmed, change it in both.
 */
function unackedPickupIds(db, limit) {
  const n = Math.max(1, Math.min(1000, Number(limit) || 500));
  const rows = db
    .prepare(
      `SELECT id, ord FROM (
           SELECT id, received AS ord FROM pickups WHERE acked_at IS NULL
           UNION ALL
           SELECT id, at AS ord FROM pickup_cancellations WHERE acked_at IS NULL
         ) ORDER BY ord LIMIT ?`
    )
    .all(n);
  // A booking and a withdrawal for one id cannot both be open — storePickup
  // clears the receipt and cancelPickups deletes the pickup — but confirming
  // the same id twice in one request would be a strange thing to send.
  return [...new Set(rows.map((r) => r.id))];
}

/**
 * Mark ids as confirmed to the receiver.
 *
 * Only ever called after a push that succeeded. A confirmation recorded for a
 * request that never arrived makes the receiver's copy and ours disagree with
 * nothing left to reconcile them.
 */
function ackPickups(db, ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const at = new Date().toISOString();
  const open = db.prepare('UPDATE pickups SET acked_at=? WHERE id=? AND acked_at IS NULL');
  const gone = db.prepare('UPDATE pickup_cancellations SET acked_at=? WHERE id=? AND acked_at IS NULL');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const raw of ids) {
      const id = String(raw);
      n += open.run(at, id).changes + gone.run(at, id).changes;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return n;
}

function parseItems(raw) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    // Written by this file, so this should not happen — but a row nobody can
    // read must not take the whole list down with it.
    return [];
  }
}

/**
 * Every stored pickup — the ones still to come first, soonest of those first.
 *
 * Rows without a time sort after the upcoming ones rather than before: a pickup
 * with no window is the odd one out, not the most urgent thing on the screen.
 *
 * ⚠️ **This used to sort purely by time, and that quietly broke the page.**
 * Nothing deletes a pickup once its window has passed — the receiver drops its
 * own copy and never says so, and `cancelPickups` only fires on a customer
 * withdrawal. So the table grows without limit while the list shows the first
 * 200 rows oldest-first. Once the table held more than that, the page ended in
 * the past and next week's pickup **was not on it at all**. A full page of
 * finished collections was standing in front of it, and the result looks
 * exactly like an empty calendar.
 *
 * `past` decides which half is asked for. The default is the half that is still
 * work; the finished ones stay reachable rather than being hidden, because a
 * collection somebody wants to look up afterwards is a real question.
 *
 * "Past" is judged by day and not to the minute — the stored times are local to
 * their own pickup location and carry the zone separately, so a pickup earlier
 * today counts as upcoming. Being a few hours generous keeps work on the
 * working half of the screen, which is the harmless direction.
 */
function listPickups(db, opts) {
  const o = opts || {};
  const limit = Math.max(1, Math.min(500, Number(o.limit) || 200));
  const today = localDay(o.at);
  const wo = o.past
    ? 'WHERE from_time IS NOT NULL AND substr(from_time, 1, 10) < ?'
    : 'WHERE from_time IS NULL OR substr(from_time, 1, 10) >= ?';
  // The finished half reads newest-first: looking one up means looking for the
  // most recent, not for the oldest one on record.
  const sortierung = o.past
    ? 'ORDER BY from_time DESC, received DESC'
    : 'ORDER BY CASE WHEN from_time IS NULL THEN 1 ELSE 0 END, from_time, received';
  return db
    .prepare(`SELECT * FROM pickups ${wo} ${sortierung} LIMIT ?`)
    .all(today, limit)
    .map((r) => ({
      id: r.id,
      order: r.order_ref || null,
      slot: r.slot || null,
      slotText: r.slot_text || null,
      place: r.place || null,
      from: r.from_time || null,
      to: r.to_time || null,
      zone: r.tz || null,
      items: parseItems(r.items),
      overbooked: r.overbooked === 1,
      received: r.received,
      updated: r.updated,
      acked: r.acked_at !== null,
      ackedAt: r.acked_at || null
    }));
}

/**
 * How many grams of each species are already spoken for: `{ '<species>': g }`.
 *
 * ⚠️ **The number the release table was missing.** That table shows how much a
 * shop may sell; this shows how much of it is already promised to somebody. Both
 * were on the Pickups page and neither was subtracted from the other, so the
 * figure people acted on at the stall could be half again too high. Displayed
 * next to the release, never subtracted from it — the release is a decision
 * somebody typed, and it does not move behind their back.
 *
 * Keyed on `species`, which the receiver started sending on 2026-08-15
 * alongside the customer-facing `kind`. Lines without it cannot be attributed
 * and are returned under `unattributed` rather than dropped: silently leaving
 * them out would understate what is promised, and that is the one direction
 * that costs produce.
 *
 * "Still owed" is judged by **day**, not to the minute. A pickup earlier today
 * still counts. The stored times are local to their own pickup location and
 * carry their zone separately, so a minute-exact comparison here would need
 * that zone — and being an hour generous on a total that exists to stop
 * over-promising is the harmless direction.
 */
function pickupGramsBySpecies(db, at) {
  const today = localDay(at);
  const out = new Map();
  let unattributed = 0;
  for (const r of db.prepare('SELECT items, from_time FROM pickups').all()) {
    // No time at all is the odd row out, and it is treated as still owed: it
    // cannot be shown to be over.
    if (r.from_time && r.from_time.slice(0, 10) < today) continue;
    for (const it of parseItems(r.items)) {
      const g = Number(it.grams);
      if (!Number.isFinite(g) || g <= 0) continue;
      if (!it.species) {
        unattributed += g;
        continue;
      }
      out.set(it.species, (out.get(it.species) || 0) + g);
    }
  }
  return { bySpecies: Object.fromEntries(out), unattributed };
}

/**
 * How many bookings each slot is carrying: `{ '<slot>': n }`.
 *
 * The slot is the window id this end published — so this is the join between a
 * calendar entry and the people who have arranged to turn up for it, and the
 * reason the editor can warn before one is moved. Withdrawn pickups are deleted
 * rather than flagged, so they are already gone from the count.
 */
function pickupCountsBySlot(db) {
  const out = {};
  for (const r of db
    .prepare("SELECT slot, COUNT(*) AS n FROM pickups WHERE slot IS NOT NULL AND slot <> '' GROUP BY slot")
    .all())
    out[r.slot] = r.n;
  return out;
}

/**
 * Drop pickups whose window is long past and which the receiver already knows
 * about.
 *
 * ⚠️ **The table had no way to shrink.** A pickup row was only ever removed by
 * an explicit customer withdrawal; an ordinary collection that simply happened
 * stayed for ever. The list sorting above stops that from hiding today's work,
 * but the row count still climbs until `storePickup` refuses at
 * PICKUP_MAX_ROWS — and a receiver whose bookings are being rejected finds out
 * from a log line.
 *
 * Two conditions, and both are needed. Long past, so nothing is thrown away
 * that anyone is still working on or looking up. **Acknowledged**, so a row
 * that has not yet been confirmed to the receiver survives — it is still being
 * repeated in every reply, and deleting it here would make the two sides
 * disagree with nothing left to reconcile them. Same rule as the receiver's own
 * cleanup, from the other side.
 */
function prunePickups(db, { days = 90, at } = {}) {
  const d = new Date((at || new Date()).getTime());
  d.setDate(d.getDate() - Math.max(1, Math.floor(days)));
  const grenze = localDay(d);
  const info = db
    .prepare(
      `DELETE FROM pickups
        WHERE acked_at IS NOT NULL AND from_time IS NOT NULL AND substr(from_time, 1, 10) < ?`
    )
    .run(grenze);
  if (info.changes) incrementDataVersion(db);
  return info.changes;
}

function countPickups(db) {
  const row = db
    .prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN acked_at IS NULL THEN 1 ELSE 0 END) AS open FROM pickups')
    .get();
  const gone = db
    .prepare(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN acked_at IS NULL THEN 1 ELSE 0 END) AS open FROM pickup_cancellations'
    )
    .get();
  return {
    total: row.total || 0,
    // Bookings and withdrawals both wait on the same confirmation, so a caller
    // asking "is anything outstanding?" has to be told about both.
    unconfirmed: (row.open || 0) + (gone.open || 0),
    withdrawn: gone.total || 0
  };
}

// ── CalDAV app-specific passwords (S-25) ────────────────────
// A credential that opens calendars and nothing else. The value is 25 random
// characters from an unambiguous alphabet — no 0/O, no 1/I/l — because somebody
// is going to type it into a phone by hand; that is ~116 bits, so a plain
// SHA-256 is the right thing at rest for the same reason it is for session
// tokens: there is no guessable input for a KDF to slow down. It also has to be
// cheap, because CalDAV re-authenticates on every single request.
const CALDAV_PW_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CALDAV_PW_GROUPS = 5;
const CALDAV_PW_GROUP_LEN = 5;

function hashCaldavAppPassword(value) {
  return crypto.createHash('sha256').update(String(value).replace(/-/g, '').toUpperCase()).digest('hex');
}

function generateCaldavAppPassword() {
  const chars = [];
  for (let i = 0; i < CALDAV_PW_GROUPS * CALDAV_PW_GROUP_LEN; i++) {
    // Rejection-free because the alphabet's length divides evenly into the
    // sampling range used here (31 values drawn from randomInt's uniform range).
    chars.push(CALDAV_PW_ALPHABET[crypto.randomInt(CALDAV_PW_ALPHABET.length)]);
  }
  const groups = [];
  for (let i = 0; i < CALDAV_PW_GROUPS; i++) {
    groups.push(chars.slice(i * CALDAV_PW_GROUP_LEN, (i + 1) * CALDAV_PW_GROUP_LEN).join(''));
  }
  return groups.join('-');
}

/**
 * Mint an app password for a user. The plaintext is returned once and never
 * stored; only its hash goes into the table.
 */
function createCaldavAppPassword(db, userId, label) {
  const clean = String(label || '').trim();
  if (!userId) throw new Error('createCaldavAppPassword: userId required');
  if (!clean) throw new Error('caldav: a name for the device is required');
  if (clean.length > 60) throw new Error('caldav: device name too long (max 60)');
  const count = db.prepare('SELECT COUNT(*) AS c FROM caldav_app_passwords WHERE user_id = ?').get(userId).c;
  if (count >= 20) throw new Error('caldav: too many app passwords (revoke one first)');
  const password = generateCaldavAppPassword();
  const info = db
    .prepare('INSERT INTO caldav_app_passwords(user_id, label, hash, created) VALUES(?, ?, ?, ?)')
    .run(userId, clean, hashCaldavAppPassword(password), new Date().toISOString());
  incrementDataVersion(db);
  return { id: info.lastInsertRowid, label: clean, password };
}

/** What the settings screen shows. Never includes the hash. */
function listCaldavAppPasswords(db, userId) {
  return db
    .prepare(
      `SELECT id, label, created, last_used_at AS lastUsedAt
         FROM caldav_app_passwords WHERE user_id = ? ORDER BY created DESC`
    )
    .all(userId);
}

/**
 * The user this app password belongs to, or null. Does not record the use —
 * see S-17: stamping before the caller has accepted the credential turns the
 * audit column into a record of attempts.
 */
function findCaldavAppPassword(db, candidate) {
  const value = String(candidate || '').replace(/[^A-Za-z0-9]/g, '');
  if (value.length !== CALDAV_PW_GROUPS * CALDAV_PW_GROUP_LEN) return null;
  const row = db
    .prepare('SELECT id, user_id AS userId FROM caldav_app_passwords WHERE hash = ?')
    .get(hashCaldavAppPassword(value));
  return row || null;
}

function touchCaldavAppPassword(db, id) {
  db.prepare('UPDATE caldav_app_passwords SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}

/** Scoped to the owner on purpose: nobody revokes somebody else's device by id. */
function deleteCaldavAppPassword(db, userId, id) {
  const info = db.prepare('DELETE FROM caldav_app_passwords WHERE id = ? AND user_id = ?').run(id, userId);
  if (info.changes) incrementDataVersion(db);
  return info.changes > 0;
}

// -- Print Bridge Config --
function getPrintBridgeCfg(db) {
  const row = db.prepare('SELECT * FROM print_bridge_config WHERE id = 1').get();
  return {
    enabled: row && row.enabled === 1,
    url: (row && row.url) || '',
    token: (row && row.token) || '',
    // S-23: the pinned certificate, and the origin it was pinned for.
    certFp: (row && row.cert_fp) || '',
    certUrl: (row && row.cert_url) || ''
  };
}

function updatePrintBridgeCfg(db, cfg) {
  // Saving the bridge settings always drops the pin. That covers moving the
  // bridge to another address, and it is also the operator's way back in after
  // re-running print-bridge.ps1 -Install, which issues a fresh certificate: the
  // next request pins the new one. Making a deliberate save the only way to
  // re-pin is the point — a mismatch that cleared itself would prove nothing.
  db.prepare(`UPDATE print_bridge_config SET enabled=?, url=?, token=?, cert_fp='', cert_url='' WHERE id=1`).run(
    cfg.enabled ? 1 : 0,
    cfg.url || '',
    cfg.token || ''
  );
  incrementDataVersion(db);
}

/** Remember the certificate seen at `origin` (trust on first use). */
function setPrintBridgeCertPin(db, origin, fingerprint) {
  db.prepare('UPDATE print_bridge_config SET cert_fp=?, cert_url=? WHERE id=1').run(fingerprint || '', origin || '');
}

// -- Shipping (Phase 4 Versand) --
// Provider credentials + defaults. Secrets are returned only to admin-gated
// endpoints (mirrors print_bridge_config / sales_channel_config), never via readAll.
function getShippingConfig(db) {
  const row = db.prepare('SELECT * FROM shipping_config WHERE id = 1').get() || {};
  return {
    provider: row.provider || 'sendcloud',
    enabled: row.enabled === 1,
    publicKey: row.public_key || '',
    secretKey: row.secret_key || '',
    mode: row.mode || 'test',
    senderAddressId: row.sender_address_id || '',
    defaultMethod: row.default_method || '',
    defaultWeightG: row.default_weight_g != null ? row.default_weight_g : 1000
  };
}

function updateShippingConfig(db, cfg) {
  const cur = getShippingConfig(db);
  const pick = (k, d) => (cfg[k] !== undefined ? cfg[k] : d);
  const w = +pick('defaultWeightG', cur.defaultWeightG);
  db.prepare(
    `UPDATE shipping_config SET provider=?, enabled=?, public_key=?, secret_key=?, mode=?,
       sender_address_id=?, default_method=?, default_weight_g=? WHERE id=1`
  ).run(
    pick('provider', cur.provider) || 'sendcloud',
    pick('enabled', cur.enabled) ? 1 : 0,
    pick('publicKey', cur.publicKey) || '',
    pick('secretKey', cur.secretKey) || '',
    pick('mode', cur.mode) || 'test',
    pick('senderAddressId', cur.senderAddressId) || '',
    pick('defaultMethod', cur.defaultMethod) || '',
    Number.isFinite(w) ? w : 1000
  );
  incrementDataVersion(db);
}

// Structured ship-to address on an order (filled by channel sync later; editable
// in the Versand UI now). camelCase keys -> ship_* columns.
function updateOrderShipAddress(db, orderId, a) {
  const map = {
    shipName: 'ship_name',
    shipCompany: 'ship_company',
    shipStreet: 'ship_street',
    shipHouse: 'ship_house',
    shipAddress2: 'ship_address2',
    shipCity: 'ship_city',
    shipPostal: 'ship_postal',
    shipCountry: 'ship_country',
    shipPhone: 'ship_phone',
    shipWeightG: 'ship_weight_g'
  };
  const cols = [];
  const vals = [];
  for (const k in map) {
    if (a[k] === undefined) continue;
    cols.push(map[k] + '=?');
    vals.push(a[k]);
  }
  if (!cols.length) return;
  db.prepare(`UPDATE orders SET ${cols.join(',')}, updated=? WHERE id=?`).run(
    ...vals,
    new Date().toISOString(),
    orderId
  );
  incrementDataVersion(db);
}

function _mapShipment(r) {
  return {
    id: r.id,
    orderId: r.order_id,
    provider: r.provider,
    providerParcelId: r.provider_parcel_id,
    carrier: r.carrier,
    methodId: r.method_id,
    methodName: r.method_name,
    trackingNumber: r.tracking_number,
    trackingUrl: r.tracking_url,
    labelUrl: r.label_url,
    labelFormat: r.label_format,
    cost: r.cost,
    currency: r.currency,
    status: r.status,
    channelPushed: r.channel_pushed === 1,
    error: r.error,
    created: r.created,
    updated: r.updated
  };
}

function insertShipment(db, s) {
  const info = db
    .prepare(
      `INSERT INTO shipments(order_id, provider, provider_parcel_id, carrier, method_id, method_name,
         tracking_number, tracking_url, label_url, label_format, cost, currency, status, channel_pushed, error, created)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      s.orderId != null ? s.orderId : null,
      s.provider || 'sendcloud',
      s.providerParcelId || null,
      s.carrier || null,
      s.methodId != null ? String(s.methodId) : null,
      s.methodName || null,
      s.trackingNumber || null,
      s.trackingUrl || null,
      s.labelUrl || null,
      s.labelFormat || null,
      Number.isFinite(+s.cost) ? +s.cost : null,
      s.currency || null,
      s.status || 'created',
      s.channelPushed ? 1 : 0,
      s.error || null,
      new Date().toISOString()
    );
  incrementDataVersion(db);
  return info.lastInsertRowid;
}

// True iff the order already has a really-bought (billable, non-cancelled) label.
// Lets the buy route block a *sequential* second purchase after the in-memory
// in-flight guard has already cleared (a retry / replay / double-submit). An
// announced test parcel is not billable, so it does not block a later live buy.
function getBilledShipment(db, orderId) {
  const r = db
    .prepare(
      `SELECT * FROM shipments
        WHERE order_id = ?
          AND status NOT IN ('announced', 'cancelled', 'error')
          AND (provider_parcel_id IS NOT NULL OR tracking_number IS NOT NULL)
        ORDER BY id DESC LIMIT 1`
    )
    .get(orderId);
  return r ? _mapShipment(r) : null;
}

function listShipments(db, opts = {}) {
  if (opts.orderId != null) {
    return db
      .prepare('SELECT * FROM shipments WHERE order_id = ? ORDER BY id DESC')
      .all(opts.orderId)
      .map(_mapShipment);
  }
  const lim = Number.isFinite(+opts.limit) ? +opts.limit : 200;
  return db.prepare('SELECT * FROM shipments ORDER BY id DESC LIMIT ?').all(lim).map(_mapShipment);
}

function updateShipmentStatus(db, id, fields) {
  const map = {
    status: 'status',
    trackingNumber: 'tracking_number',
    trackingUrl: 'tracking_url',
    labelUrl: 'label_url',
    channelPushed: 'channel_pushed',
    error: 'error'
  };
  const sets = [];
  const vals = [];
  for (const k in map) {
    if (fields[k] === undefined) continue;
    sets.push(map[k] + '=?');
    vals.push(k === 'channelPushed' ? (fields[k] ? 1 : 0) : fields[k]);
  }
  if (!sets.length) return;
  sets.push('updated=?');
  vals.push(new Date().toISOString());
  db.prepare(`UPDATE shipments SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
  incrementDataVersion(db);
}

function getShipmentById(db, id) {
  const r = db.prepare('SELECT * FROM shipments WHERE id = ?').get(id);
  return r ? _mapShipment(r) : null;
}

// Order fields (camelCase) needed to build a shipping label.
function getOrderForShipping(db, id) {
  const r = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!r) return null;
  return {
    id: r.id,
    channel: r.channel,
    channelOrderId: r.channel_order_id,
    status: r.status,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    shipName: r.ship_name,
    shipCompany: r.ship_company,
    shipStreet: r.ship_street,
    shipHouse: r.ship_house,
    shipAddress2: r.ship_address2,
    shipCity: r.ship_city,
    shipPostal: r.ship_postal,
    shipCountry: r.ship_country,
    shipPhone: r.ship_phone,
    shipWeightG: r.ship_weight_g
  };
}

// -- Inventory Delta --
const VALID_MATS = ['hardwood', 'wheatbran', 'gypsum', 'grain', 'coir', 'corn', 'calcium', 'soyhull'];

// Apply a single inventory delta inside an existing transaction. Caller is
// responsible for BEGIN/COMMIT. Returns the new running total for the material.
// I-22: optional `userId` is recorded so the inventory_log shows who acted.
function applyInventoryDeltaNoTxn(db, mat, deltaKg, type, ref, userId) {
  if (!VALID_MATS.includes(mat)) throw new Error('invalid material: ' + mat);
  const col = 'stock_' + mat;
  // Clamp negative deltas against current stock so the inventory_log "running" total
  // matches the sum of recorded deltas. Without this, requesting -200 against a stock
  // of 100 would record a -200 delta but only mutate stock by -100, breaking ledger
  // reconciliation. The MAX(0, ...) SQL guard is therefore unnecessary.
  const cur = db.prepare(`SELECT ${col} as val FROM inventory WHERE id=1`).get().val;
  const recorded = deltaKg < 0 ? Math.max(deltaKg, -cur) : deltaKg;
  db.prepare(`UPDATE inventory SET ${col} = ${col} + ? WHERE id=1`).run(recorded);
  const row = db.prepare(`SELECT ${col} as val FROM inventory WHERE id=1`).get();
  db.prepare('INSERT INTO inventory_log(time,mat,delta_kg,running,type,ref,user_id) VALUES(?,?,?,?,?,?,?)').run(
    new Date().toISOString(),
    mat,
    recorded,
    row.val,
    type || null,
    ref || null,
    userId || null
  );
  return row.val;
}

function applyInventoryDelta(db, mat, deltaKg, type, ref, userId) {
  db.exec('BEGIN');
  try {
    const newVal = applyInventoryDeltaNoTxn(db, mat, deltaKg, type, ref, userId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return newVal;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function setInventoryAbsolute(db, mat, value, type, ref, userId) {
  if (!VALID_MATS.includes(mat)) throw new Error('invalid material: ' + mat);
  const col = 'stock_' + mat;
  db.exec('BEGIN');
  try {
    const old = db.prepare(`SELECT ${col} as val FROM inventory WHERE id=1`).get().val;
    const delta = value - old;
    db.prepare(`UPDATE inventory SET ${col}=? WHERE id=1`).run(value);
    db.prepare('INSERT INTO inventory_log(time,mat,delta_kg,running,type,ref,user_id) VALUES(?,?,?,?,?,?,?)').run(
      new Date().toISOString(),
      mat,
      delta,
      value,
      type || null,
      ref || null,
      userId || null
    );
    incrementDataVersion(db);
    db.exec('COMMIT');
    return value;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function updateInventoryConfig(db, thresholds, avgComposition) {
  const t = thresholds || {};
  const a = avgComposition || {};
  // Maismehl und Calciumcarbonat stehen in derselben Tabelle zum Eintragen wie
  // die anderen, wurden hier aber nie gespeichert: die Zahl sprang nach dem
  // nächsten Laden zurück auf 0, und die Warnung kam nie. Fehlt eine Angabe
  // (ein älterer Client), bleibt der gespeicherte Wert stehen, statt auf 0 zu
  // fallen.
  const ohneAngabe = (m) => (t[m] && Number.isFinite(+t[m].minKg) ? +t[m].minKg : null);
  db.prepare(
    `UPDATE inventory SET thresh_hardwood=?,thresh_wheatbran=?,thresh_gypsum=?,thresh_grain=?,thresh_coir=?,
       thresh_corn=COALESCE(?, thresh_corn),thresh_calcium=COALESCE(?, thresh_calcium),
       thresh_soyhull=COALESCE(?, thresh_soyhull),
       avg_hw_pct=?,avg_wb_pct=?,avg_rh_pct=?,avg_bag_kg=?,avg_grain_bag_kg=?,avg_grain_rh_pct=? WHERE id=1`
  ).run(
    (t.hardwood && t.hardwood.minKg) ?? 50,
    (t.wheatbran && t.wheatbran.minKg) ?? 20,
    (t.gypsum && t.gypsum.minKg) ?? 5,
    (t.grain && t.grain.minKg) ?? 10,
    (t.coir && t.coir.minKg) ?? 0,
    ohneAngabe('corn'),
    ohneAngabe('calcium'),
    ohneAngabe('soyhull'),
    a.hwPct ?? 75,
    a.wbPct ?? 25,
    a.rhPct ?? 63,
    a.bagKg ?? 3,
    a.grainBagKg ?? 1,
    a.grainRhPct ?? 52
  );
  incrementDataVersion(db);
}

function updateLabThresholds(db, labThresholds) {
  const lt = labThresholds || {};
  db.prepare(
    `UPDATE inventory SET lab_thresh_mc=?, lab_thresh_pd=?, lab_thresh_lc=?, lab_thresh_g2g=?, lab_thresh_gs=?, lab_thresh_sy=? WHERE id=1`
  ).run(lt.MC ?? 0, lt.PD ?? 0, lt.LC ?? 0, lt.G2G ?? 0, lt.GS ?? 0, lt.SY ?? 0);
  incrementDataVersion(db);
}

// Ab wann der Wochenrhythmus mitzählt.
//
// Das Datum wird auf den Montag seiner Woche gelegt: gerechnet wird in ganzen
// Wochen, und ein Mittwoch als Anfang hätte eine erste Woche ergeben, die nur
// aus drei Tagen besteht und ihr Ziel gar nicht erreichen kann.
//
// week_bag_goal aus v80 wird nicht mehr geschrieben. Es war ein zweites
// Wochenziel neben dem, das der Rhythmus je Wochentag schon führt — zwei
// Zahlen für dieselbe Frage, und die Spalte bleibt nur stehen, weil SQLite
// Spalten nicht ohne Tabellenneubau verliert.
function updateRhythmStart(db, from) {
  let tag = null;
  if (from) {
    const d = new Date(from + 'T00:00:00Z');
    if (!isNaN(d)) {
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      tag = d.toISOString().slice(0, 10);
    }
  }
  db.prepare('UPDATE inventory SET bag_count_from=? WHERE id=1').run(tag);
  incrementDataVersion(db);
  return { bagCountFrom: tag };
}

// ── Supplier CRUD ──────────────────────────────────────────
// ── Versuche ────────────────────────────────────────────────
//
// Ein Versuch ist ein Vorhaben mit einem Datum und einem Ausgang: "V1, ab
// 01.01." Darunter haengen seine Ansaetze — ein Kolben, ein
// Glas, eine Platte. Mehr Begriffe braucht es nicht. Ein Ansatz ist genau das,
// was am Ende ein Etikett traegt und in zwei Wochen ein Ergebnis bekommt.
//
// Warum eine eigene Tabelle und nicht die Kulturen: nicht jedes Gefaess ist
// eine Kultur, ein Kolben schon, und der Versuch haelt alle zusammen. Wo es eine
// Kultur oder eine Charge gibt, zeigt der Ansatz darauf (culture_id/batch_id) —
// die Abstammung und die Kontaminationsberichte bleiben, wo sie hingehoeren,
// und der Versuch dupliziert sie nicht.
//
// Archiviert wird, nicht geloescht: ein abgeschlossener Versuch verschwindet aus
// der laufenden Ansicht und bleibt lesbar. Das ist der ganze Unterschied
// zwischen einem Laborbuch und einem Notizzettel.
const VERSUCH_STATUS = ['running', 'done'];
const ANSATZ_AUSGANG = ['open', 'good', 'contam', 'discarded'];

// ── Verlauf ─────────────────────────────────────────────────
//
// Versuch, Gefaess und Foto werden an Ort und Stelle ueberschrieben.
// Ohne Verlauf steht nach einem PATCH nur der neue Stand da, und niemand kann
// sagen, was vorher drinstand, wann es sich geaendert hat und wer es war. Fuer
// ein Laborbuch ist das die halbe Sache.
//
// Geschrieben wird in derselben Funktion, die aendert, und in derselben
// Transaktion (_mitVerlauf): eine Aenderung ohne Eintrag gibt es nicht und einen
// Eintrag ohne Aenderung auch nicht. Nur echte Aenderungen zaehlen. Ein PATCH mit
// dem Wert, der schon dasteht, schreibt nichts, weder in die Zeile noch hierher.
//
// Eine Zeile in lab_history:
//   at, user_id, username  wann und wer; der Name als Abschrift, siehe v89
//   entity, entity_id      'experiment' | 'run' | 'photo' | 'work_package'
//                          | 'sample' | 'handoff' (Forschungsproben, v114)
//                          und seine id. Dazu zwei ohne Datensatz: 'chain',
//                          ein Vermerk der Pruefkette (_ketteNachtragen), und
//                          'database', eine zurueckgespielte Sicherung als
//                          Ganzes, mit ihrem juengsten Eintrag als id
//                          (markBackupRestore)
//   experiment_id          der Versuch, zu dem das gehoert, damit ein Gefaess
//                          auch nach dem Entfernen im Verlauf seines Versuchs
//                          steht; NULL bei einem Arbeitspaket, das zu keinem
//                          Versuch gehoert, sondern Versuche zu ihm, und bei
//                          'chain' und 'database'
//   action                 'baseline' der Stand, als der Verlauf begann (v89)
//                          'create'   angelegt, new_value ist der Datensatz
//                          'update'   ein Feld, old_value -> new_value
//                          'remove'   entfernt, old_value ist der Datensatz;
//                                     die Zeile bleibt, siehe _entfernen()
//                          'restore'  zurueckgeholt, new_value ist der Datensatz
//                          'purge'    ein entferntes Foto endgueltig geloescht,
//                                     old_value ist der Datensatz
//                          'backup'   eine Sicherung wurde zurueckgespielt;
//                                     new_value sagt, wie viele Eintraege
//                                     dieses Versuchs dabei verworfen wurden,
//                                     der Eintrag fuer das Ganze auch, wie
//                                     viele insgesamt und je Versuch und Paket
//                          'adopt'    Eintraege ohne Glied in die Kette
//                                     genommen (bei 'chain')
//   field                  nur bei 'update', mit dem Namen aus der API
//
// Ein Datensatz steht als JSON in der Form, die die API zeigt, ohne id und
// Reihenfolge. Die Reihenfolge der Gefaesse ist Anordnung, kein Befund, und
// kommt deshalb auch als Aenderung nicht in den Verlauf.
function _versuchStand(e) {
  return { ..._versuchStand89(e), workPackageId: e.work_package_id ?? null };
}
// Nur noch fuer Migration 89, so wie sie ausgeliefert wurde (wie _fotoStand):
// ihr Ausgangsstand kennt das Arbeitspaket nicht, das es erst seit v93 gibt,
// und eine Datenbank soll danach gleich aussehen, wann immer v89 lief.
function _versuchStand89(e) {
  return {
    code: e.code,
    title: e.title,
    started: e.started,
    ended: e.ended,
    status: e.status,
    archived: e.archived === 1,
    recipe: e.recipe || '',
    outcome: e.outcome || ''
  };
}
function _ansatzStand(r) {
  return {
    code: r.code,
    what: r.what || '',
    result: r.result || '',
    outcome: r.outcome,
    cultureId: r.culture_id,
    batchId: r.batch_id
  };
}
// Wer ein Foto hochgeladen hat, sagt der Verlauf mit dem Namen am Eintrag
// 'create', nicht die Spalte uploaded_by: die wird leer, wenn das Konto geloescht
// wird, und ein spaeterer Datensatz widerspraeche sonst dem ersten.
function _fotoDaten(f) {
  return {
    uuid: f.uuid,
    runId: f.run_id,
    sha256: f.sha256,
    bytes: f.bytes,
    width: f.width,
    height: f.height,
    uploadedAt: f.uploaded_at,
    original: _fotoOriginal(f)
  };
}
// Das Original in voller Aufloesung, oder null, wenn es keins gibt. Ohne Pfad:
// der ist Sache des Servers, die Pruefsumme ist es, die etwas belegt.
function _fotoOriginal(f) {
  if (!f.original_sha256) return null;
  return {
    sha256: f.original_sha256,
    bytes: f.original_bytes,
    width: f.original_width,
    height: f.original_height
  };
}
// Ein Arbeitspaket, wie es im Verlauf steht. Ausgeblendet ist ein Feld wie
// jedes andere: wer ein Paket ausblendet oder wieder anbietet, steht da.
function _arbeitspaketStand(w) {
  return { code: w.code, title: w.title, archived: w.archived === 1 };
}
// Nur noch fuer Migration 89, und so, wie sie ausgeliefert wurde: eine
// Datenbank soll danach gleich aussehen, ob v89 mit #633 lief oder erst jetzt.
// Fuer ein Foto von vor dem Verlauf gibt es keinen Eintrag 'create'; sein
// Ausgangsstand nennt die Nummer des Kontos, das es hochgeladen hat. Die Felder
// stehen einzeln da, nicht als _fotoDaten: das hat seit v95 das Original, und
// v89 soll schreiben, was es immer geschrieben hat.
function _fotoStand(f) {
  return {
    uuid: f.uuid,
    runId: f.run_id,
    sha256: f.sha256,
    bytes: f.bytes,
    width: f.width,
    height: f.height,
    uploadedAt: f.uploaded_at,
    uploadedBy: f.uploaded_by
  };
}

// Nur noch fuer Migration 89, die einmal ausgelieferte Migrationen nicht
// aendern darf: sie schreibt einen Ausgangsstand fuer Notizen, und v92 nimmt
// ihn wieder heraus. Notizen selbst stehen nicht mehr im Verlauf.
function _notizStand(n) {
  return { tab: n.tab, body: n.body, created: n.created, updated: n.updated || '' };
}

// Wer aendert: die Sitzung aus req.authUser. Ohne Sitzung (Tests, Skripte)
// bleibt der Eintrag ohne Namen, statt jemanden zu erfinden.
function _werId(wer) {
  return wer && wer.user_id != null ? wer.user_id : null;
}
// Der Eintrag und sein Glied gehen zusammen oder gar nicht, auch fuer einen
// Aufrufer ohne eigene Transaktion. Gibt die Kennung des Eintrags zurueck.
function _verlauf(db, wer, e) {
  // Stehen am Ende Eintraege ohne Glied, etwa von einer aelteren Version,
  // kommen sie zuerst in die Kette, mit Vermerk (_ketteNachtragen). Sonst
  // haengte dieser Eintrag sein Glied dahinter, und sie staenden fuer immer
  // mitten im Verlauf. Das geschieht in der Transaktion des Aufrufers: nimmt
  // er seine zurueck, versucht es der naechste Eintrag wieder. Ein Fehler
  // dabei geht an den Aufrufer wie jeder andere: bei voller Platte etwa hat
  // SQLite dessen Transaktion schon zurueckgenommen, und ein Eintrag, der
  // danach allein gespeichert wuerde, stuende fuer eine Aenderung, die es
  // nicht gibt.
  if (_ketteOffen(db)) _ketteNachtragen(db);
  return withSavepoint(db, 'mt_glied', () => {
    const info = db
      .prepare(
        'INSERT INTO lab_history(at,user_id,username,entity,entity_id,experiment_id,action,field,old_value,new_value) ' +
          'VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        new Date().toISOString(),
        _werId(wer),
        (wer && wer.username) || '',
        e.entity,
        e.entityId,
        e.experimentId ?? null,
        e.action,
        e.field ?? null,
        e.old ?? null,
        e.new ?? null
      );
    const id = Number(info.lastInsertRowid);
    _ketteVerknuepfen(db, id);
    return id;
  });
}

// Was ein PATCH wirklich aendert, Feld fuer Feld. null, undefined und '' gelten
// als gleich: ein leeres Fazit, das jemand leer speichert, ist keine Aenderung,
// und ein Enddatum, das von NULL auf '' ginge, auch nicht.
function _aenderungen(vorher, f, felder) {
  const text = (x) => (x == null ? '' : String(x));
  const aus = [];
  for (const feld of felder) {
    if (f[feld] === undefined) continue;
    if (text(vorher[feld]) === text(f[feld])) continue;
    aus.push({ feld, alt: vorher[feld], neu: f[feld] });
  }
  return aus;
}
function _alsText(x) {
  return x == null ? null : String(x);
}

// Aenderung, Eintrag und neue Datenversion gehen zusammen oder gar nicht. Ein
// Savepoint, weil der Foto-Upload seine Zeilen schon in einer eigenen
// Transaktion schreibt.
function _mitVerlauf(db, fn) {
  return withSavepoint(db, 'mt_verlauf', () => {
    const ergebnis = fn();
    incrementDataVersion(db);
    return ergebnis;
  });
}

// Was je Art zum Verlauf gehoert: die Tabelle, der Datensatz, wie ihn die API
// zeigt, und der Versuch, in dessen Verlauf ein Eintrag steht.
const LABOR = {
  experiment: { tabelle: 'experiments', stand: _versuchStand, versuch: (z) => z.id },
  run: { tabelle: 'experiment_runs', stand: _ansatzStand, versuch: (z) => z.experiment_id },
  photo: { tabelle: 'experiment_photos', stand: _fotoDaten, versuch: (z) => z.experiment_id },
  work_package: { tabelle: 'work_packages', stand: _arbeitspaketStand, versuch: () => null },
  // Proben und ihre Weitergaben stehen in keinem Versuchsverlauf, auch wenn
  // eine Probe auf einen Versuch zeigt: der Verlauf einer Probe ist ihr eigener.
  sample: { tabelle: 'research_samples', stand: _probeStand, versuch: () => null },
  handoff: { tabelle: 'research_handoffs', stand: _weitergabeStand, versuch: () => null }
};
// Der Eintrag zu einer frisch angelegten Zeile. Gibt die Zeile zurueck.
function _angelegt(db, wer, art, id) {
  const { tabelle, stand, versuch } = LABOR[art];
  const zeile = db.prepare('SELECT * FROM ' + tabelle + ' WHERE id=?').get(id);
  _verlauf(db, wer, {
    entity: art,
    entityId: zeile.id,
    experimentId: versuch(zeile),
    action: 'create',
    new: JSON.stringify(stand(zeile))
  });
  return zeile;
}
// Ein Eintrag steht nur fuer eine Aenderung, die eine Zeile getroffen hat.
// Bindet SQLite einen Wert anders als gedacht (ein Objekt vorne wird zu
// benannten Parametern, und WHERE id=? bleibt leer), aendert das UPDATE nichts;
// dann wirft es hier, und der Savepoint nimmt den Eintrag mit zurueck.
function _nurMitZeile(info, art) {
  if (info.changes !== 1) throw new Error(art + ' update matched ' + info.changes + ' rows');
}
// Ein Eintrag je geaendertem Feld, mit dem Namen aus der API.
function _geaendert(db, wer, art, zeile, aenderungen) {
  const { versuch } = LABOR[art];
  for (const a of aenderungen) {
    _verlauf(db, wer, {
      entity: art,
      entityId: zeile.id,
      experimentId: versuch(zeile),
      action: 'update',
      field: a.feld,
      old: _alsText(a.alt),
      new: _alsText(a.neu)
    });
  }
}

// Kulturen und Chargen haengen an Gefaessen per Fremdschluessel mit ON DELETE
// SET NULL: wer eine Kultur loescht, leert damit culture_id jedes Gefaesses, das
// mit ihr beimpft wurde, und SQLite tut das still, am Verlauf vorbei. Jede
// Stelle, die Kulturen oder Chargen loescht, schreibt deshalb vorher hier einen
// Eintrag je betroffenem Gefaess, in derselben Transaktion. ids null heisst: alle
// Gefaesse mit einer solchen Verknuepfung (der Reset nimmt alle Kulturen).
function _verknuepfungGeht(db, feld, ids, wer) {
  const spalte = feld === 'cultureId' ? 'culture_id' : 'batch_id';
  let zeilen;
  if (ids === null) {
    zeilen = db.prepare('SELECT * FROM experiment_runs WHERE ' + spalte + ' IS NOT NULL ORDER BY id').all();
  } else {
    const liste = [...new Set(ids)].filter((x) => x != null && x !== '');
    if (!liste.length) return 0;
    zeilen = db
      .prepare(
        'SELECT * FROM experiment_runs WHERE ' + spalte + ' IN (' + liste.map(() => '?').join(',') + ') ORDER BY id'
      )
      .all(...liste);
  }
  for (const zeile of zeilen) _geaendert(db, wer, 'run', zeile, [{ feld, alt: zeile[spalte], neu: null }]);
  return zeilen.length;
}
// Eine Kultur oder Charge wird umbenannt: ihre Gefaesse tragen den neuen Namen
// mit, mit einem Eintrag je Gefaess. Ohne das scheiterte die Umbenennung am
// Fremdschluessel, sobald ein Gefaess auf sie zeigte, auch ein entferntes.
function _verknuepfungUmbenannt(db, feld, alt, neu, wer) {
  const spalte = feld === 'cultureId' ? 'culture_id' : 'batch_id';
  const zeilen = db.prepare('SELECT * FROM experiment_runs WHERE ' + spalte + '=? ORDER BY id').all(alt);
  if (!zeilen.length) return 0;
  db.prepare('UPDATE experiment_runs SET ' + spalte + '=? WHERE ' + spalte + '=?').run(neu, alt);
  for (const zeile of zeilen) _geaendert(db, wer, 'run', zeile, [{ feld, alt, neu }]);
  return zeilen.length;
}
// Die Sitzung zu einer Benutzer-Id, fuer Stellen, die nur die Id kennen.
function _werZuId(db, userId) {
  if (userId == null) return null;
  return db.prepare('SELECT id AS user_id, username FROM users WHERE id=?').get(userId) || null;
}

// Ein Eintrag, wie die Oberflaeche ihn liest. Ein Datensatz kommt als Objekt
// zurueck, nicht als JSON-Text, damit sie nichts parsen muss.
function _verlaufEintrag(z) {
  const e = {
    id: z.id,
    at: z.at,
    userId: z.user_id,
    user: z.username,
    entity: z.entity,
    entityId: z.entity_id,
    action: z.action
  };
  // Den Namen gibt es als Abschrift. Ist das Konto dahinter weg (oder traegt
  // heute einen anderen Namen), sagt userGone das: ein neues Konto mit demselben
  // Namen ist ein anderer Mensch.
  if (z.user_id != null && 'konto' in z && z.konto !== z.username) e.userGone = true;
  if (z.action === 'update') {
    e.field = z.field;
    e.from = z.old_value;
    e.to = z.new_value;
    return e;
  }
  const roh = z.action === 'remove' || z.action === 'purge' ? z.old_value : z.new_value;
  try {
    e.record = roh ? JSON.parse(roh) : null;
  } catch {
    e.record = null;
  }
  return e;
}

// Der Verlauf eines Versuchs: er selbst, seine Gefaesse und seine Fotos, in der
// Reihenfolge, in der es passiert ist. Ganz, fuer Tests und Auswertungen; die
// Oberflaeche liest ihn seitenweise (experimentHistoryPage).
function listExperimentHistory(db, experimentId) {
  return db
    .prepare(
      'SELECT h.*, u.username AS konto FROM lab_history h LEFT JOIN users u ON u.id = h.user_id WHERE h.experiment_id=? ORDER BY h.id'
    )
    .all(experimentId)
    .map(_verlaufEintrag);
}

// Eine Seite des Verlaufs, in der Reihenfolge des Geschehens. Er waechst mit
// jeder Aenderung und laesst sich nicht kuerzen; ganz ausgeliefert wurde er mit
// jedem Speichern groesser, bis er irgendwann gar nicht mehr lud.
//   ohne after/before  die juengsten `limit` Eintraege
//   before=id          die `limit` Eintraege vor diesem
//   after=id           was nach diesem dazukam, hoechstens `limit`
// `more` sagt, ob es vor der Seite noch aeltere gibt (bei after immer false).
// `newest` ist die juengste Kennung des Versuchs: nach dem Zurueckspielen einer
// Sicherung ist sie kleiner als die, die ein offener Verlauf zuletzt kannte,
// und der muss dann von vorn laden, weil after=<alte Kennung> nichts mehr traefe.
const VERLAUF_SEITE = 200;
const VERLAUF_SEITE_MAX = 500;
function experimentHistoryPage(db, experimentId, opts = {}) {
  const limit = Math.min(Math.max(1, opts.limit || VERLAUF_SEITE), VERLAUF_SEITE_MAX);
  const newest = db.prepare('SELECT MAX(id) AS m FROM lab_history WHERE experiment_id=?').get(experimentId).m || 0;
  if (opts.after != null) {
    const neu = db
      .prepare(
        'SELECT h.*, u.username AS konto FROM lab_history h LEFT JOIN users u ON u.id = h.user_id ' +
          'WHERE h.experiment_id=? AND h.id>? ORDER BY h.id LIMIT ?'
      )
      .all(experimentId, opts.after, limit);
    return { entries: neu.map(_verlaufEintrag), more: false, newest };
  }
  const bis = opts.before != null ? opts.before : Number.MAX_SAFE_INTEGER;
  const zeilen = db
    .prepare(
      'SELECT h.*, u.username AS konto FROM lab_history h LEFT JOIN users u ON u.id = h.user_id ' +
        'WHERE h.experiment_id=? AND h.id<? ORDER BY h.id DESC LIMIT ?'
    )
    .all(experimentId, bis, limit)
    .reverse();
  const aeltester = zeilen.length ? zeilen[0].id : bis;
  const mehr = !!db
    .prepare('SELECT 1 FROM lab_history WHERE experiment_id=? AND id<? LIMIT 1')
    .get(experimentId, aeltester);
  return { entries: zeilen.map(_verlaufEintrag), more: mehr, newest };
}

// Eine Sicherung wurde zurueckgespielt. Mit ihr kommt ihr Verlauf zurueck, und
// was die Datei davor darueber hinaus hatte, ist weg, ohne dass der Verlauf
// davon wuesste. Deshalb steht danach ein Eintrag fuer das Ganze im Verlauf
// (entity 'database', ohne Versuch): wann, wer, bis zu welchem Eintrag der
// Verlauf der Sicherung reicht, wie viele Eintraege verworfen wurden, je
// Versuch und je Arbeitspaket, und die Kopie von vorher. Er steht auch da, wenn
// die Sicherung keinen Versuch und kein Paket hat, und er nennt auch Versuche,
// die nach der Sicherung angelegt wurden und die es jetzt nicht mehr gibt.
// Dazu bekommt jeder Versuch und jedes Arbeitspaket einen Eintrag 'backup' mit
// seiner eigenen Zahl, den sein Verlauf zeigt.
//
// verworfen: was historyDiscarded vor dem Tausch gezaehlt hat. kept: der Name
// der Kopie von vorher, die der Server bei den Sicherungen aufhebt; in ihr
// stehen die verworfenen Eintraege. Gibt die Kennung des Eintrags fuer das
// Ganze zurueck.
function markBackupRestore(db, verworfen, wer, kept) {
  const v = { counted: null, last: 0, total: 0, experiments: [], workPackages: [], ...verworfen };
  const jetzt = new Date().toISOString();
  const was = (w) => JSON.stringify(kept ? { ...w, kept } : w);
  // Die Zahl eines Versuchs oder Pakets, das mit der Sicherung zurueckkam.
  // Fuehrte die Datei davor unter derselben Kennung einen anderen, einen, den
  // es erst nach der Sicherung gab, gehoeren dessen Eintraege nicht hierher.
  const eigene = (liste, id) => {
    const x = liste.find((e) => e.id === id);
    return x && x.inBackup ? x.discarded : 0;
  };
  return withSavepoint(db, 'mt_rueckspielen', () => {
    const id = _verlauf(db, wer, {
      entity: 'database',
      entityId: v.last,
      action: 'backup',
      new: was({
        restoredAt: jetzt,
        upTo: v.last,
        discarded: v.total,
        counted: v.counted,
        experiments: v.experiments,
        workPackages: v.workPackages
      })
    });
    for (const e of db.prepare('SELECT id FROM experiments ORDER BY id').all()) {
      _verlauf(db, wer, {
        entity: 'experiment',
        entityId: e.id,
        experimentId: e.id,
        action: 'backup',
        new: was({ restoredAt: jetzt, discarded: eigene(v.experiments, e.id) })
      });
    }
    for (const w of db.prepare('SELECT id FROM work_packages ORDER BY id').all()) {
      _verlauf(db, wer, {
        entity: 'work_package',
        entityId: w.id,
        action: 'backup',
        new: was({ restoredAt: jetzt, discarded: eigene(v.workPackages, w.id) })
      });
    }
    return id;
  });
}
// Was das Zurueckspielen einer Sicherung aus dem Verlauf verwirft: jeder
// Eintrag der laufenden Datei, den die Sicherung nicht hat. Gezaehlt wird vor
// dem Tausch und gegen die Datei der Sicherung, so wie sie ist. openDb liefe
// ueber ihre Migrationen (v96 schreibt einen Ausgangsstand je Paket dazu) und
// naehme Eintraege ohne Glied an ihrem Ende in die Kette, mit einem Vermerk;
// danach hielte sie Kennungen und Glieder, die nicht ihre sind. Nur lesen.
//
// Hat die Sicherung eine Pruefkette (seit v97), zaehlt die: behalten ist ein
// Eintrag, wenn die Sicherung unter seiner Kennung dasselbe Glied hat. Ein
// Glied steht fuer den Eintrag und alles davor, gleich ist es also nur, wenn
// sie ihn an derselben Stelle hat, mit derselben Geschichte davor. Die
// Kennung allein reicht nicht: nach einem frueheren Zurueckspielen vergibt die
// Datei Kennungen ein zweites Mal, und wer erst die Sicherung vom Morgen und
// dann die vom Mittag zurueckspielte, verlor Eintraege, die als 0 gezaehlt
// wurden. Hat eine Seite unter der Kennung kein Glied (was eine aeltere
// Version ans Ende schrieb und der naechste Start aufnimmt, oder ein Bruch),
// zaehlt der Eintrag selbst, Spalte fuer Spalte.
//
// Eine Sicherung von vor der Kette hat nur Kennungen: dort ist verworfen, was
// juenger ist als ihr juengster Eintrag. Nach einem frueheren Zurueckspielen
// kann das zu wenig sein.
//
//   counted       'chain' oder 'id': wie gezaehlt wurde; 'migrated' nach
//                 Kennung gegen die schon geoeffnete (historyDiscardedById)
//   last          der juengste Eintrag der Sicherung, 0 ohne Verlauf
//   total         alle verworfenen Eintraege, auch die keines Versuchs und
//                 keines Pakets (Vermerke der Kette, der Eintrag fuer das
//                 Ganze eines frueheren Zurueckspielens)
//   experiments   je Versuch mit verworfenen Eintraegen { id, code, discarded,
//                 inBackup }, nach Kennung. inBackup false: die Sicherung hat
//                 ihn nicht, nach dem Zurueckspielen fehlt er, und seine
//                 Kennung traegt dort keiner oder ein anderer (_verworfen).
//   workPackages  dasselbe je Arbeitspaket
function historyDiscarded(db, datei) {
  const roh = new Database(datei, { readOnly: true });
  try {
    const mitVerlauf = _gibtTabelle(roh, 'lab_history');
    const last = mitVerlauf ? lastHistoryId(roh) : 0;
    if (!mitVerlauf || !_gibtTabelle(roh, 'lab_history_chain')) return _verworfenNachKennung(db, roh, last, 'id');
    const glieder = new Map(
      roh
        .prepare('SELECT history_id, hash FROM lab_history_chain')
        .all()
        .map((g) => [g.history_id, g.hash])
    );
    const dort = roh.prepare('SELECT * FROM lab_history WHERE id=?');
    const hier = db.prepare('SELECT * FROM lab_history WHERE id=?');
    const behalten = (z) => {
      const glied = glieder.get(z.id);
      if (z.glied != null && glied != null) return z.glied === glied;
      const zeile = dort.get(z.id);
      return !!zeile && _gleicherEintrag(hier.get(z.id), zeile);
    };
    return { counted: 'chain', last, ..._verworfen(db, { behalten, merkmale: _merkmale(roh) }) };
  } finally {
    roh.close();
  }
}
// Dasselbe, wenn sich die Sicherung vor ihren Migrationen nicht lesen liess:
// nach Kennung, gegen die schon geoeffnete. Ihr juengster Eintrag kann dann
// einer sein, den eine Migration oder das Nachtragen geschrieben hat, und um
// so viele zaehlt es zu wenig. Das Ergebnis sagt es (counted 'migrated'),
// damit es nicht fuer eine Sicherung von vor der Kette gehalten wird.
function historyDiscardedById(db, sicherung) {
  return _verworfenNachKennung(db, sicherung, lastHistoryId(sicherung), 'migrated');
}
// Ohne Kette: verworfen ist, was juenger ist als der juengste Eintrag der
// Sicherung. Ob ein Versuch oder Paket derselbe ist, belegt hier ein Eintrag,
// den die Sicherung Spalte fuer Spalte genauso hat.
function _verworfenNachKennung(db, sicherung, last, counted) {
  const dort = _gibtTabelle(sicherung, 'lab_history')
    ? sicherung.prepare('SELECT * FROM lab_history WHERE id=?')
    : null;
  const hier = db.prepare('SELECT * FROM lab_history WHERE id=?');
  const gemeinsam = (z) => {
    if (!dort || z.id > last) return false;
    const zeile = dort.get(z.id);
    return !!zeile && _gleicherEintrag(hier.get(z.id), zeile);
  };
  return {
    counted,
    last,
    ..._verworfen(db, { behalten: (z) => z.id <= last, gemeinsam, merkmale: _merkmale(sicherung) })
  };
}
// Woran sich ein Versuch oder Paket unter seiner Kennung wiedererkennen laesst,
// Kennung -> Merkmal, in der laufenden Datei wie in einer Sicherung: beim
// Versuch der Code, den nichts mehr aendert; beim Paket, dessen Code sich
// aendern laesst, wann es angelegt wurde (created, seit v93 in jeder Zeile).
// Leer, wo es die Tabelle noch nicht gab.
function _merkmale(datei) {
  const lesen = (tabelle, spalte) =>
    new Map(
      _gibtTabelle(datei, tabelle)
        ? datei
            .prepare('SELECT id, ' + spalte + ' AS m FROM ' + tabelle)
            .all()
            .map((z) => [z.id, z.m])
        : []
    );
  return { experiment: lesen('experiments', 'code'), work_package: lesen('work_packages', 'created') };
}
// Geht den Verlauf der laufenden Datei einmal durch und zaehlt, was die
// Sicherung nicht hat, je Versuch und je Paket. s beschreibt die Sicherung:
//   behalten(z)   ob sie den Eintrag z hat, so wie gezaehlt wird
//   gemeinsam(z)  ob sie genau diesen Eintrag hat; ohne Angabe gilt behalten
//   merkmale      { experiment, work_package }: Kennung -> Merkmal bei ihr
//                 (_merkmale)
//
// Ob sie einen Versuch oder ein Paket hat (inBackup), belegt ein Eintrag, den
// beide haben, oder dieselbe Kennung mit demselben Merkmal: beim Versuch der
// Code, beim Paket, wann es angelegt wurde. Die Kennung allein reicht nicht:
// nach einem frueheren Zurueckspielen traegt sie vielleicht ein anderer. Ein
// gemeinsamer Eintrag allein auch nicht: wurde dazwischen eine Sicherung von
// vor v89 oder v96 zurueckgespielt, hat jede Seite ihren Ausgangsstand selbst
// geschrieben, zu verschiedenen Zeiten, und eine Sicherung von vor v96 hat
// von einem Paket gar keinen Eintrag. Der Code auch nicht: den eines Pakets
// kann man aendern. Und fehlt der Sicherung der Eintrag, mit dem einer
// angelegt wurde, kam er erst nach ihr; dann ist er nicht ihrer, auch wenn er
// nach einem frueheren Zurueckspielen dieselbe Kennung und denselben Code
// bekam wie der, der dort steht.
function _verworfen(db, s) {
  const je = { experiment: new Map(), work_package: new Map() };
  const merken = (art, id, z, weg) => {
    const x = je[art].get(id) || { discarded: 0, kept: 0, eintraege: [], danach: false };
    x[weg ? 'discarded' : 'kept']++;
    x.eintraege.push(z);
    if (weg && z.action === 'create' && z.entity === art && z.entity_id === id) x.danach = true;
    je[art].set(id, x);
  };
  let total = 0;
  for (const z of db
    .prepare(
      'SELECT h.id, h.entity, h.entity_id, h.experiment_id, h.action, c.hash AS glied FROM lab_history h ' +
        'LEFT JOIN lab_history_chain c ON c.history_id = h.id ORDER BY h.id'
    )
    .all()) {
    const weg = !s.behalten(z);
    if (weg) total++;
    if (z.experiment_id != null) merken('experiment', z.experiment_id, z, weg);
    if (z.entity === 'work_package') merken('work_package', z.entity_id, z, weg);
  }
  const gleich = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
  const hier = _merkmale(db);
  const liste = (art, tabelle) => {
    const codes = new Map(
      db
        .prepare('SELECT id, code FROM ' + tabelle)
        .all()
        .map((z) => [z.id, z.code])
    );
    return [...je[art]]
      .filter(([, x]) => x.discarded)
      .sort((a, b) => a[0] - b[0])
      .map(([id, x]) => {
        const code = codes.get(id) ?? null;
        const geteilt = s.gemeinsam ? x.eintraege.some(s.gemeinsam) : x.kept > 0;
        const derselbe = !x.danach && gleich(s.merkmale[art].get(id), hier[art].get(id));
        return { id, code, discarded: x.discarded, inBackup: geteilt || derselbe };
      });
  };
  return {
    total,
    experiments: liste('experiment', 'experiments'),
    workPackages: liste('work_package', 'work_packages')
  };
}
function _gibtTabelle(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
// Zwei Eintraege sind derselbe, wenn jede Spalte gleich ist.
function _gleicherEintrag(a, b) {
  return Object.keys(a).every((k) => a[k] === b[k]);
}
function lastHistoryId(db) {
  const z = db.prepare('SELECT MAX(id) AS m FROM lab_history').get();
  return (z && z.m) || 0;
}

// ── Pruefkette ──────────────────────────────────────────────
//
// Die Trigger halten jeden auf, der ueber die Anwendung oder SQLite einen
// Eintrag aendern will. Wer die Datei selbst in der Hand hat, kann sie aber
// abheben, und dann saehe man nichts. Die Kette macht das sichtbar: jeder
// Eintrag hat ein Glied in lab_history_chain, den SHA-256 ueber das Glied davor
// und den Eintrag selbst. Aendert jemand einen Eintrag, passt sein Glied nicht
// mehr; loescht er einen, fehlt das Glied seines Nachfolgers zu dem, was davor
// steht; rechnet er alle Glieder danach neu, passen sie nicht mehr zu den
// Zeitstempeln, die eine Stelle draussen auf fruehere Glieder gegeben hat
// (lab_timestamps, scripts/lab-timestamps.js). Dorthin geht nur der Hash.
//
// Wie ein Glied gerechnet wird, darf sich nie aendern: jedes gespeicherte Glied
// und jeder Zeitstempel haengt daran. Das erste Glied rechnet ueber
// KETTE_ANFANG.
const KETTE_ANFANG = '0'.repeat(64);
function _ketteGlied(vorher, z) {
  const eintrag = JSON.stringify([
    z.id,
    z.at,
    z.user_id,
    z.username,
    z.entity,
    z.entity_id,
    z.experiment_id,
    z.action,
    z.field,
    z.old_value,
    z.new_value
  ]);
  return crypto
    .createHash('sha256')
    .update(vorher + '\n' + eintrag, 'utf8')
    .digest('hex');
}
// Das Glied eines Eintrags, den _verlauf eben geschrieben hat: ueber das
// juengste Glied vor ihm. Nur sein eigenes. Steht dazwischen ein Eintrag ohne
// Glied, bekommt der hier keins, und die Pruefung nennt ihn (labChainStatus,
// 'unlinked'). Eintraege ohne Glied am Ende nimmt _verlauf vorher auf, aber
// nie stillschweigend: mit einem Vermerk, den die Pruefung immer nennt
// (_ketteNachtragen).
//
// Steht unter der neuen Kennung schon ein Glied, hat es jemand in die Datei
// geschrieben, bevor es den Eintrag gab. Der Eintrag behaelt dann das fremde
// Glied, und die Pruefung meldet ihn als geaendert. Ein Fehler hier liesse
// dagegen jedes Speichern im Labor scheitern.
function _ketteVerknuepfen(db, id) {
  const vor = db
    .prepare('SELECT hash FROM lab_history_chain WHERE history_id < ? ORDER BY history_id DESC LIMIT 1')
    .get(id);
  const z = db.prepare('SELECT * FROM lab_history WHERE id=?').get(id);
  db.prepare('INSERT OR IGNORE INTO lab_history_chain(history_id, hash) VALUES(?,?)').run(
    id,
    _ketteGlied(vor ? vor.hash : KETTE_ANFANG, z)
  );
}
// Nur fuer Migration 97: jeder Eintrag, den es beim Einfuehren der Kette schon
// gibt, bekommt sein Glied, in der Reihenfolge der Kennung. Dasselbe, wenn eine
// Sicherung von vor der Kette zurueckgespielt wird; auch fuer sie beginnt die
// Kette mit ihrer Migration.
function _ketteUebernehmen(db) {
  const eintragen = db.prepare('INSERT INTO lab_history_chain(history_id, hash) VALUES(?,?)');
  let vorher = KETTE_ANFANG;
  let n = 0;
  for (const z of db.prepare('SELECT * FROM lab_history ORDER BY id').all()) {
    vorher = _ketteGlied(vorher, z);
    eintragen.run(z.id, vorher);
    n++;
  }
  return n;
}
// Eintraege ohne Glied am Ende des Verlaufs, hinter dem juengsten Glied. So
// etwas hinterlaesst eine aeltere Version, die die Kette nicht kennt: nach
// einem Ruecksprung auf einen Stand vor Migration 97 schreibt sie weiter in
// den Verlauf, nur ohne Glieder. Ohne dieses Nachtragen bliebe die Kette ab da
// fuer immer unterbrochen, obwohl nichts gefaelscht wurde.
//
// openDb ruft es beim Start, und _verlauf vor jedem Eintrag, wenn am Ende
// welche ohne Glied stehen (_ketteOffen). Sie bekommen ihre Glieder in der
// Reihenfolge der Kennung, und ein eigener Eintrag im Verlauf (entity
// 'chain', action 'adopt') haelt fest, welche es waren. Den nennt die
// Pruefung danach immer (labChainStatus, adopted), auf dem Blatt und unter
// Einstellungen: sichtbar bleibt es also, nur nicht als Bruch. Ein Eintrag ohne Glied mitten
// im Verlauf bleibt ein Bruch; dorthin kommt keine Version, die nur anhaengt.
// Wer dagegen etwas ans Ende schiebt, bekommt es zwar verkettet, aber mit
// diesem Vermerk, und ein Zeitstempel auf einem frueheren Glied bleibt, wie
// er ist.
//
// Gelesen wird in derselben Savepoint, in der geschrieben wird: schreibt ein
// anderer Prozess dazwischen, scheitert das Nachtragen, statt einen Eintrag zu
// uebergehen. Nachgetragen wird die Folge ohne Glied direkt hinter dem
// juengsten Glied mit Eintrag, bis zum ersten Eintrag, der eines hat.
function _ketteNachtragen(db) {
  return withSavepoint(db, 'mt_nachtrag', () => {
    const kopf = _ketteKopf(db);
    const offen = [];
    for (const z of db
      .prepare(
        'SELECT h.*, c.hash AS glied FROM lab_history h LEFT JOIN lab_history_chain c ON c.history_id = h.id ' +
          'WHERE h.id > ? ORDER BY h.id'
      )
      .all(kopf ? kopf.history_id : 0)) {
      if (z.glied != null) break;
      offen.push(z);
    }
    if (!offen.length) return 0;
    const von = offen[0].id;
    const bis = offen[offen.length - 1].id;
    const eintragen = db.prepare('INSERT INTO lab_history_chain(history_id, hash) VALUES(?,?)');
    let vorher = kopf ? kopf.hash : KETTE_ANFANG;
    for (const z of offen) {
      vorher = _ketteGlied(vorher, z);
      eintragen.run(z.id, vorher);
    }
    _verlauf(db, null, {
      entity: 'chain',
      entityId: von,
      action: 'adopt',
      new: JSON.stringify({ from: von, to: bis, count: offen.length })
    });
    return offen.length;
  });
}
// Ob am Ende des Verlaufs Eintraege ohne Glied stehen: der juengste Eintrag
// ist neuer als das juengste Glied mit Eintrag. Zwei Abfragen ueber den
// Primaerschluessel, guenstig genug fuer jedes Speichern.
function _ketteOffen(db) {
  const m = db.prepare('SELECT MAX(id) AS m FROM lab_history').get().m;
  if (m == null) return false;
  const kopf = _ketteKopf(db);
  return !kopf || m > kopf.history_id;
}
// Was _ketteNachtragen festgehalten hat, aeltestes zuerst.
function _ketteNachgetragen(db) {
  return db
    .prepare("SELECT id, at, new_value FROM lab_history WHERE entity='chain' AND action='adopt' ORDER BY id")
    .all()
    .map((z) => {
      let v = {};
      try {
        v = JSON.parse(z.new_value) || {};
      } catch {
        /* unlesbar: dann nur Kennung und Zeit */
      }
      return { id: z.id, at: z.at, from: v.from ?? null, to: v.to ?? null, count: v.count ?? null };
    });
}
// Die zurueckgespielten Sicherungen, aelteste zuerst: der Eintrag fuer das
// Ganze, den markBackupRestore schreibt. Danach ist die Kette die der
// Sicherung und geht von deren juengstem Glied weiter. Ein Blatt von vorher,
// das ein spaeteres Glied nennt, passt dann nicht mehr zur Datei, und dieser
// Eintrag sagt, warum.
function _zurueckgespielt(db) {
  return db
    .prepare(
      "SELECT id, at, username, entity_id, new_value FROM lab_history WHERE entity='database' AND action='backup' ORDER BY id"
    )
    .all()
    .map((z) => {
      let v = {};
      try {
        v = JSON.parse(z.new_value) || {};
      } catch {
        /* unlesbar: dann nur Kennung und Zeit */
      }
      return {
        id: z.id,
        at: z.at,
        user: z.username || null,
        upTo: v.upTo ?? z.entity_id,
        discarded: v.discarded ?? null,
        counted: v.counted ?? null,
        experiments: Array.isArray(v.experiments) ? v.experiments : [],
        workPackages: Array.isArray(v.workPackages) ? v.workPackages : [],
        kept: v.kept ?? null
      };
    });
}
// Das juengste Glied, zu dem es den Eintrag gibt. Ein Glied ohne Eintrag (der
// Eintrag geloescht, oder ein Glied, das jemand vorab unter eine kuenftige
// Kennung geschrieben hat) zeigt die Pruefung als 'missing'. Kopf ist es
// nicht: sonst gaelte jeder neue Zeitstempel nur noch ihm, und was danach
// kommt, bliebe ungestempelt.
function _ketteKopf(db) {
  return db
    .prepare(
      'SELECT c.history_id, c.hash FROM lab_history_chain c JOIN lab_history h ON h.id = c.history_id ' +
        'ORDER BY c.history_id DESC LIMIT 1'
    )
    .get();
}
// Das juengste Glied: worauf ein neuer Zeitstempel gegeben wird.
function labChainHead(db) {
  const z = _ketteKopf(db);
  return z ? { historyId: z.history_id, hash: z.hash } : null;
}
function _stempel(z) {
  return {
    id: z.id,
    historyId: z.history_id,
    hash: z.hash,
    tsa: z.tsa,
    requested: z.requested,
    genTime: z.gen_time,
    serial: z.serial
  };
}
function lastLabTimestamp(db) {
  const z = db
    .prepare(
      'SELECT id, history_id, hash, tsa, requested, gen_time, serial FROM lab_timestamps ORDER BY id DESC LIMIT 1'
    )
    .get();
  return z ? _stempel(z) : null;
}
// Alle Zeitstempel, mit dem Token, wie es von der Stelle kam (fuers Archiv).
function listLabTimestamps(db) {
  return db
    .prepare('SELECT * FROM lab_timestamps ORDER BY id')
    .all()
    .map((z) => ({ ..._stempel(z), token: z.token }));
}
// Ein Zeitstempel gehoert zu einem Glied, das es so gibt. Kam die Antwort erst,
// nachdem eine Sicherung zurueckgespielt wurde, gibt es das Glied vielleicht
// nicht mehr, oder mit anderem Inhalt; dann wird nichts gespeichert (null).
// Zeit und Seriennummer kommen aus dem Token, nicht vom Aufrufer: gezeigt und
// gedruckt wird, was die Stelle unterschrieben hat.
function insertLabTimestamp(db, s) {
  const glied = db.prepare('SELECT hash FROM lab_history_chain WHERE history_id=?').get(s.historyId);
  if (!glied || glied.hash !== s.hash) return null;
  const info = _stempelInfo(s.token);
  if (!info || info.hash !== s.hash) return null;
  return db
    .prepare('INSERT INTO lab_timestamps(history_id,hash,tsa,requested,gen_time,serial,token) VALUES(?,?,?,?,?,?,?)')
    .run(s.historyId, s.hash, s.tsa, s.requested, info.genTime, info.serial, s.token).lastInsertRowid;
}
// Worueber ein gespeichertes Token ist, wann und mit welcher Seriennummer,
// laut dem Token selbst, nicht laut den Spalten daneben; null, wenn es sich
// nicht lesen laesst.
function _stempelInfo(token) {
  try {
    return tokenInfo(token);
  } catch {
    return null;
  }
}
// Was die Unterschrift der Stelle unter einem gespeicherten Token taugt: 'ok',
// 'bad' oder 'unchecked', mit Grund, und bei ok, wer unterschrieb
// (scripts/rfc3161-verify.js). Einmal je Token gerechnet, danach gemerkt.
function _stempelSignatur(token) {
  try {
    return tokenSignature(token);
  } catch {
    return { signature: 'bad', reason: 'format', signer: null, root: null };
  }
}
// Prueft die ganze Kette, Glied fuer Glied, gegen das gespeicherte Glied davor.
// So bricht sie genau dort, wo etwas nicht mehr passt: bei dem Eintrag, der
// geaendert wurde, oder bei seinem Nachfolger, wenn auch das Glied des
// geaenderten neu gerechnet wurde. Was sie nicht zeigen kann, wenn jemand ab
// einer Stelle alle Glieder neu rechnet, zeigen die Zeitstempel: das Token
// nennt den Hash, den das Glied damals hatte.
//
//   ok          alles passt
//   entries     Eintraege im Verlauf; chained: davon mit Glied
//   broken      die ersten zehn Stellen, die nicht passen, nach Kennung:
//               { id, reason }, brokenTotal: wie viele es insgesamt sind
//               'changed'   Eintrag oder Glied geaendert
//               'missing'   ein Glied ohne Eintrag: der Eintrag ist geloescht
//               'unlinked'  ein Eintrag ohne Glied (je Folge einmal): an der
//                           Anwendung vorbei geschrieben, oder von einer
//                           aelteren Version; am Ende des Verlaufs traegt ihn
//                           der naechste Start oder Eintrag nach, mitten
//                           darin nicht
//               'stamp'     ein Zeitstempel, dessen Token nicht zum Glied passt,
//                           oder dessen Spalten eine andere Zeit oder
//                           Seriennummer nennen als das Token selbst
//   head        das juengste Glied { historyId, hash }
//   stamps      Anzahl der Zeitstempel; lastStamp: der juengste, ohne Token,
//               mit Zeit und Seriennummer aus dem Token, seiner signature
//               und dem signer
//   signatures  die Unterschrift der Stelle unter jedem Token, gezaehlt:
//               { ok, bad, unchecked, problems, firstBad }, problems die
//               ersten zehn Stempel, die nicht ok sind: { id, historyId,
//               signature, reason }; firstBad der erste, der bad ist, auch
//               wenn er hinter zehn unchecked steht, sonst null
//   adopted     Eintraege, die ohne Glied ans Ende kamen und die ein Start
//               nachgetragen hat: { id, at, from, to, count } je Mal, siehe
//               _ketteNachtragen. Kein Bruch, aber immer zu nennen.
//   restores    die zurueckgespielten Sicherungen: { id, at, user, upTo,
//               discarded, counted, experiments, workPackages, kept } je Mal,
//               siehe markBackupRestore. Auch kein Bruch, auch immer zu nennen.
//
// Die Signaturen stehen fuer sich; ok sagt nur, ob die Kette passt. Ein Token,
// dessen Wurzel Node nicht mitbringt (unchecked), ist kein Bruch, und auch
// eines, das nicht haelt (bad), zaehlt nicht dort, sondern unter signatures.
// Ob ein Token ueber das Glied ist, gehoert dagegen zur Kette ('stamp').
function labChainStatus(db) {
  const glieder = new Map(
    db
      .prepare('SELECT history_id, hash FROM lab_history_chain')
      .all()
      .map((g) => [g.history_id, g.hash])
  );
  const alle = [];
  let vorher = KETTE_ANFANG;
  let entries = 0;
  let chained = 0;
  let ohneGlied = false;
  const gesehen = new Set();
  for (const z of db.prepare('SELECT * FROM lab_history ORDER BY id').iterate()) {
    entries++;
    gesehen.add(z.id);
    const glied = glieder.get(z.id);
    if (glied === undefined) {
      if (!ohneGlied) alle.push({ id: z.id, reason: 'unlinked' });
      ohneGlied = true;
      continue;
    }
    ohneGlied = false;
    chained++;
    if (_ketteGlied(vorher, z) !== glied) alle.push({ id: z.id, reason: 'changed' });
    vorher = glied;
  }
  for (const id of glieder.keys()) {
    if (!gesehen.has(id)) alle.push({ id, reason: 'missing' });
  }
  const stempel = db.prepare('SELECT * FROM lab_timestamps ORDER BY id').all();
  const signatures = { ok: 0, bad: 0, unchecked: 0, problems: [], firstBad: null };
  let signatur = null;
  let info = null;
  for (const s of stempel) {
    const glied = glieder.get(s.history_id);
    // Das Token entscheidet, nicht die Spalten daneben: die Signatur deckt
    // seinen Hash, seine Zeit und seine Seriennummer, nicht die Spalten.
    info = _stempelInfo(s.token);
    const passt =
      glied !== undefined &&
      info &&
      info.hash === glied &&
      s.hash === glied &&
      info.genTime === s.gen_time &&
      info.serial === s.serial;
    if (!passt) alle.push({ id: s.history_id, reason: 'stamp' });
    signatur = _stempelSignatur(s.token);
    signatures[signatur.signature]++;
    const problem = { id: s.id, historyId: s.history_id, signature: signatur.signature, reason: signatur.reason };
    if (signatur.signature !== 'ok' && signatures.problems.length < 10) signatures.problems.push(problem);
    if (signatur.signature === 'bad' && !signatures.firstBad) signatures.firstBad = problem;
  }
  alle.sort((a, b) => a.id - b.id);
  // Der juengste Stempel ist der letzte der Schleife, samt Token und Signatur.
  const letzter = stempel[stempel.length - 1];
  const ausToken = info ? { genTime: info.genTime, serial: info.serial } : {};
  return {
    ok: alle.length === 0,
    entries,
    chained,
    broken: alle.slice(0, 10),
    brokenTotal: alle.length,
    head: labChainHead(db),
    stamps: stempel.length,
    lastStamp: letzter
      ? { ..._stempel(letzter), ...ausToken, signature: signatur.signature, signer: signatur.signer }
      : null,
    signatures,
    adopted: _ketteNachgetragen(db),
    restores: _zurueckgespielt(db)
  };
}

// Entfernte Gefaesse und Fotos kommen getrennt mit (removedRuns,
// removedPhotos). runs und photos bleiben, was die Oberflaeche zaehlt und
// zeigt, und keine Stelle, die sie liest, muss erst herausfiltern.
function listExperiments(db) {
  const runs = db.prepare('SELECT * FROM experiment_runs ORDER BY sort, id').all();
  const fotos = db.prepare('SELECT * FROM experiment_photos ORDER BY uploaded_at, id').all();
  const foto = (f) => ({
    id: f.id,
    uuid: f.uuid,
    runId: f.run_id,
    width: f.width,
    height: f.height,
    uploadedAt: f.uploaded_at,
    // Wer ein fehlendes Original nachreichen darf: wer das Foto hochgeladen
    // hat, oder ein Admin. Die App bietet es nur ihnen an.
    uploadedBy: f.uploaded_by,
    removedAt: f.removed_at || null,
    purged: !f.rel_path,
    original: f.rel_path ? _fotoOriginal(f) : null
  });
  // Versuch und Gefaess zeigt die API so, wie der Verlauf sie festhaelt, dazu
  // die Kennungen und was nur die Anzeige braucht. Ein Foto zeigt sie knapper.
  const ansatz = (r) => ({
    id: r.id,
    experimentId: r.experiment_id,
    ..._ansatzStand(r),
    sort: r.sort,
    removedAt: r.removed_at || null
  });
  // Einmal durch Gefaesse und Fotos und nach Versuch einsortieren, statt fuer
  // jeden Versuch alle vier Listen neu zu filtern: das lief bei jedem
  // Datenstand, und der Aufwand wuchs mit Versuchen mal Zeilen.
  const jeVersuch = new Map();
  const fach = (id) => {
    if (!jeVersuch.has(id)) jeVersuch.set(id, { photos: [], removedPhotos: [], runs: [], removedRuns: [] });
    return jeVersuch.get(id);
  };
  for (const f of fotos) fach(f.experiment_id)[f.removed_at ? 'removedPhotos' : 'photos'].push(foto(f));
  for (const r of runs) fach(r.experiment_id)[r.removed_at ? 'removedRuns' : 'runs'].push(ansatz(r));
  return db
    .prepare('SELECT * FROM experiments ORDER BY started DESC, id ASC')
    .all()
    .map((e) => ({ id: e.id, ..._versuchStand(e), ...fach(e.id) }));
}

// ── Forschungsproben ────────────────────────────────────────
//
// Was aus dem Labor an einen Partner geht: eine Fluessigkultur, eine
// Aerial-Wanne oder etwas anderes. Meldet ein Partner sich zu "RLC-003", soll
// hier in einem Blick stehen, was das war: das Rezept, die Bedingungen, woraus
// sie gemacht wurde, und wer wann wie viel davon bekommen hat.
//
// Das Rezept hat zehn freie Zeilen, Zutat, Menge, Einheit, alles Text. Eine
// feste Zutatenliste kommt, wenn sich zeigt, welche Namen benutzt werden; bis
// dahin schlaegt die App die schon benutzten vor.
//
// Jede Aenderung geht in lab_history wie die an Versuchen, mit Pruefkette:
// spaeter laesst sich belegen, wie das Rezept am Tag der Weitergabe aussah.
// Proben und Weitergaben werden entfernt, nicht geloescht.
//
// Die Meldungen sind fuer die Person am Telefon und beginnen mit "Probe:",
// damit der Server sie als Auskunft durchreicht (SAFE_ERROR_PREFIXES).
const PROBE_ARTEN = ['lc', 'aerial', 'other'];
const PROBE_PRAEFIX = { lc: 'RLC', aerial: 'RAM', other: 'RS' };
const PROBE_REZEPT_ZEILEN = 10;
// Feld: [hoechstens Zeichen, wie es in einer Meldung heisst]
const PROBE_LAENGEN = {
  title: [200, 'Der Titel'],
  species: [100, 'Die Pilzart'],
  source: [200, 'Die Herkunft'],
  conditions: [2000, 'Die Bedingungen'],
  notes: [5000, 'Die Beobachtungen']
};
const WEITERGABE_LAENGEN = {
  partner: [100, 'Der Partner'],
  amount: [50, 'Die Menge'],
  purpose: [1000, 'Wofür'],
  result: [5000, 'Die Rückmeldung']
};
const PROBE_CODE_MUSTER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

function _probeRezept(text) {
  try {
    const r = JSON.parse(text || '[]');
    return Array.isArray(r) ? r : [];
  } catch {
    return [];
  }
}
// Die Probe, wie die API und der Verlauf sie zeigen.
function _probeStand(z) {
  return {
    code: z.code,
    kind: z.kind,
    title: z.title || '',
    made: z.made,
    species: z.species || '',
    parentId: z.parent_id ?? null,
    source: z.source || '',
    experimentId: z.experiment_id ?? null,
    recipe: _probeRezept(z.recipe),
    conditions: z.conditions || '',
    notes: z.notes || ''
  };
}
function _weitergabeStand(z) {
  return {
    sampleId: z.sample_id,
    partner: z.partner,
    given: z.given,
    amount: z.amount || '',
    purpose: z.purpose || '',
    result: z.result || '',
    resultDate: z.result_date ?? null
  };
}
function _probeFehler(text) {
  return new Error('Probe: ' + text);
}
function _probeTag(wert, feld) {
  if (wert == null || wert === '') return null;
  const s = String(wert);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s + 'T00:00:00Z'))) {
    throw _probeFehler(feld + ' ist kein Datum. Bitte als Tag eintragen, zum Beispiel 2026-01-31.');
  }
  return s;
}
function _probeHeute() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function _probeText(f, feld, max, name) {
  if (f[feld] == null) return undefined;
  if (typeof f[feld] !== 'string') throw _probeFehler(name + ' muss Text sein.');
  const s = f[feld].trim();
  if (s.length > max) throw _probeFehler(name + ' ist zu lang. Höchstens ' + max + ' Zeichen.');
  return s;
}
// Zehn Zeilen, leere fallen weg. Eine Menge ohne Zutat waere spaeter nicht
// mehr zu lesen, deshalb wird sie abgelehnt.
function _probeRezeptPruefen(rezept) {
  if (rezept == null) return undefined;
  if (!Array.isArray(rezept)) throw _probeFehler('Das Rezept muss eine Liste von Zeilen sein.');
  const zeilen = [];
  rezept.forEach((z, i) => {
    const feld = (k) => (z && z[k] != null ? String(z[k]).trim() : '');
    const name = feld('name');
    const amount = feld('amount');
    const unit = feld('unit');
    if (!name && !amount && !unit) return;
    if (!name) throw _probeFehler('Rezeptzeile ' + (i + 1) + ': die Zutat fehlt.');
    if (name.length > 80 || amount.length > 20 || unit.length > 20) {
      throw _probeFehler('Rezeptzeile ' + (i + 1) + ' ist zu lang.');
    }
    zeilen.push({ name, amount, unit });
  });
  if (zeilen.length > PROBE_REZEPT_ZEILEN) {
    throw _probeFehler('Das Rezept hat höchstens ' + PROBE_REZEPT_ZEILEN + ' Zeilen.');
  }
  return zeilen;
}
function _probeCodeFrei(db, code, ausser) {
  if (!PROBE_CODE_MUSTER.test(code)) {
    throw _probeFehler(
      'Der Code darf nur Buchstaben, Ziffern, Punkt, Binde- und Unterstrich haben, höchstens 20 Zeichen.'
    );
  }
  const belegt = db
    .prepare('SELECT 1 FROM research_samples WHERE code=? COLLATE NOCASE AND id IS NOT ?')
    .get(code, ausser == null ? null : ausser);
  if (belegt) throw _probeFehler('Den Code „' + code + '“ gibt es schon. Nimm einen anderen oder lass das Feld leer.');
}
// Der naechste freie Code einer Art: RLC-001, RLC-002 ... Gezaehlt wird ab der
// hoechsten Nummer, auch ueber entfernte Proben: ein Code kommt nie zweimal.
function nextResearchSampleCode(db, kind) {
  const praefix = PROBE_PRAEFIX[kind] || PROBE_PRAEFIX.other;
  let max = 0;
  for (const z of db.prepare('SELECT code FROM research_samples WHERE code LIKE ?').all(praefix + '-%')) {
    const m = new RegExp('^' + praefix + '-(\\d+)$', 'i').exec(z.code);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return praefix + '-' + String(max + 1).padStart(3, '0');
}
function _probeVersuchPruefen(db, id) {
  if (id == null) return null;
  if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM experiments WHERE id=?').get(id)) {
    throw _probeFehler('Diesen Versuch gibt es nicht. Lade die Seite neu.');
  }
  return id;
}
// Eine Probe stammt aus einer anderen, die es gibt, und nie aus sich selbst
// oder einer, die aus ihr gemacht wurde.
function _probeHerkunftPruefen(db, parentId, id) {
  if (parentId == null) return null;
  if (!Number.isInteger(parentId) || !db.prepare('SELECT 1 FROM research_samples WHERE id=?').get(parentId)) {
    throw _probeFehler('Die Ausgangsprobe gibt es nicht. Lade die Seite neu.');
  }
  if (id != null) {
    const eltern = db.prepare('SELECT parent_id FROM research_samples WHERE id=?');
    let x = parentId;
    for (let n = 0; x != null && n < 10000; n++) {
      if (x === id) throw _probeFehler('Eine Probe kann nicht aus sich selbst oder ihren eigenen Folgeproben stammen.');
      x = eltern.get(x).parent_id;
    }
  }
  return parentId;
}
// Alle Proben mit ihren Weitergaben und der Barcode-Nummer, auch entfernte:
// die App blendet sie aus und braucht sie fuer Rueckgaengig.
function listResearchSamples(db) {
  const jeProbe = new Map();
  for (const w of db.prepare('SELECT * FROM research_handoffs ORDER BY given, id').all()) {
    if (!jeProbe.has(w.sample_id)) jeProbe.set(w.sample_id, []);
    jeProbe.get(w.sample_id).push({ id: w.id, ..._weitergabeStand(w), removedAt: w.removed_at || null });
  }
  const nummern = new Map(
    db
      .prepare("SELECT barcode, entity_id FROM barcodes WHERE entity_type='sample'")
      .all()
      .map((b) => [Number(b.entity_id), b.barcode])
  );
  return db
    .prepare('SELECT * FROM research_samples ORDER BY made DESC, id DESC')
    .all()
    .map((z) => ({
      id: z.id,
      ..._probeStand(z),
      barcode: nummern.get(z.id) ?? null,
      created: z.created,
      removedAt: z.removed_at || null,
      handoffs: jeProbe.get(z.id) || []
    }));
}
// Legt eine Probe an und gibt { id, code, barcode } zurueck. Ohne Code bekommt
// sie den naechsten ihrer Art.
function insertResearchSample(db, f, wer) {
  f = f || {};
  const kind = f.kind == null ? 'other' : f.kind;
  if (!PROBE_ARTEN.includes(kind)) throw _probeFehler('Diese Art von Probe gibt es nicht.');
  const texte = {};
  for (const [feld, [max, name]] of Object.entries(PROBE_LAENGEN)) {
    texte[feld] = _probeText(f, feld, max, name) || '';
  }
  const rezept = _probeRezeptPruefen(f.recipe) || [];
  const made = _probeTag(f.made, 'Das Datum') || _probeHeute();
  const parentId = _probeHerkunftPruefen(db, f.parentId ?? null, null);
  const experimentId = _probeVersuchPruefen(db, f.experimentId ?? null);
  let code = f.code == null ? '' : String(f.code).trim();
  if (!code) code = nextResearchSampleCode(db, kind);
  _probeCodeFrei(db, code);
  return _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'INSERT INTO research_samples(code,kind,title,made,species,parent_id,source,experiment_id,recipe,conditions,notes,created) ' +
          'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        code,
        kind,
        texte.title,
        made,
        texte.species,
        parentId,
        texte.source,
        experimentId,
        JSON.stringify(rezept),
        texte.conditions,
        texte.notes,
        new Date().toISOString()
      );
    const id = Number(info.lastInsertRowid);
    _angelegt(db, wer, 'sample', id);
    const barcode = assignBarcode(db, 'sample', String(id));
    return { id, code, barcode };
  });
}
// Aendert, was mitgeschickt wurde und anders ist. Gibt true zurueck, wenn sich
// etwas geaendert hat. Das Rezept zaehlt als ein Feld und steht im Verlauf als
// ganze Liste, vorher und nachher.
function updateResearchSample(db, id, f, wer) {
  const zeile = db.prepare('SELECT * FROM research_samples WHERE id=?').get(id);
  if (!zeile) throw _probeFehler('Diese Probe gibt es nicht mehr. Lade die Seite neu.');
  f = f || {};
  const neu = {};
  if (f.code != null) {
    const code = String(f.code).trim();
    if (!code) throw _probeFehler('Eine Probe braucht einen Code.');
    neu.code = code;
  }
  if (f.kind != null) {
    if (!PROBE_ARTEN.includes(f.kind)) throw _probeFehler('Diese Art von Probe gibt es nicht.');
    neu.kind = f.kind;
  }
  for (const [feld, [max, name]] of Object.entries(PROBE_LAENGEN)) {
    const s = _probeText(f, feld, max, name);
    if (s !== undefined) neu[feld] = s;
  }
  if (f.made !== undefined) {
    neu.made = _probeTag(f.made, 'Das Datum');
    if (!neu.made) throw _probeFehler('Eine Probe braucht ein Datum.');
  }
  if (f.parentId !== undefined) neu.parentId = _probeHerkunftPruefen(db, f.parentId, id);
  if (f.experimentId !== undefined) neu.experimentId = _probeVersuchPruefen(db, f.experimentId);
  const rezept = _probeRezeptPruefen(f.recipe);
  if (rezept !== undefined) neu.recipe = JSON.stringify(rezept);
  const vorher = { ..._probeStand(zeile), recipe: zeile.recipe || '[]' };
  // null fuer Ausgangsprobe und Versuch heisst: keine. _aenderungen sieht
  // undefined als nicht geschickt, null als leer.
  const aenderungen = _aenderungen(vorher, neu, [
    'code',
    'kind',
    'title',
    'made',
    'species',
    'parentId',
    'source',
    'experimentId',
    'recipe',
    'conditions',
    'notes'
  ]);
  if (!aenderungen.length) return false;
  const neuerCode = aenderungen.find((a) => a.feld === 'code');
  if (neuerCode) _probeCodeFrei(db, neuerCode.neu, id);
  const spalte = { parentId: 'parent_id', experimentId: 'experiment_id' };
  _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'UPDATE research_samples SET ' +
          aenderungen.map((a) => (spalte[a.feld] || a.feld) + '=?').join(',') +
          ' WHERE id=?'
      )
      .run(...aenderungen.map((a) => (a.neu === undefined ? null : a.neu)), id);
    _nurMitZeile(info, 'sample');
    _geaendert(db, wer, 'sample', zeile, aenderungen);
  });
  return true;
}
function removeResearchSample(db, id, wer) {
  return _entfernen(db, 'sample', id, wer, true);
}
function restoreResearchSample(db, id, wer) {
  const zeile = db.prepare('SELECT * FROM research_samples WHERE id=?').get(id);
  // Traegt inzwischen eine andere Probe den Code, haette die App danach zwei.
  if (zeile && zeile.removed_at) _probeCodeFrei(db, zeile.code, id);
  return _entfernen(db, 'sample', id, wer, false);
}

function _weitergabeFelder(f, neu) {
  const aus = {};
  for (const [feld, [max, name]] of Object.entries(WEITERGABE_LAENGEN)) {
    const s = _probeText(f, feld, max, name);
    if (s !== undefined) aus[feld] = s;
  }
  if (neu || aus.partner !== undefined) {
    if (!aus.partner) throw _probeFehler('Trag ein, wer die Probe bekommt.');
  }
  if (f.given !== undefined) aus.given = _probeTag(f.given, 'Das Datum');
  if (f.resultDate !== undefined) aus.resultDate = _probeTag(f.resultDate, 'Das Datum der Rückmeldung');
  return aus;
}
function insertResearchHandoff(db, f, wer) {
  f = f || {};
  const probe = Number.isInteger(f.sampleId)
    ? db.prepare('SELECT * FROM research_samples WHERE id=?').get(f.sampleId)
    : null;
  if (!probe) throw _probeFehler('Diese Probe gibt es nicht mehr. Lade die Seite neu.');
  if (probe.removed_at) throw _probeFehler('Die Probe ist entfernt. Hol sie erst zurück.');
  const w = _weitergabeFelder(f, true);
  return _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'INSERT INTO research_handoffs(sample_id,partner,given,amount,purpose,result,result_date) VALUES(?,?,?,?,?,?,?)'
      )
      .run(
        probe.id,
        w.partner,
        w.given || _probeHeute(),
        w.amount || '',
        w.purpose || '',
        w.result || '',
        w.resultDate || (w.result ? _probeHeute() : null)
      );
    const id = Number(info.lastInsertRowid);
    _angelegt(db, wer, 'handoff', id);
    return id;
  });
}
// Kommt eine Rueckmeldung zum ersten Mal, bekommt sie den heutigen Tag, wenn
// keiner mitgeschickt wurde: wann sie kam, gehoert zu ihr.
function updateResearchHandoff(db, id, f, wer) {
  const zeile = db.prepare('SELECT * FROM research_handoffs WHERE id=?').get(id);
  if (!zeile) throw _probeFehler('Diese Weitergabe gibt es nicht mehr. Lade die Seite neu.');
  const neu = _weitergabeFelder(f || {}, false);
  if (neu.given === null) throw _probeFehler('Eine Weitergabe braucht ein Datum.');
  if (neu.result && !zeile.result && neu.resultDate === undefined && !zeile.result_date) {
    neu.resultDate = _probeHeute();
  }
  const aenderungen = _aenderungen(_weitergabeStand(zeile), neu, [
    'partner',
    'given',
    'amount',
    'purpose',
    'result',
    'resultDate'
  ]);
  if (!aenderungen.length) return false;
  _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'UPDATE research_handoffs SET ' +
          aenderungen.map((a) => (a.feld === 'resultDate' ? 'result_date' : a.feld) + '=?').join(',') +
          ' WHERE id=?'
      )
      .run(...aenderungen.map((a) => (a.neu === undefined ? null : a.neu)), id);
    _nurMitZeile(info, 'handoff');
    _geaendert(db, wer, 'handoff', zeile, aenderungen);
  });
  return true;
}
function removeResearchHandoff(db, id, wer) {
  return _entfernen(db, 'handoff', id, wer, true);
}
function restoreResearchHandoff(db, id, wer) {
  return _entfernen(db, 'handoff', id, wer, false);
}
// Der Verlauf einer Probe samt ihren Weitergaben, aeltester Eintrag zuerst.
function listResearchSampleHistory(db, id) {
  const weitergaben = db
    .prepare('SELECT id FROM research_handoffs WHERE sample_id=?')
    .all(id)
    .map((w) => w.id);
  return db
    .prepare(
      'SELECT h.*, u.username AS konto FROM lab_history h LEFT JOIN users u ON u.id = h.user_id ' +
        "WHERE (h.entity='sample' AND h.entity_id=?)" +
        (weitergaben.length
          ? " OR (h.entity='handoff' AND h.entity_id IN (" + weitergaben.map(() => '?').join(',') + '))'
          : '') +
        ' ORDER BY h.id'
    )
    .all(id, ...weitergaben)
    .map(_verlaufEintrag);
}

// ── Laborbuch zum Drucken ───────────────────────────────────
//
// Was ein Pruefer sehen will, wenn er nachfragt, und was Jahre spaeter noch
// belegen muss, was gemacht wurde: jeder Versuch mit allem, was an ihm haengt,
// auch dem Entfernten, dazu sein Verlauf und die Pruefsummen seiner Fotos. Die
// Oberflaeche macht daraus ein Blatt zum Drucken oder als PDF Sichern.
//
//   experimentId  nur dieser Versuch
//   from, to      ein Zeitraum in Tagen (JJJJ-MM-TT, beide einschliesslich).
//                 Dazu gehoert jeder Versuch, der in ihm lief oder an dem in ihm
//                 gearbeitet wurde. Verlauf und Fotos kommen nur aus dem
//                 Zeitraum; Felder und Gefaesse stehen, wie sie heute sind, denn
//                 wie sie damals standen, sagt der Verlauf.
//   workPackageId nur die Versuche dieses Arbeitspakets (ohne experimentId)
//   ohne beides   alle Versuche mit allem
//
// Die Arbeitspakete kommen alle mit, damit das Blatt auch ein Paket benennen
// kann, das im Verlauf steht und dem Versuch heute nicht mehr gehoert.
//
// Ein Tag beginnt um Mitternacht in der Zeit des Servers. Der steht im Labor,
// und seine Zeit ist die, in der dort gearbeitet wird.
function _tagesAnfang(tag, plus) {
  const [j, m, t] = tag.split('-').map(Number);
  return new Date(j, m - 1, t + (plus || 0)).toISOString();
}
function labBook(db, opts = {}) {
  const zeitraum = !!(opts.from || opts.to);
  // Zeitpunkte stehen als ISO-Text in UTC und lassen sich als Text vergleichen.
  const ab = opts.from ? _tagesAnfang(opts.from) : '';
  const vor = opts.to ? _tagesAnfang(opts.to, 1) : '9999';
  const imZeitraum = (at) => !zeitraum || (at >= ab && at < vor);
  let versuche;
  if (opts.experimentId != null) {
    versuche = db.prepare('SELECT * FROM experiments WHERE id=?').all(opts.experimentId);
  } else {
    versuche = db.prepare('SELECT * FROM experiments ORDER BY started, id').all();
    if (zeitraum) {
      // Der Ausgangsstand und eine zurueckgespielte Sicherung sind keine Arbeit
      // am Versuch. Sie zoegen sonst jeden Versuch in den Zeitraum, in dem sie
      // geschrieben wurden.
      const bearbeitet = new Set(
        db
          .prepare(
            "SELECT DISTINCT experiment_id AS v FROM lab_history WHERE at>=? AND at<? AND action NOT IN ('baseline','backup')"
          )
          .all(ab, vor)
          .map((z) => z.v)
      );
      const von = opts.from || '';
      const bis = opts.to || '9999-12-31';
      versuche = versuche.filter((e) => (e.started <= bis && (!e.ended || e.ended >= von)) || bearbeitet.has(e.id));
    }
    if (opts.workPackageId != null) versuche = versuche.filter((e) => e.work_package_id === opts.workPackageId);
  }
  const konten = new Map(
    db
      .prepare('SELECT id, username FROM users')
      .all()
      .map((u) => [u.id, u.username])
  );
  const gefaesse = db.prepare('SELECT * FROM experiment_runs WHERE experiment_id=? ORDER BY sort, id');
  const fotos = db.prepare('SELECT * FROM experiment_photos WHERE experiment_id=? ORDER BY uploaded_at, id');
  return {
    createdAt: new Date().toISOString(),
    from: opts.from || null,
    to: opts.to || null,
    workPackageId: opts.workPackageId ?? null,
    workPackages: listWorkPackages(db),
    // Wer die Pakete angelegt, umbenannt oder ausgeblendet hat, aus demselben
    // Zeitraum. Nur im Laborbuch eines Zeitraums oder Pakets; das eines
    // einzelnen Versuchs bleibt bei dem Versuch.
    workPackageHistory:
      opts.experimentId != null ? [] : listWorkPackageHistory(db, opts.workPackageId).filter((x) => imZeitraum(x.at)),
    // Ob der ganze Verlauf noch so ist, wie er geschrieben wurde, und der
    // juengste Zeitstempel darauf. Das Blatt druckt das juengste Glied mit:
    // wer es spaeter mit der Datei vergleicht, sieht, ob seitdem etwas
    // geaendert wurde.
    chain: labChainStatus(db),
    experiments: versuche.map((e) => {
      const verlauf = listExperimentHistory(db, e.id);
      // Wer ein Foto hochgeladen oder etwas entfernt hat, steht mit Namen im
      // Verlauf, auch wenn das Konto inzwischen weg ist; die Spalten kennen nur
      // die Nummer, und die ist dann leer. Sie gelten deshalb nur, wo der
      // Verlauf schweigt, etwa bei einem Foto von vor dem Verlauf.
      const hochgeladen = new Map();
      const entfernt = new Map();
      for (const x of verlauf) {
        if (x.entity === 'photo' && x.action === 'create') hochgeladen.set(x.entityId, x.user);
        if (x.action === 'remove') entfernt.set(x.entity + ':' + x.entityId, x.user);
      }
      const entferntVon = (art, z) =>
        z.removed_at ? entfernt.get(art + ':' + z.id) || konten.get(z.removed_by) || '' : '';
      return {
        id: e.id,
        ..._versuchStand(e),
        runs: gefaesse.all(e.id).map((r) => ({
          id: r.id,
          ..._ansatzStand(r),
          removedAt: r.removed_at || null,
          removedBy: entferntVon('run', r)
        })),
        photos: fotos
          .all(e.id)
          .filter((f) => imZeitraum(f.uploaded_at))
          .map((f) => ({
            id: f.id,
            ..._fotoDaten(f),
            uploadedBy: hochgeladen.get(f.id) || konten.get(f.uploaded_by) || '',
            removedAt: f.removed_at || null,
            removedBy: entferntVon('photo', f),
            purged: !f.rel_path
          })),
        history: verlauf.filter((x) => imZeitraum(x.at))
      };
    })
  };
}

// ── Arbeitspakete ───────────────────────────────────────────
//
// Die Gliederung eines Vorhabens: AP1, AP2 und so weiter, jedes
// mit seinem Titel aus dem Plan. Ein Versuch gehoert zu einem oder zu keinem,
// und das Laborbuch druckt auch je Paket. Welche es gibt, legt ein Admin in der
// Oberflaeche an; der Code kennt nur die Form.
//
// Ausgeblendet, nicht geloescht: ein ausgeblendetes Paket wird keinem Versuch
// mehr angeboten, bleibt aber, wo es schon steht, und ein Eintrag im Verlauf
// findet es auch Jahre spaeter noch. Der Verlauf eines Versuchs zeigt, welches
// Paket es war; wer ein Paket angelegt, umbenannt oder ausgeblendet hat, steht
// im Verlauf des Pakets selbst (entity 'work_package', ohne Versuch), und das
// Laborbuch druckt ihn mit.
function listWorkPackages(db) {
  return db
    .prepare('SELECT * FROM work_packages ORDER BY sort, id')
    .all()
    .map((w) => ({ id: w.id, code: w.code, title: w.title, archived: w.archived === 1 }));
}
// Ein Versuch gehoert zu einem Arbeitspaket, das es gibt, oder zu keinem.
function _arbeitspaketPruefen(db, id) {
  if (id == null) return;
  if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM work_packages WHERE id=?').get(id)) {
    throw new Error('lab: unknown work package: ' + id);
  }
}
// Ein Code bezeichnet ein Paket, gross oder klein geschrieben. Gefragt wird
// vorher, damit der Grund ankommt und nicht ein UNIQUE-Fehler als 500.
function _arbeitspaketCodeFrei(db, code, ausser) {
  const belegt = db
    .prepare('SELECT 1 FROM work_packages WHERE code=? COLLATE NOCASE AND id IS NOT ?')
    .get(code, ausser == null ? null : ausser);
  if (belegt) throw new Error('lab: work package code already in use: ' + code);
}
// `wer` ist wie bei den Versuchen die Sitzung aus req.authUser; sie landet im
// Verlauf des Pakets.
function insertWorkPackage(db, w, wer) {
  const code = String((w && w.code) || '').trim();
  const title = String((w && w.title) || '').trim();
  if (!code || !title) throw new Error('lab: code and title are required');
  _arbeitspaketCodeFrei(db, code);
  return _mitVerlauf(db, () => {
    // Ans Ende, in der Reihenfolge, in der sie angelegt werden: so steht es im
    // Plan, und so werden sie auch eingetragen.
    const max = db.prepare('SELECT MAX(sort) AS m FROM work_packages').get();
    const info = db
      .prepare('INSERT INTO work_packages(code,title,archived,sort,created) VALUES(?,?,0,?,?)')
      .run(code, title, (max && max.m != null ? max.m : 0) + 1, new Date().toISOString());
    _angelegt(db, wer, 'work_package', info.lastInsertRowid);
    return info.lastInsertRowid;
  });
}
function updateWorkPackage(db, id, f, wer) {
  const zeile = db.prepare('SELECT * FROM work_packages WHERE id=?').get(id);
  if (!zeile) throw new Error('lab: unknown work package: ' + id);
  const neu = {};
  // null heisst hier: nicht mitgeschickt. Als Text waere es sonst ein Paket
  // namens "null" geworden, und archived: null haette es wieder angeboten.
  for (const feld of ['code', 'title']) {
    if (f[feld] == null) continue;
    const wert = String(f[feld]).trim();
    if (!wert) throw new Error('lab: ' + feld + ' must not be empty');
    neu[feld] = wert;
  }
  if (f.archived != null) neu.archived = !!f.archived;
  // Nur, was sich wirklich aendert, kommt in die Zeile und in den Verlauf.
  const aenderungen = _aenderungen(_arbeitspaketStand(zeile), neu, ['code', 'title', 'archived']);
  if (!aenderungen.length) return false;
  const neuerCode = aenderungen.find((a) => a.feld === 'code');
  if (neuerCode) _arbeitspaketCodeFrei(db, neuerCode.neu, id);
  _mitVerlauf(db, () => {
    const info = db
      .prepare('UPDATE work_packages SET ' + aenderungen.map((a) => a.feld + '=?').join(',') + ' WHERE id=?')
      .run(...aenderungen.map((a) => (a.feld === 'archived' ? (a.neu ? 1 : 0) : a.neu)), id);
    _nurMitZeile(info, 'work_package');
    _geaendert(db, wer, 'work_package', zeile, aenderungen);
  });
  return true;
}
// Der Verlauf der Arbeitspakete, oder eines davon, in der Reihenfolge des
// Geschehens. Sie gehoeren zu keinem Versuch und stehen deshalb nicht in
// listExperimentHistory.
function listWorkPackageHistory(db, workPackageId) {
  const nurEins = workPackageId != null;
  return db
    .prepare(
      'SELECT h.*, u.username AS konto FROM lab_history h LEFT JOIN users u ON u.id = h.user_id ' +
        "WHERE h.entity='work_package'" +
        (nurEins ? ' AND h.entity_id=?' : '') +
        ' ORDER BY h.id'
    )
    .all(...(nurEins ? [workPackageId] : []))
    .map(_verlaufEintrag);
}

// `wer` ist bei allen schreibenden Funktionen dieses Abschnitts die Sitzung aus
// req.authUser; sie landet im Verlauf.
function insertExperiment(db, e, wer) {
  if (!e.code || !e.title) throw new Error('lab: code and title are required');
  if (e.status && !VERSUCH_STATUS.includes(e.status)) throw new Error('lab: invalid status: ' + e.status);
  // Der Code ist eindeutig, auch gegen archivierte Versuche und gross oder klein
  // geschrieben. Die Spalte haelt das fuer die genaue Schreibweise ohnehin fest;
  // gefragt wird vorher, damit der Grund ankommt und nicht als UNIQUE-Fehler und
  // 500.
  if (db.prepare('SELECT 1 FROM experiments WHERE code=? COLLATE NOCASE').get(e.code)) {
    throw new Error('lab: experiment code already in use: ' + e.code);
  }
  _arbeitspaketPruefen(db, e.workPackageId);
  return _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'INSERT INTO experiments(code,title,started,ended,status,archived,recipe,outcome,work_package_id) ' +
          'VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(
        e.code,
        e.title,
        e.started || new Date().toISOString().slice(0, 10),
        e.ended || null,
        e.status || 'running',
        e.archived ? 1 : 0,
        e.recipe || '',
        e.outcome || '',
        e.workPackageId ?? null
      );
    _angelegt(db, wer, 'experiment', info.lastInsertRowid);
    return info.lastInsertRowid;
  });
}

function updateExperiment(db, id, f, wer) {
  if (f.status !== undefined && f.status !== null && !VERSUCH_STATUS.includes(f.status)) {
    throw new Error('lab: invalid status: ' + f.status);
  }
  const zeile = db.prepare('SELECT * FROM experiments WHERE id=?').get(id);
  if (!zeile) return false;
  // Spalte und Feld heissen hier gleich, bis auf das Arbeitspaket. archived
  // kommt als Wahrheitswert und steht als 0/1 in der Zeile. Ein leeres Ende
  // heisst: kein Ende, in der Zeile NULL und nicht ''.
  const neu = { ...f };
  if (f.archived !== undefined) neu.archived = !!f.archived;
  if (f.ended === '') neu.ended = null;
  _arbeitspaketPruefen(db, f.workPackageId);
  const aenderungen = _aenderungen(_versuchStand(zeile), neu, [
    'title',
    'started',
    'ended',
    'status',
    'archived',
    'recipe',
    'outcome',
    'workPackageId'
  ]);
  if (!aenderungen.length) return false;
  const spalte = (feld) => (feld === 'workPackageId' ? 'work_package_id' : feld);
  _mitVerlauf(db, () => {
    const info = db
      .prepare('UPDATE experiments SET ' + aenderungen.map((a) => spalte(a.feld) + '=?').join(',') + ' WHERE id=?')
      .run(...aenderungen.map((a) => (a.feld === 'archived' ? (a.neu ? 1 : 0) : a.neu)), id);
    _nurMitZeile(info, 'experiment');
    _geaendert(db, wer, 'experiment', zeile, aenderungen);
  });
  return true;
}

// Ein Foto kann an einem Gefaess haengen, aber nur an einem seines Versuchs,
// und nicht an einem entfernten. Sonst stand im Verlauf des einen Versuchs ein
// Foto, dessen Gefaess im anderen liegt, und dort kam es nirgends vor.
function _fotoGefaessPruefen(db, experimentId, runId) {
  if (!runId) return;
  const r = db.prepare('SELECT experiment_id, removed_at FROM experiment_runs WHERE id=?').get(runId);
  if (!r || r.experiment_id !== Number(experimentId)) {
    throw new Error('lab: run ' + runId + ' does not belong to experiment ' + experimentId);
  }
  if (r.removed_at) throw new Error('lab: run ' + runId + ' is removed');
}
// Ein Code bezeichnet in einem Versuch ein Gefaess: auf dem Etikett, im Verlauf,
// am Regal. Zwei aktive Gefaesse mit demselben Code (etwa nach einem
// Doppeltipp) waren im Verlauf nicht mehr auseinanderzuhalten. Gross und klein
// geschrieben ist derselbe Code; entfernte Gefaesse zaehlen nicht mit.
function _gefaessCodeFrei(db, experimentId, code, ausser) {
  const belegt = db
    .prepare(
      'SELECT id FROM experiment_runs WHERE experiment_id=? AND code=? COLLATE NOCASE AND removed_at IS NULL AND id IS NOT ?'
    )
    .get(experimentId, code, ausser == null ? null : ausser);
  if (belegt) throw new Error('lab: run code already in use in this experiment: ' + code);
}
function addExperimentPhoto(db, experimentId, runId, foto, wer) {
  _fotoGefaessPruefen(db, experimentId, runId);
  return _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'INSERT INTO experiment_photos(experiment_id,run_id,uuid,rel_path,thumb_path,width,height,bytes,sha256,uploaded_at,uploaded_by) ' +
          'VALUES(?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        experimentId,
        runId || null,
        foto.uuid,
        foto.rel_path,
        foto.thumb_path,
        foto.width,
        foto.height,
        foto.bytes,
        foto.sha256,
        foto.uploaded_at,
        foto.uploaded_by
      );
    _angelegt(db, wer, 'photo', info.lastInsertRowid);
    return info.lastInsertRowid;
  });
}
// Das Original zu einem Foto, das schon da ist, einmal und nicht wieder: eine
// Pruefsumme, die sich spaeter aendern liesse, belegte nichts. Nur an einem
// Foto, das in der Liste steht. Der Verlauf bekommt einen Eintrag 'original'
// mit dem Foto, wie es danach ist.
function setExperimentPhotoOriginal(db, id, o, wer) {
  return _mitVerlauf(db, () => {
    const info = db
      .prepare(
        'UPDATE experiment_photos SET original_path=?, original_bytes=?, original_sha256=?, original_width=?, original_height=? ' +
          "WHERE id=? AND original_path IS NULL AND original_sha256 IS NULL AND rel_path != '' AND removed_at IS NULL"
      )
      .run(o.path, o.bytes, o.sha256, o.width ?? null, o.height ?? null, id);
    if (info.changes !== 1) throw new Error('lab: photo ' + id + ' cannot take an original');
    const zeile = db.prepare('SELECT * FROM experiment_photos WHERE id=?').get(id);
    _verlauf(db, wer, {
      entity: 'photo',
      entityId: zeile.id,
      experimentId: zeile.experiment_id,
      action: 'original',
      new: JSON.stringify(_fotoDaten(zeile))
    });
    return zeile;
  });
}
function getExperimentPhotoById(db, id) {
  return db.prepare('SELECT * FROM experiment_photos WHERE id=?').get(id) || null;
}
function getExperimentPhotoByUuid(db, uuid) {
  return db.prepare('SELECT * FROM experiment_photos WHERE uuid=?').get(uuid) || null;
}

function insertExperimentRun(db, r, wer) {
  if (!r.experimentId || !r.code) throw new Error('lab: experimentId and code are required');
  if (r.outcome && !ANSATZ_AUSGANG.includes(r.outcome)) throw new Error('lab: invalid outcome: ' + r.outcome);
  const vorhanden = db.prepare('SELECT id FROM experiments WHERE id=?').get(r.experimentId);
  if (!vorhanden) throw new Error('lab: unknown experiment: ' + r.experimentId);
  _gefaessCodeFrei(db, r.experimentId, r.code);
  return _mitVerlauf(db, () => {
    // Ans Ende, ohne dass der Aufrufer zaehlen muss.
    const max = db.prepare('SELECT MAX(sort) AS m FROM experiment_runs WHERE experiment_id=?').get(r.experimentId);
    const info = db
      .prepare(
        'INSERT INTO experiment_runs(experiment_id,code,what,result,outcome,culture_id,batch_id,sort) VALUES(?,?,?,?,?,?,?,?)'
      )
      .run(
        r.experimentId,
        r.code,
        r.what || '',
        r.result || '',
        r.outcome || 'open',
        r.cultureId || null,
        r.batchId || null,
        r.sort != null ? r.sort : (max && max.m != null ? max.m : 0) + 1
      );
    _angelegt(db, wer, 'run', info.lastInsertRowid);
    return info.lastInsertRowid;
  });
}

function updateExperimentRun(db, id, f, wer) {
  if (f.outcome !== undefined && !ANSATZ_AUSGANG.includes(f.outcome))
    throw new Error('lab: invalid outcome: ' + f.outcome);
  const zeile = db.prepare('SELECT * FROM experiment_runs WHERE id=?').get(id);
  if (!zeile) return false;
  // Entfernt heisst auch: nur noch zum Lesen. Ein Ergebnis, das in ein
  // entferntes Gefaess geschrieben wird, steht sonst unter "Entfernte Gefaesse",
  // wo es niemand sucht. Erst zurueckholen, dann aendern.
  if (zeile.removed_at) throw new Error('lab: run ' + id + ' is removed; restore it first');
  const spalten = {
    code: 'code',
    what: 'what',
    result: 'result',
    outcome: 'outcome',
    cultureId: 'culture_id',
    batchId: 'batch_id'
  };
  const aenderungen = _aenderungen(_ansatzStand(zeile), f, Object.keys(spalten));
  if (aenderungen.some((a) => a.feld === 'code')) _gefaessCodeFrei(db, zeile.experiment_id, f.code, zeile.id);
  // Die Reihenfolge wird geschrieben, kommt aber nicht in den Verlauf (s. o.).
  const sortieren = f.sort !== undefined && String(f.sort) !== String(zeile.sort);
  if (!aenderungen.length && !sortieren) return false;
  _mitVerlauf(db, () => {
    const setzen = aenderungen.map((a) => spalten[a.feld] + '=?');
    const werte = aenderungen.map((a) => a.neu);
    if (sortieren) {
      setzen.push('sort=?');
      werte.push(f.sort);
    }
    const info = db.prepare('UPDATE experiment_runs SET ' + setzen.join(',') + ' WHERE id=?').run(...werte, id);
    _nurMitZeile(info, 'run');
    _geaendert(db, wer, 'run', zeile, aenderungen);
  });
  return true;
}

// ── Entfernen und Zurueckholen ──────────────────────────────
//
// Ein Gefaess und ein Foto werden nicht geloescht, sondern entfernt: sie
// verschwinden aus der Liste, die Zeile bleibt mit removed_at und removed_by,
// das Foto bleibt auf der Platte, und beides laesst sich zurueckholen. Ein
// falsch angelegtes Gefaess ist damit so schnell weg wie vorher, nur nicht aus
// dem Laborbuch.
//
// Fuer beide ist es dieselbe Handlung, deshalb eine Funktion. Wer entfernt, was
// schon entfernt ist, oder zurueckholt, was da ist, aendert nichts und schreibt
// auch nichts in den Verlauf.
function _entfernen(db, art, id, wer, weg) {
  const { tabelle, stand } = LABOR[art];
  const zeile = db.prepare('SELECT * FROM ' + tabelle + ' WHERE id=?').get(id);
  if (!zeile || !!zeile.removed_at === weg) return false;
  // Wer ein Gefaess zurueckholt, dessen Code inzwischen ein anderes traegt,
  // haette danach zwei gleiche. Erst das andere entfernen.
  if (!weg && art === 'run') _gefaessCodeFrei(db, zeile.experiment_id, zeile.code, zeile.id);
  // Ein endgueltig geloeschtes Foto hat keine Datei mehr, die zurueckkommen koennte.
  if (!weg && art === 'photo' && !zeile.rel_path) throw new Error('lab: photo ' + id + ' was deleted for good');
  _mitVerlauf(db, () => {
    db.prepare('UPDATE ' + tabelle + ' SET removed_at=?, removed_by=? WHERE id=?').run(
      weg ? new Date().toISOString() : null,
      weg ? _werId(wer) : null,
      id
    );
    const datensatz = JSON.stringify(stand(zeile));
    _verlauf(db, wer, {
      entity: art,
      entityId: zeile.id,
      experimentId: LABOR[art].versuch(zeile),
      action: weg ? 'remove' : 'restore',
      old: weg ? datensatz : null,
      new: weg ? null : datensatz
    });
  });
  return true;
}
function removeExperimentRun(db, id, wer) {
  return _entfernen(db, 'run', id, wer, true);
}
function restoreExperimentRun(db, id, wer) {
  return _entfernen(db, 'run', id, wer, false);
}
function removeExperimentPhoto(db, id, wer) {
  return _entfernen(db, 'photo', id, wer, true);
}
function restoreExperimentPhoto(db, id, wer) {
  return _entfernen(db, 'photo', id, wer, false);
}

// Endgueltig loeschen, fuer ein Foto, das nicht bleiben darf, etwa weil etwas
// darauf zu sehen ist, das nicht gespeichert sein soll. Nur ein entferntes, und
// nur ein Admin (die Route prueft das). Die Zeile bleibt als Grabstein ohne
// Dateipfade, der Verlauf behaelt den Datensatz samt Pruefsumme: dass es das
// Foto gab, bleibt belegt, das Bild selbst nicht. Gibt die Pfade zurueck, damit
// die Route die Dateien loeschen kann; die Platte ist nicht Teil der Transaktion.
function purgeExperimentPhoto(db, id, wer) {
  const zeile = db.prepare('SELECT * FROM experiment_photos WHERE id=?').get(id);
  if (!zeile) throw new Error('lab: photo ' + id + ' not found');
  if (!zeile.removed_at) throw new Error('lab: photo ' + id + ' must be removed before it is deleted for good');
  if (!zeile.rel_path) return null;
  _mitVerlauf(db, () => {
    db.prepare("UPDATE experiment_photos SET rel_path='', thumb_path='', original_path=NULL WHERE id=?").run(id);
    _verlauf(db, wer, {
      entity: 'photo',
      entityId: zeile.id,
      experimentId: zeile.experiment_id,
      action: 'purge',
      old: JSON.stringify(_fotoDaten(zeile))
    });
  });
  return { rel_path: zeile.rel_path, thumb_path: zeile.thumb_path, original_path: zeile.original_path || null };
}

// ── Notizen je Vorhaben-Reiter ──────────────────────────────
//
// Die Recherche im Reiter ist Inhalt und steht im Code; sie aendert sich, wenn
// jemand sie neu schreibt. Eine Notiz ist das Gegenteil: sie entsteht am Tisch,
// gehoert dem Tag und niemandem sonst, und sie darf formlos sein. Deshalb eine
// eigene Tabelle statt eines weiteren Abschnitts — und deshalb nur drei Felder.
//
// Ein Ansatz traegt sein Ergebnis in einer Zeile: ein paar Messwerte. Alles,
// was laenger ist als diese Zeile, gehoert hierher und nicht in den Versuch.
// Das ist der ganze Zweck: der Versuch bleibt eine Tabelle, die man
// ueberfliegt, und das Drumherum hat trotzdem einen Ort.
const NOTIZ_REITER = ['research', 'products', 'build'];

function listProjectNotes(db) {
  return db
    .prepare('SELECT * FROM project_notes ORDER BY id DESC')
    .all()
    .map((n) => ({ id: n.id, tab: n.tab, body: n.body, created: n.created, updated: n.updated || '' }));
}

// Notizen stehen nicht im Verlauf. Eine Notiz ist ein Zettel und kein
// Laborbucheintrag (siehe deleteProjectNote); ein Verlauf, der jede Fassung
// aufhebt, machte aus dem Wegwerfen ein Wegschliessen, und der Dialog, der
// "danach weg" sagt, haette nicht mehr gestimmt.
function insertProjectNote(db, n) {
  if (!n.tab || !n.body) throw new Error('lab: tab and body are required');
  if (!NOTIZ_REITER.includes(n.tab)) throw new Error('lab: invalid tab: ' + n.tab);
  // Wann eine Notiz entstand, sagt die Uhr des Servers. Aus dem Rumpf der
  // Anfrage liess sich jedes Datum setzen, auch eins, das keins ist.
  const info = db
    .prepare('INSERT INTO project_notes(tab,body,created) VALUES(?,?,?)')
    .run(n.tab, n.body, new Date().toISOString());
  incrementDataVersion(db);
  return info.lastInsertRowid;
}

function updateProjectNote(db, id, f) {
  if (f.body === undefined) return false;
  if (!f.body) throw new Error('lab: body is required');
  const zeile = db.prepare('SELECT body FROM project_notes WHERE id=?').get(id);
  // Derselbe Text ist keine Aenderung und macht die Notiz nicht "geaendert".
  if (!zeile || zeile.body === f.body) return false;
  db.prepare('UPDATE project_notes SET body=?, updated=? WHERE id=?').run(f.body, new Date().toISOString(), id);
  incrementDataVersion(db);
  return true;
}

// Eine Notiz darf weg. Sie ist kein Laborbucheintrag, sondern ein Zettel, und
// ein Zettel, den man nicht wegwerfen kann, sammelt sich zu dem an, was dieser
// Reiter gerade loswerden soll.
function deleteProjectNote(db, id) {
  const info = db.prepare('DELETE FROM project_notes WHERE id=?').run(id);
  if (info.changes) incrementDataVersion(db);
  return info.changes > 0;
}

// ── Vorhaben-Texte ──────────────────────────────────────────
//
// Forschung, Produkte und Bau sind Unterlagen, keine Oberflaeche. Ihr Wortlaut
// steht deshalb hier und nicht im Quelltext: den Code liest jeder, der das
// Repository sieht, die Unterlagen gehoeren dem Betrieb. Der Code kennt nur die
// Form, die renderProjekte() zeichnen kann; dieselben drei Reiter wie die Notizen.
//
// Ersetzt wird ein Reiter im Ganzen. Gepflegt wird die Unterlage ausserhalb des
// Trackers, und der Import bringt ihren Stand. Geprueft wird die Form genau so
// weit, wie der Zeichner sie anfasst: eine Datei, die nicht passt, wird hier
// abgewiesen, statt auf dem Telefon als leere Seite anzukommen.
const DOC_MAX_ZEICHEN = 1000000;

function _docFehler(wo, was) {
  return new Error('project doc: ' + wo + ' ' + was);
}
function _docObjekt(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}
function _docText(x, wo, pflicht) {
  if (x === undefined && !pflicht) return;
  if (typeof x !== 'string') throw _docFehler(wo, 'must be text');
}
function _docTextListe(x, wo) {
  if (!Array.isArray(x) || !x.every((s) => typeof s === 'string')) throw _docFehler(wo, 'must be a list of texts');
}
function _docListe(x, wo, jeEintrag) {
  if (!Array.isArray(x)) throw _docFehler(wo, 'must be a list');
  x.forEach((e, i) => jeEintrag(e, wo + '[' + i + ']'));
}
function _docZeile(r, wo) {
  if (!Array.isArray(r)) throw _docFehler(wo, 'must be a row');
}

// Die Bausteine, die pjItem() kennt, in seiner Reihenfolge. Was ein Baustein
// sonst noch traegt, laesst der Zeichner liegen, und die Pruefung auch.
function _docBaustein(it, wo) {
  if (!_docObjekt(it)) throw _docFehler(wo, 'must be an object');
  _docText(it.t, wo + '.t');
  _docText(it.p, wo + '.p');
  if (it.ul !== undefined) _docTextListe(it.ul, wo + '.ul');
  if (it.ol !== undefined) _docTextListe(it.ol, wo + '.ol');
  _docText(it.note, wo + '.note');
  if (it.table !== undefined) {
    if (!_docObjekt(it.table)) throw _docFehler(wo + '.table', 'must be an object');
    _docTextListe(it.table.head, wo + '.table.head');
    _docListe(it.table.rows, wo + '.table.rows', _docZeile);
  }
  if (it.cards !== undefined) {
    _docListe(it.cards, wo + '.cards', (c, w) => {
      if (!_docObjekt(c)) throw _docFehler(w, 'must be an object');
      if (c.rows !== undefined) _docListe(c.rows, w + '.rows', _docZeile);
    });
  }
  if (it.steps !== undefined) {
    _docListe(it.steps, wo + '.steps', (s, w) => {
      if (!_docObjekt(s)) throw _docFehler(w, 'must be an object');
    });
  }
  if (it.tasks !== undefined) _docTextListe(it.tasks, wo + '.tasks');
  if (it.plan !== undefined) {
    if (!_docObjekt(it.plan)) throw _docFehler(wo + '.plan', 'must be an object');
    _docText(it.plan.key, wo + '.plan.key', true);
    // Der Schluessel ist ein Bezeichner, kein Text: er steht in id- und
    // for-Attributen und benennt die Haken im Browser. Ein Anfuehrungszeichen
    // darin war der Weg aus dem Attribut heraus.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(it.plan.key)) {
      throw _docFehler(wo + '.plan.key', 'must be 1 to 64 letters, digits, - or _');
    }
    _docListe(it.plan.items, wo + '.plan.items', _docZeile);
  }
  if (it.copy !== undefined) {
    if (!_docObjekt(it.copy)) throw _docFehler(wo + '.copy', 'must be an object');
    _docText(it.copy.text, wo + '.copy.text', true);
  }
}

function checkProjectDoc(doc, tab) {
  if (!_docObjekt(doc)) throw _docFehler(tab, 'must be an object');
  if (JSON.stringify(doc).length > DOC_MAX_ZEICHEN) throw _docFehler(tab, 'is too long');
  _docText(doc.title, tab + '.title', true);
  _docText(doc.meta, tab + '.meta');
  _docText(doc.lead, tab + '.lead');
  _docListe(doc.sections, tab + '.sections', (s, w) => {
    if (!_docObjekt(s)) throw _docFehler(w, 'must be an object');
    _docText(s.t, w + '.t', true);
    _docListe(s.items, w + '.items', _docBaustein);
  });
}

function getProjectDocs(db) {
  const docs = {};
  for (const r of db.prepare('SELECT tab, doc FROM project_docs').all()) {
    if (!NOTIZ_REITER.includes(r.tab)) continue;
    try {
      docs[r.tab] = JSON.parse(r.doc);
    } catch (e) {
      // Geschrieben wird nur, was die Pruefung passiert hat. Eine kaputte Zeile
      // waere ein Eingriff von aussen; der Reiter bleibt dann leer statt die
      // ganze Seite mitzunehmen.
    }
  }
  return docs;
}

// Wann zuletzt ein Reiter ersetzt wurde. /api/data traegt nur diese Marke, nicht
// die Texte: die sind lang, und /api/data laeuft bei jedem Sync.
function getProjectDocsStamp(db) {
  const r = db.prepare('SELECT MAX(updated) AS m FROM project_docs').get();
  return (r && r.m) || '';
}

// Nimmt ein Objekt mit einem oder mehreren Reitern, so wie die gepflegte Datei
// aussieht. Erst wird alles geprueft, dann alles geschrieben: ein Import, der
// beim dritten Reiter scheitert, hat auch die ersten beiden nicht angefasst.
function setProjectDocs(db, docs, userId) {
  if (!_docObjekt(docs) || !Object.keys(docs).length) {
    throw new Error('project doc: expected an object with research, products or build');
  }
  const reiter = Object.keys(docs);
  for (const tab of reiter) {
    if (!NOTIZ_REITER.includes(tab)) throw new Error('project doc: unknown tab ' + tab);
    checkProjectDoc(docs[tab], tab);
  }
  const jetzt = new Date().toISOString();
  const stmt = db.prepare(
    'INSERT INTO project_docs(tab,doc,updated,updated_by) VALUES(?,?,?,?) ' +
      'ON CONFLICT(tab) DO UPDATE SET doc=excluded.doc, updated=excluded.updated, updated_by=excluded.updated_by'
  );
  db.exec('BEGIN');
  try {
    for (const tab of reiter) stmt.run(tab, JSON.stringify(docs[tab]), jetzt, userId || null);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  incrementDataVersion(db);
  return reiter;
}

function listSuppliers(db) {
  return db.prepare('SELECT * FROM suppliers ORDER BY mat, name').all();
}

function upsertSupplier(db, s) {
  if (!s.mat || !s.name) throw new Error('mat and name are required');
  if (!VALID_MATS.includes(s.mat)) throw new Error('invalid material: ' + s.mat);
  if (s.id) {
    db.prepare('UPDATE suppliers SET mat=?,name=?,url=?,phone=?,notes=? WHERE id=?').run(
      s.mat,
      s.name,
      s.url || null,
      s.phone || null,
      s.notes || null,
      s.id
    );
    incrementDataVersion(db);
    return s.id;
  }
  const info = db
    .prepare('INSERT INTO suppliers(mat,name,url,phone,notes) VALUES(?,?,?,?,?)')
    .run(s.mat, s.name, s.url || null, s.phone || null, s.notes || null);
  incrementDataVersion(db);
  return Number(info.lastInsertRowid);
}

function deleteSupplier(db, id) {
  db.prepare('DELETE FROM suppliers WHERE id=?').run(id);
  incrementDataVersion(db);
}

// ── Pickup location CRUD ───────────────────────────────────
// Inactive ones are listed too. The editor has to grey out the entry a past
// event still points at rather than show that event as having no location.
function listPickupLocations(db) {
  return db.prepare('SELECT * FROM pickup_locations ORDER BY sort_order, name').all();
}

function getPickupLocation(db, id) {
  if (!id) return null;
  return db.prepare('SELECT * FROM pickup_locations WHERE id=?').get(id) || null;
}

function upsertPickupLocation(db, l) {
  const name = String(l.name || '').trim();
  if (!name) throw new Error('name is required');
  const address = String(l.address || '').trim() || null;
  const sortOrder = Number.isFinite(Number(l.sortOrder)) ? Math.trunc(Number(l.sortOrder)) : 0;
  const active = l.active === undefined || l.active === null ? 1 : l.active ? 1 : 0;
  if (l.id) {
    db.prepare('UPDATE pickup_locations SET name=?,address=?,sort_order=?,active=? WHERE id=?').run(
      name,
      address,
      sortOrder,
      active,
      l.id
    );
    incrementDataVersion(db);
    return l.id;
  }
  const info = db
    .prepare('INSERT INTO pickup_locations(name,address,sort_order,active) VALUES(?,?,?,?)')
    .run(name, address, sortOrder, active);
  incrementDataVersion(db);
  return Number(info.lastInsertRowid);
}

/**
 * Retire a location. Deliberately not a DELETE: events still point at it, and
 * the ON DELETE SET NULL that would keep the database consistent would do it by
 * blanking the place on appointments that already happened there.
 */
function deactivatePickupLocation(db, id) {
  db.prepare('UPDATE pickup_locations SET active=0 WHERE id=?').run(id);
  incrementDataVersion(db);
}

// ── Calendar Event CRUD ─────────────────────────────────────
function serializeTeamAssignees(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(Array.isArray(v) ? v : []);
  } catch {
    return null;
  }
}
function parseTeamAssignees(v) {
  if (!v) return [];
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

function serializeExceptionDates(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v || null;
  if (!Array.isArray(v)) return null;
  const clean = [...new Set(v.map((d) => String(d || '').trim()).filter(Boolean))];
  return clean.length ? clean.join(',') : null;
}
function parseExceptionDates(v) {
  if (!v) return [];
  return String(v)
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
}

/** '' / 0 / rubbish → null. A dropdown left on "no location" sends the empty string. */
function normalizeLocationId(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

/**
 * '' → null (uncapped), a number → itself, rubbish → null.
 *
 * ⚠️ 0 is kept, and is not the same answer as null: it means the window exists
 * but takes no bookings. `|| null` would have collapsed the two.
 */
function normalizePickupCapacity(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.trunc(n), 9999);
}

function insertCalendarEvent(db, ev, assigneeIds) {
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO calendar_events(id, title, description, start_date, end_date, all_day,
      start_time, end_time, category, color, caldav_uid, caldav_synced, created,
      recurrence, recurrence_until, team_assignees, exception_dates, location_id, pickup_capacity)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      ev.id,
      ev.title,
      ev.description || null,
      ev.startDate,
      ev.endDate || null,
      ev.allDay ? 1 : 0,
      ev.startTime || null,
      ev.endTime || null,
      ev.category || 'custom',
      ev.color || null,
      ev.caldavUid || null,
      ev.caldavSynced || null,
      ev.created || new Date().toISOString(),
      ev.recurrence || null,
      ev.recurrenceUntil || null,
      serializeTeamAssignees(ev.teamAssignees),
      serializeExceptionDates(ev.exceptionDates),
      normalizeLocationId(ev.locationId),
      normalizePickupCapacity(ev.pickupCapacity)
    );
    if (assigneeIds && assigneeIds.length) {
      const ins = db.prepare('INSERT INTO calendar_event_assignees(event_id, user_id) VALUES(?, ?)');
      for (const uid of assigneeIds) ins.run(ev.id, uid);
    }
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function updateCalendarEvent(db, id, fields) {
  const allowed = [
    'title',
    'description',
    'start_date',
    'end_date',
    'all_day',
    'start_time',
    'end_time',
    'category',
    'color',
    'caldav_uid',
    'caldav_synced',
    'recurrence',
    'recurrence_until',
    'team_assignees',
    'exception_dates',
    'location_id',
    'pickup_capacity'
  ];
  const map = {
    startDate: 'start_date',
    endDate: 'end_date',
    allDay: 'all_day',
    startTime: 'start_time',
    endTime: 'end_time',
    caldavUid: 'caldav_uid',
    caldavSynced: 'caldav_synced',
    recurrenceUntil: 'recurrence_until',
    teamAssignees: 'team_assignees',
    exceptionDates: 'exception_dates',
    locationId: 'location_id',
    pickupCapacity: 'pickup_capacity'
  };
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    const col = map[k] || k;
    if (!allowed.includes(col)) continue;
    sets.push(col + '=?');
    if (col === 'all_day') vals.push(v ? 1 : 0);
    else if (col === 'team_assignees') vals.push(serializeTeamAssignees(v));
    else if (col === 'exception_dates') vals.push(serializeExceptionDates(v));
    else if (col === 'location_id') vals.push(normalizeLocationId(v));
    else if (col === 'pickup_capacity') vals.push(normalizePickupCapacity(v));
    else vals.push(v ?? null);
  }
  if (!sets.length) return;
  // I-15: bump SEQUENCE on any meaningful update so CalDAV clients see the
  // change. Skip pure caldav_synced / caldav_uid bookkeeping fields.
  const meaningful = sets.some((s) => !s.startsWith('caldav_synced') && !s.startsWith('caldav_uid'));
  const sql =
    'UPDATE calendar_events SET ' + sets.join(',') + (meaningful ? ', sequence=sequence+1' : '') + ' WHERE id=?';
  vals.push(id);
  db.prepare(sql).run(...vals);
  incrementDataVersion(db);
}

function addCalendarEventException(db, id, dateStr) {
  const row = db.prepare('SELECT exception_dates FROM calendar_events WHERE id=?').get(id);
  if (!row) return false;
  const current = parseExceptionDates(row.exception_dates);
  if (current.includes(dateStr)) return true;
  current.push(dateStr);
  // I-15: adding an EXDATE is a calendar-visible change; bump SEQUENCE.
  db.prepare('UPDATE calendar_events SET exception_dates=?, sequence=sequence+1 WHERE id=?').run(
    serializeExceptionDates(current),
    id
  );
  incrementDataVersion(db);
  return true;
}

function getCalendarEventById(db, id) {
  return db.prepare('SELECT * FROM calendar_events WHERE id=?').get(id) || null;
}

function deleteCalendarEvent(db, id) {
  db.prepare('DELETE FROM calendar_events WHERE id=?').run(id);
  incrementDataVersion(db);
}

function readCalendarEventByCaldavUid(db, caldavUid) {
  const r = db.prepare('SELECT * FROM calendar_events WHERE caldav_uid = ?').get(caldavUid);
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    startDate: r.start_date,
    endDate: r.end_date,
    allDay: r.all_day === 1,
    startTime: r.start_time,
    endTime: r.end_time,
    category: r.category,
    color: r.color,
    caldavUid: r.caldav_uid,
    caldavSynced: r.caldav_synced,
    created: r.created,
    recurrence: r.recurrence || null,
    recurrenceUntil: r.recurrence_until || null,
    teamAssignees: parseTeamAssignees(r.team_assignees),
    exceptionDates: parseExceptionDates(r.exception_dates)
  };
}

function setCalendarEventAssignees(db, eventId, userIds) {
  db.prepare('DELETE FROM calendar_event_assignees WHERE event_id=?').run(eventId);
  const ins = db.prepare('INSERT INTO calendar_event_assignees(event_id, user_id) VALUES(?, ?)');
  for (const uid of userIds) ins.run(eventId, uid);
  incrementDataVersion(db);
}

function getCalendarEventAssignees(db, eventId) {
  return db
    .prepare('SELECT user_id FROM calendar_event_assignees WHERE event_id = ?')
    .all(eventId)
    .map((r) => r.user_id);
}

function getAllCalendarEventAssignees(db) {
  const rows = db
    .prepare(
      `
    SELECT cea.event_id, cea.user_id, u.username
    FROM calendar_event_assignees cea
    JOIN users u ON u.id = cea.user_id
    ORDER BY cea.event_id, u.username
  `
    )
    .all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.event_id)) map.set(r.event_id, []);
    map.get(r.event_id).push({ userId: r.user_id, username: r.username });
  }
  return map;
}

// -- Zones & Racks --
function insertZone(db, z) {
  if (db.prepare('SELECT 1 FROM zones WHERE id=?').get(z.id)) throw new Error('Zone already exists: ' + z.id);
  if (z.racks && z.racks.length) {
    const existing = db
      .prepare('SELECT id FROM racks WHERE id IN (' + z.racks.map(() => '?').join(',') + ')')
      .all(...z.racks);
    if (existing.length) throw new Error('Rack already exists: ' + existing.map((r) => r.id).join(', '));
  }
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO zones(id,name,role,color,sort_order,max_capacity,created) VALUES(?,?,?,?,?,?,?)').run(
      z.id,
      z.name,
      z.role,
      z.color,
      z.sortOrder || 0,
      z.maxCapacity || null,
      z.created || new Date().toISOString()
    );
    if (z.racks && z.racks.length) {
      const ins = db.prepare('INSERT INTO racks(id,zone_id,sort_order,created) VALUES(?,?,?,?)');
      z.racks.forEach((rId, i) => ins.run(rId, z.id, i + 1, z.created || new Date().toISOString()));
      assignBarcodes(db, 'rack', z.racks);
    }
    assignBarcode(db, 'zone', z.id);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function zoneBagCount(db, zoneId) {
  // Get all rack ids for this zone
  const rackIds = db
    .prepare('SELECT id FROM racks WHERE zone_id=?')
    .all(zoneId)
    .map((r) => r.id);
  const allLocs = [zoneId, ...rackIds];
  // Replay scan_log to count bags currently in this zone. A bag on a shelf sits
  // at "<rack>:<level>" (v122), so a location counts by the part before the colon.
  const placeholders = allLocs.map(() => '?').join(',');
  const shelfLike = rackIds.map(() => `"to" LIKE ? OR "from" LIKE ?`).join(' OR ');
  const rows = db
    .prepare(
      `SELECT bag, action, "from", "to" FROM scan_log WHERE bag IS NOT NULL AND ("to" IN (${placeholders}) OR "from" IN (${placeholders})${shelfLike ? ' OR ' + shelfLike : ''}) ORDER BY id`
    )
    .all(...allLocs, ...allLocs, ...rackIds.flatMap((r) => [r + ':%', r + ':%']));
  const bags = new Set();
  for (const r of rows) {
    const toInZone = allLocs.includes(locationBase(r.to));
    const fromInZone = allLocs.includes(locationBase(r.from));
    if ((r.action === 'ADD' || r.action === 'MOVE' || r.action === 'MOVE_BATCH') && toInZone) bags.add(r.bag);
    // A rack-to-rack move within the zone has from & to both in-set — a no-op, so only depart when to is outside.
    if ((r.action === 'MOVE' || r.action === 'MOVE_BATCH' || r.action === 'REMOVE') && fromInZone && !toInZone)
      bags.delete(r.bag);
  }
  return bags.size;
}

function deleteZone(db, id) {
  const count = zoneBagCount(db, id);
  if (count > 0) throw new Error('Zone has ' + count + ' bags — remove them first');
  db.prepare('DELETE FROM zones WHERE id=?').run(id);
  incrementDataVersion(db);
}

function reorderZones(db, order) {
  if (!Array.isArray(order)) throw new Error('order must be an array');
  const existing = new Set(
    db
      .prepare('SELECT id FROM zones')
      .all()
      .map((r) => r.id)
  );
  for (const id of order) {
    if (!existing.has(id)) throw new Error('Unknown zone: ' + id);
  }
  db.exec('BEGIN');
  try {
    const upd = db.prepare('UPDATE zones SET sort_order=? WHERE id=?');
    order.forEach((id, i) => upd.run(i + 1, id));
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function insertRack(db, r) {
  db.prepare('INSERT INTO racks(id,zone_id,sort_order,created) VALUES(?,?,?,?)').run(
    r.id,
    r.zoneId,
    r.sortOrder || 0,
    r.created || new Date().toISOString()
  );
  assignBarcode(db, 'rack', r.id);
  incrementDataVersion(db);
}

function rackBagCount(db, rackId) {
  // The rack itself and every shelf on it ("<rack>:<level>", v122).
  const rows = db
    .prepare(
      'SELECT bag, action, "from", "to" FROM scan_log WHERE bag IS NOT NULL AND ("to"=? OR "from"=? OR "to" LIKE ? OR "from" LIKE ?) ORDER BY id'
    )
    .all(rackId, rackId, rackId + ':%', rackId + ':%');
  const bags = new Set();
  for (const r of rows) {
    const toHere = locationBase(r.to) === rackId;
    const fromHere = locationBase(r.from) === rackId;
    if ((r.action === 'ADD' || r.action === 'MOVE' || r.action === 'MOVE_BATCH') && toHere) bags.add(r.bag);
    // A move from one shelf of this rack to another stays on the rack.
    if ((r.action === 'MOVE' || r.action === 'MOVE_BATCH' || r.action === 'REMOVE') && fromHere && !toHere)
      bags.delete(r.bag);
  }
  return bags.size;
}

function deleteRack(db, id) {
  if (!db.prepare('SELECT 1 FROM racks WHERE id=?').get(id)) throw new Error('Rack not found: ' + id);
  const count = rackBagCount(db, id);
  if (count > 0) throw new Error('Rack has ' + count + ' bags — remove them first');
  db.prepare('DELETE FROM racks WHERE id=?').run(id);
  incrementDataVersion(db);
}

function zoneExists(db, id) {
  return !!db.prepare('SELECT 1 FROM zones WHERE id=?').get(id);
}

function renameZoneName(db, id, newName) {
  if (!newName || !newName.trim()) throw new Error('Zone name cannot be empty');
  if (newName.length > 50) throw new Error('Zone name too long (max 50 chars)');
  const z = db.prepare('SELECT id FROM zones WHERE id=?').get(id);
  if (!z) throw new Error('Zone not found: ' + id);
  db.prepare('UPDATE zones SET name=? WHERE id=?').run(newName.trim(), id);
  incrementDataVersion(db);
}

// Capacity was write-once at zone creation; this lets it be corrected later, once
// the real limit of a tent is known. null clears the limit. Stored as NULL rather
// than 0 so "no limit" and "holds nothing" stay distinguishable — every reader
// tests truthiness on max_capacity.
function setZoneCapacity(db, id, cap) {
  const z = db.prepare('SELECT id FROM zones WHERE id=?').get(id);
  if (!z) throw new Error('Zone not found: ' + id);
  let v = null;
  if (cap !== null && cap !== undefined && cap !== '') {
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 0) throw new Error('Capacity must be a whole number of 0 or more');
    if (n > 1000000) throw new Error('Capacity is implausibly large');
    v = n === 0 ? null : n;
  }
  db.prepare('UPDATE zones SET max_capacity=? WHERE id=?').run(v, id);
  incrementDataVersion(db);
  return v;
}

// -- Regalbretter (v122) --
// Ein Regal hat `levels` Bretter und traegt eine Art (strain_id). Ein Beutel
// steht auf einem Brett, wenn sein letzter Platz "<Regal>:<Ebene>" ist; steht er
// auf dem Regal oder in der Zone ohne Ebene, steht er auf keinem Brett. Jedes
// Brett hat eine Etikett-Nummer (Typ "brett"), die bleibt, auch wenn das Brett
// wieder wegfaellt: ein gedrucktes Etikett darf nie einem anderen Ding gehoeren.
//
// Bewegt wird ueber /api/scan-log wie jeder Umzug; hier stehen nur die Dinge,
// die kein Umzug sind: wie viele Bretter, "Noch da", und was die App nach der
// Hoechstzeit einer Art selbst ausbucht.
const BRETT_CONFIRM_DAYS = 14; // "Noch da" schiebt die Grenze so lange auf
// Inkubation und Körnerbrut: so lange nach seiner Grenze bucht die App einen
// Beutel aus, ohne zu fragen. Ein langsamer Beutel bleibt oft zwei Wochen länger
// stehen; vier Wochen lassen ihm das. Vorher fragte ein Montags-Check jede
// Woche "Noch da?" und buchte eine Woche später aus: eine Liste, die niemand
// abarbeitet, und ein Beutel war nach ein bis zwei Wochen weg.
const BRETT_NACHFRIST_DAYS = 28;
// Der Wochentag (1 = Montag), an dem "Was ansteht" zeigt, was nur knapp ist
// (checkSpalte in app.js), und an dem die Woche einer Ausbuchung im Fruchtzelt
// beginnt (listAutoBookouts).
const BRETT_CHECK_DAY = 1;
const DAY_MS = 86400000;
const BRETT_MAX_LEVELS = 20;

function brettId(rackId, level) {
  return rackId + ':' + level;
}

// Der erste Check-Tag um 0 Uhr Ortszeit, der nicht vor `ms` liegt. Ortszeit, weil
// die Woche des Hofs dort beginnt; in Kalendertagen und nicht in festen 24
// Stunden, damit die Zeitumstellung den Montag nicht auf Sonntag 23 Uhr schiebt.
// Jeder Tag wird aus Jahr, Monat und Tag neu gebaut: wo die Uhr um Mitternacht
// springt und es 0 Uhr nicht gibt, ist das der erste Augenblick des Tages, und
// eine Woche später wieder 0 Uhr. app.js rechnet mit denselben Funktionen; die
// Telefone nehmen aber die Tage, die der Server schickt (brettFragen).
function brettCheckAb(ms, tag = BRETT_CHECK_DAY) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = d.getMonth();
  let t = d.getDate();
  if (new Date(y, m, t).getTime() < ms) t += 1;
  return new Date(y, m, t + ((tag - new Date(y, m, t).getDay() + 7) % 7)).getTime();
}
// Der Tag eine Woche später um 0 Uhr; `ms` ist ein Check-Tag.
function brettWocheSpaeter(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getTime();
}
// Der Check-Tag um 0 Uhr, an dem die Woche von `ms` begann (am Check-Tag selbst
// derselbe Tag).
function brettWochenAnfang(ms, tag = BRETT_CHECK_DAY) {
  const c = brettCheckAb(ms, tag);
  if (c === ms) return c;
  const d = new Date(c);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7).getTime();
}
// Where every bag stands now: the latest ADD/MOVE/MOVE_BATCH with a place,
// with that row's time and reason. A REMOVE takes the bag out. The same replay
// as getBagZoneMap, but keeping the exact place (shelf), not only the zone.
// gruppeVon (optional): ort → eine Gruppe von Räumen ("inc" für Inkubation und
// Körnerbrut). Dann trägt jeder Eintrag `seit`: wann der Beutel zuletzt in diese
// Gruppe kam. Ein Umzug innerhalb der Gruppe (Raum → Fach, Fach → Fach) lässt
// `seit` stehen; ein REMOVE oder ein Platz anderswo fängt neu an.
function _bagPlaces(db, gruppeVon) {
  const map = new Map();
  const rows = db.prepare(
    'SELECT id, time, action, batch, bag, "to", reason FROM scan_log WHERE bag IS NOT NULL ORDER BY id'
  );
  for (const e of rows.iterate()) {
    if (e.action === 'REMOVE') map.delete(e.bag);
    else if ((e.action === 'ADD' || e.action === 'MOVE' || e.action === 'MOVE_BATCH') && e.to) {
      const vorher = map.get(e.bag);
      const gruppe = gruppeVon ? gruppeVon(e.to) : null;
      const seit = vorher && gruppe && vorher.gruppe === gruppe ? vorher.seit : e.time;
      map.set(e.bag, {
        id: e.id,
        loc: e.to,
        time: e.time,
        reason: e.reason || null,
        batch: e.batch || null,
        gruppe,
        seit
      });
    }
  }
  return map;
}

function setRackShelves(db, rackId, { levels, strainId } = {}) {
  const rack = db.prepare('SELECT id, levels, strain_id FROM racks WHERE id = ?').get(rackId);
  if (!rack) throw new Error('Dieses Regal gibt es nicht mehr. Lade die Seite neu.');
  let n = rack.levels || 0;
  if (levels !== undefined) {
    n = Number(levels);
    if (!Number.isInteger(n) || n < 0 || n > BRETT_MAX_LEVELS) {
      throw new Error('Fächer: eine ganze Zahl von 0 bis ' + BRETT_MAX_LEVELS + '.');
    }
    if (n < (rack.levels || 0)) {
      // Ein Brett mit Beuteln darauf faellt nicht weg: die Beutel stuenden sonst
      // auf einem Brett, das es nicht gibt.
      const belegt = new Map();
      for (const at of _bagPlaces(db).values()) {
        const s = shelfOfLocation(at.loc);
        if (s && s.rackId === rackId && s.level > n) belegt.set(s.level, (belegt.get(s.level) || 0) + 1);
      }
      if (belegt.size) {
        const [ebene, zahl] = [...belegt].sort((a, b) => a[0] - b[0])[0];
        throw new Error('In Fach ' + ebene + ' stehen noch ' + zahl + ' Beutel. Zieh sie erst um oder buch sie aus.');
      }
    }
  }
  let sid = rack.strain_id == null ? null : rack.strain_id;
  if (strainId !== undefined) {
    sid = strainId === null || strainId === '' ? null : Number(strainId);
    if (sid !== null && !db.prepare('SELECT 1 FROM mushroom_strains WHERE id = ?').get(sid)) {
      throw new Error('Diese Art gibt es nicht. Lade die Seite neu.');
    }
  }
  return withSavepoint(db, 'regalbretter', () => {
    db.prepare('UPDATE racks SET levels = ?, strain_id = ? WHERE id = ?').run(n, sid, rackId);
    if (n > 0) {
      assignBarcodes(
        db,
        'brett',
        Array.from({ length: n }, (_, i) => brettId(rackId, i + 1))
      );
    }
    incrementDataVersion(db);
    return { levels: n, strainId: sid };
  });
}

// When each placed bag runs past the time its Sorte allows (limitAt), and when
// the app books it out by itself (outAt). The client computes the same
// (brettFristVon in app.js) to mark a bag "Noch da?" on its shelf; both follow
// these rules:
// - In a fruiting zone: tent_max_days after the bag came in. A "Noch da" given
//   after it came in counts BRETT_CONFIRM_DAYS from then instead. Booked out
//   when that time is reached.
// - In an incubation or spawn zone: inc_max_days (blocks) or grain_max_days
//   (grain spawn) after the batch was made; a "Noch da" moves that to at least
//   BRETT_CONFIRM_DAYS after it was given. Booked out BRETT_NACHFRIST_DAYS
//   after the limit, without asking — and never sooner than that after the
//   limit was set, or after the bag came into incubation or spawn (a bag put
//   back or moved in has been seen, and is not booked out the moment it
//   arrives), so entering a limit never empties a room.
// Contaminated bags, and Sorten without a limit, have no time. The times are
// absolute (ms), so the caller compares them with whatever "now" it has.
function brettFristen(db) {
  const roleOf = new Map(
    db
      .prepare('SELECT id, role FROM zones')
      .all()
      .map((z) => [z.id, z.role])
  );
  const rackZone = new Map(
    db
      .prepare('SELECT id, zone_id FROM racks')
      .all()
      .map((r) => [r.id, r.zone_id])
  );
  const strains = new Map(
    db
      .prepare('SELECT * FROM mushroom_strains')
      .all()
      .map((s) => [s.id, s])
  );
  const confirmed = new Map(
    db
      .prepare('SELECT bag_id, confirmed_at FROM bag_still_there')
      .all()
      .map((r) => [r.bag_id, Date.parse(r.confirmed_at)])
  );
  const batchOf = new Map(
    db
      .prepare(
        'SELECT b.bag_id, ba.batch_id, ba.batch_type, ba.strain_id, ba.created, ba.species, ba.strain FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id'
      )
      .all()
      .map((r) => [r.bag_id, r])
  );
  const rolleVon = (loc) => {
    const base = locationBase(loc);
    return roleOf.get(roleOf.has(base) ? base : rackZone.get(base));
  };
  const gruppeVon = (loc) => {
    const r = rolleVon(loc);
    return r === 'incubation' || r === 'spawn' ? 'inc' : r || null;
  };
  const out = [];
  for (const [bag, at] of _bagPlaces(db, gruppeVon)) {
    const role = rolleVon(at.loc);
    const b = batchOf.get(bag);
    const s = b && strains.get(b.strain_id);
    if (!s) continue;
    // Eine Sorte, die wir gerade nicht anbauen (im_programm = 0), hat keine
    // Fristen: keine Frage "Noch da?", nichts wird von selbst ausgebucht.
    if (s.im_programm === 0) continue;
    const conf = confirmed.get(bag);
    let kind;
    let limitAt;
    let outAt;
    if (role === 'fruiting') {
      if (!(s.tent_max_days > 0)) continue;
      const since = Date.parse(at.time);
      kind = 'tent';
      limitAt = conf >= since ? conf + BRETT_CONFIRM_DAYS * DAY_MS : since + s.tent_max_days * DAY_MS;
      outAt = limitAt;
    } else if (role === 'incubation' || role === 'spawn') {
      const max = b.batch_type === 'grain' ? s.grain_max_days : s.inc_max_days;
      if (!(max > 0)) continue;
      kind = 'inc';
      limitAt = Date.parse(b.created) + max * DAY_MS;
      if (conf) limitAt = Math.max(limitAt, conf + BRETT_CONFIRM_DAYS * DAY_MS);
      const start = s.limits_set ? Date.parse(s.limits_set) : 0;
      const seit = at.seit ? Date.parse(at.seit) : 0;
      outAt = Math.max(limitAt, start, Number.isFinite(seit) ? seit : 0) + BRETT_NACHFRIST_DAYS * DAY_MS;
    } else continue;
    if (!Number.isFinite(limitAt) || !Number.isFinite(outAt)) continue;
    out.push({
      bag,
      batch: b.batch_id,
      loc: at.loc,
      kind,
      limitAt,
      outAt,
      species: b.species || null,
      strain: b.strain || null,
      strainId: b.strain_id
    });
  }
  return out;
}

// Eine Sorte wird wieder angeschaltet. Solange sie aus war, lief für ihre Beutel
// keine Frist (brettFristen überspringt sie), und ohne mehr buchte der nächste
// Lauf alles aus, was in der Zeit fällig wurde: in der Inkubation, was länger
// als die vier Wochen Nachfrist über der Grenze war, im Fruchtzelt sofort. Darum zählt das
// Anschalten wie ein "Noch da" für jeden Beutel der Sorte, dessen Frist schon
// vorbei ist oder in den nächsten zwei Wochen fällt: er bekommt die zwei Wochen,
// die ein "Noch da" gibt. Ein Beutel, der noch länger Zeit hat, behält seine
// Frist, damit das Anschalten sie nicht verkürzt (im Zelt ersetzt ein "Noch da"
// die Zeltzeit).
function _programmWiederAn(db, strainId, now) {
  const bis = now.getTime() + BRETT_CONFIRM_DAYS * DAY_MS;
  const bags = brettFristen(db)
    .filter((f) => f.strainId === strainId && f.limitAt < bis)
    .map((f) => f.bag);
  return confirmStillThere(db, bags, null, now);
}

// Books out every bag whose time is up (REMOVE, reason "auto") and notes it in
// auto_bookouts. Runs with the other periodic checks; a second run books
// nothing twice, because a booked-out bag has no place any more.
//
// Nobody is asked. A bag from incubation or spawn goes four weeks after its
// limit (brettFristen), and its row is closed at once ("silent"). A tent bag
// goes when its time is up; its row stays open until a week after the check
// day that follows, so counting the tent can take it back first (brettZaehle
// in app.js), and is then closed as "silent" too.
//
// Returns the bags booked out; `.geschlossen` (not enumerable) says how many
// open rows this run closed, so the caller knows the data changed even when
// nothing new was booked out.
function autoBookOuts(db, now = new Date()) {
  const nowIso = now.toISOString();
  const alt = db
    .prepare('SELECT scan_log_id, created FROM auto_bookouts WHERE resolved IS NULL')
    .all()
    .filter((a) => brettWocheSpaeter(brettCheckAb(Date.parse(a.created))) <= now.getTime());
  const faellig = brettFristen(db).filter((f) => f.outAt <= now.getTime());
  const ergebnis = (liste) => Object.defineProperty(liste, 'geschlossen', { value: alt.length });
  if (!faellig.length && !alt.length) return ergebnis([]);
  db.exec('BEGIN');
  try {
    const still = db.prepare(
      "UPDATE auto_bookouts SET resolved = 'silent', resolved_at = ? WHERE scan_log_id = ? AND resolved IS NULL"
    );
    for (const a of alt) still.run(nowIso, a.scan_log_id);
    const ids = faellig.length
      ? appendScanEntriesNoTxn(
          db,
          faellig.map((f) => ({
            time: nowIso,
            action: 'REMOVE',
            batch: f.batch,
            bag: f.bag,
            from: f.loc,
            to: null,
            species: f.species,
            strain: f.strain,
            reason: 'auto'
          })),
          null
        )
      : [];
    const ins = db.prepare(
      'INSERT OR IGNORE INTO auto_bookouts(scan_log_id, bag_id, loc, created, resolved, resolved_at) VALUES(?,?,?,?,?,?)'
    );
    faellig.forEach((f, i) => {
      const still = f.kind === 'inc';
      if (ids[i]) ins.run(ids[i], f.bag, f.loc, nowIso, still ? 'silent' : null, still ? nowIso : null);
    });
    incrementDataVersion(db);
    db.exec('COMMIT');
    return ergebnis(faellig.map((f, i) => ({ ...f, scanLogId: ids[i] || null })));
  } catch (e) {
    db.exec('ROLLBACK');
    invalidateBagZoneCache(db);
    throw e;
  }
}

// Was im Fruchtzelt von selbst ausgebucht wurde und noch offen ist: Zelt zählen
// holt das zuerst zurück. checkAt: der Montag danach; closeAt: eine Woche später
// schließt der Server die Zeile "silent". Beide rechnet der Server, damit
// Telefone in einer anderen Zeitzone denselben Montag nehmen.
function listAutoBookouts(db) {
  return db
    .prepare(
      `SELECT a.scan_log_id, a.bag_id, a.loc, a.created, s.batch
         FROM auto_bookouts a JOIN scan_log s ON s.id = a.scan_log_id
        WHERE a.resolved IS NULL
        ORDER BY a.scan_log_id`
    )
    .all()
    .map((r) => {
      const checkAt = brettCheckAb(Date.parse(r.created));
      return {
        id: r.scan_log_id,
        bag: r.bag_id,
        batch: r.batch || null,
        loc: r.loc,
        created: r.created,
        checkAt,
        closeAt: brettWocheSpaeter(checkAt)
      };
    });
}

// Für den Browser: je Beutel in Inkubation oder Körnerbrut, der über seiner Zeit
// ist oder es in der nächsten Woche wird, wann der Server ausbucht. Nur der
// Server weiß, seit wann der Beutel in der Inkubation steht; der Browser rechnet
// selbst nur, wenn ein Beutel hier fehlt (er kam nach dem letzten Abgleich über
// die Zeit).
function brettFragen(db, now = new Date()) {
  const bis = now.getTime() + 8 * DAY_MS;
  return brettFristen(db)
    .filter((f) => f.kind === 'inc' && f.limitAt <= bis)
    .map((f) => ({ bag: f.bag, outAt: f.outAt }));
}

// "Stimmt" (how = 'correct'): the bags stay out, the note goes. "Noch da"
// (how = 'still_there'): each bag comes back to the place it was booked out of
// (ADD, reason "still-there"), and counts BRETT_CONFIRM_DAYS from now. A bag
// that is back in the app by another way is only noted as done.
function resolveAutoBookouts(db, ids, how, userId, now = new Date()) {
  if (how !== 'correct' && how !== 'still_there') throw new Error('Unbekannte Antwort.');
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger);
  const nowIso = now.toISOString();
  const out = { resolved: 0, restored: 0 };
  if (!list.length) return out;
  db.exec('BEGIN');
  try {
    const get = db.prepare(
      'SELECT a.*, s.batch, s.species, s.strain FROM auto_bookouts a JOIN scan_log s ON s.id = a.scan_log_id WHERE a.scan_log_id = ? AND a.resolved IS NULL'
    );
    const last = db.prepare(
      "SELECT id FROM scan_log WHERE bag = ? AND action IN ('ADD','MOVE','MOVE_BATCH','REMOVE') ORDER BY id DESC LIMIT 1"
    );
    const done = db.prepare(
      'UPDATE auto_bookouts SET resolved = ?, resolved_at = ?, resolved_by = ? WHERE scan_log_id = ?'
    );
    const confirm = db.prepare(
      'INSERT INTO bag_still_there(bag_id, confirmed_at, user_id) VALUES(?,?,?) ON CONFLICT(bag_id) DO UPDATE SET confirmed_at = excluded.confirmed_at, user_id = excluded.user_id'
    );
    for (const id of list) {
      const a = get.get(id);
      if (!a) continue;
      let answer = how;
      if (how === 'still_there') {
        const l = last.get(a.bag_id);
        if (l && l.id === a.scan_log_id && a.loc) {
          appendScanEntriesNoTxn(
            db,
            [
              {
                time: nowIso,
                action: 'ADD',
                batch: a.batch,
                bag: a.bag_id,
                from: null,
                to: a.loc,
                species: a.species,
                strain: a.strain,
                reason: 'still-there'
              }
            ],
            userId
          );
          confirm.run(a.bag_id, nowIso, userId || null);
          out.restored++;
        } else answer = 'correct';
      }
      done.run(answer, nowIso, userId || null, id);
      out.resolved++;
    }
    if (out.resolved) incrementDataVersion(db);
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    invalidateBagZoneCache(db);
    throw e;
  }
}

// "Noch da" for bags that still stand where the app has them.
function confirmStillThere(db, bagIds, userId, now = new Date()) {
  const ids = [...new Set((Array.isArray(bagIds) ? bagIds : []).map((b) => String(b || '').trim()).filter(Boolean))];
  if (!ids.length) return 0;
  const known = new Set(
    db
      .prepare('SELECT bag_id FROM bags WHERE bag_id IN (' + ids.map(() => '?').join(',') + ')')
      .all(...ids)
      .map((r) => r.bag_id)
  );
  const nowIso = now.toISOString();
  const up = db.prepare(
    'INSERT INTO bag_still_there(bag_id, confirmed_at, user_id) VALUES(?,?,?) ON CONFLICT(bag_id) DO UPDATE SET confirmed_at = excluded.confirmed_at, user_id = excluded.user_id'
  );
  let n = 0;
  withSavepoint(db, 'nochda', () => {
    for (const id of ids) {
      if (!known.has(id)) continue;
      up.run(id, nowIso, userId || null);
      n++;
    }
    if (n) incrementDataVersion(db);
  });
  return n;
}

// bag -> confirmed_at for the confirmations that can still matter.
function listStillThere(db, now = new Date()) {
  const since = new Date(now.getTime() - 60 * DAY_MS).toISOString();
  const out = {};
  for (const r of db.prepare('SELECT bag_id, confirmed_at FROM bag_still_there WHERE confirmed_at >= ?').all(since)) {
    out[r.bag_id] = r.confirmed_at;
  }
  return out;
}

// The themes a weekday can carry. Kept here rather than in the client so the
// endpoint can reject a typo instead of storing a theme nothing renders.
// Nur, was sich planen UND zählen lässt.
//
// Fruchtung, Ernte und Labor standen hier, weil sie zählbar sind. Geplant hat
// sie nie jemand: sie folgen aus der Arbeit, statt sie vorzugeben — man zieht
// um, wenn durchwachsen ist, und erntet, wenn reif ist, nicht dienstags. Sechs
// Einträge, von denen zwei benutzt werden, machen aus einer Auswahl eine Suche.
//
// Alles andere, was regelmässig zu tun ist, ist jetzt eine eigene Aufgabe mit
// eigenem Namen und eigenem Takt (recurring_task) — das ist der Platz, an dem
// so etwas wachsen darf, ohne dass diese Liste mitwächst.
const WEEK_THEMES = ['substrate', 'grain', 'free'];

// Replaces the whole week in one transaction. A partial update would let a
// half-applied save leave two days claiming to be grain day, and the editor
// always submits all seven anyway. Omitting a weekday clears it.
function setWeekRhythm(db, map) {
  if (!map || typeof map !== 'object' || Array.isArray(map))
    throw new Error('Rhythm must be an object of weekday → theme');
  const rows = [];
  for (const k of Object.keys(map)) {
    const day = Number(k);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error('Not a weekday: ' + k);
    // A day is either a bare theme string (how this started) or an object
    // carrying the detail that turns it into a job. Both are accepted so an
    // older client, or the suggestion path, cannot fail against a newer server.
    const v = map[k];
    const entry = v && typeof v === 'object' && !Array.isArray(v) ? v : { theme: v };
    const theme = entry.theme;
    if (theme === null || theme === undefined || theme === '') continue;
    if (!WEEK_THEMES.includes(theme)) throw new Error('Unknown theme: ' + theme);

    let qty = null;
    if (entry.targetQty !== null && entry.targetQty !== undefined && entry.targetQty !== '') {
      const n = Number(entry.targetQty);
      if (!Number.isInteger(n) || n < 0) throw new Error('Target must be a whole number of 0 or more');
      if (n > 100000) throw new Error('Target is implausibly large');
      // 0 means "no target set", same as blank — every reader tests truthiness.
      qty = n === 0 ? null : n;
    }
    let strainId = null;
    if (entry.strainId !== null && entry.strainId !== undefined && entry.strainId !== '') {
      const n = Number(entry.strainId);
      if (!Number.isInteger(n) || n <= 0) throw new Error('Not a Sorte id: ' + entry.strainId);
      strainId = n;
    }
    const note = entry.note == null ? null : String(entry.note).trim().slice(0, 200) || null;
    rows.push([day, theme, qty, strainId, note]);
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM week_rhythm').run();
    const ins = db.prepare(
      'INSERT INTO week_rhythm(weekday, theme, target_qty, strain_id, note) VALUES(?, ?, ?, ?, ?)'
    );
    for (const r of rows) ins.run(r[0], r[1], r[2], r[3], r[4]);
    pruneMatchingExceptions(db, rows);
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return rows.length;
}

// Kuenftige Ausnahmen aufloesen, die der neuen Vorlage gleichen.
//
// setRhythmTarget() tut das schon fuer seinen eigenen Weg: dieselbe Zahl wie
// die Vorlage ist keine Ausnahme, sondern das Ende einer. Nur galt das bis
// hierher in eine Richtung. Hebt ein Admin die Vorlage auf genau die Zahl,
// auf der ein kuenftiger Montag als Ausnahme steht, bleibt diese Ausnahme
// liegen -- unsichtbar, denn sie zeigt dieselbe Zahl. Senkt jemand die Vorlage
// spaeter zurueck, steht dieser eine Montag weiter auf der hohen Zahl, und niemand kann
// sehen, warum. Genau der Zustand, den setRhythmTarget's Kommentar fuer
// beendet erklaert, nur durch die andere Tuer erreicht.
//
// Nur die Zukunft. Ein vergangener Tag ist die Aufnahme dessen, was verlangt
// war, und die darf eine heutige Vorlagenaenderung nicht umschreiben.
function pruneMatchingExceptions(db, rows) {
  const heute = _ymd(new Date());
  const weg = db.prepare('DELETE FROM rhythm_task WHERE date = ?');
  for (const [weekday, theme, qty] of rows) {
    if (!theme || theme === 'free' || qty == null) continue;
    for (const r of db
      .prepare('SELECT date, target_qty FROM rhythm_task WHERE weekday = ? AND date > ?')
      .all(weekday, heute)) {
      if (r.target_qty === qty) weg.run(r.date);
    }
  }
}
// Eine Menge an EINEM Wochentag aendern, ohne die uebrigen sechs anzufassen.
//
// Der Tagesdialog schrieb bisher die ganze Woche zurueck, zusammengesetzt aus
// dem, was dieser Browser zuletzt gesehen hatte. Aendert ein zweiter Admin in
// der Zwischenzeit den Donnerstag, macht das Speichern eines Montags diese
// Aenderung stillschweigend rueckgaengig -- ein verlorenes Update, ausgeloest
// von einem Fenster, das eine einzige Zahl zeigt. Wer einen Tag bearbeitet,
// soll einen Tag schreiben.
function setWeekRhythmDay(db, weekday, targetQty) {
  const day = Number(weekday);
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error('Not a weekday: ' + weekday);
  let qty = null;
  if (targetQty !== null && targetQty !== undefined && targetQty !== '') {
    const n = Number(targetQty);
    if (!Number.isInteger(n) || n < 0) throw new Error('Target must be a whole number of 0 or more');
    if (n > 100000) throw new Error('Target is implausibly large');
    qty = n === 0 ? null : n;
  }
  const row = db.prepare('SELECT theme FROM week_rhythm WHERE weekday = ?').get(day);
  if (!row || !row.theme || row.theme === 'free') throw new Error('No rhythm on weekday ' + day);
  db.prepare('UPDATE week_rhythm SET target_qty = ? WHERE weekday = ?').run(qty, day);
  pruneMatchingExceptions(db, [[day, row.theme, qty]]);
  incrementDataVersion(db);
  return qty;
}
// How far back a missed day is still chased. Two weeks is long enough that a
// holiday does not quietly erase the work, and short enough that switching the
// rhythm on does not immediately invent a month of debt.
const RHYTHM_LOOKBACK_DAYS = 14;
function _ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// Copy the template onto every past date it applied to, once. Idempotent: a date
// already snapshotted is left exactly as it was, which is what stops an edit to
// the template rewriting what last Monday was asked to do.
//
// Only dates up to and including today are materialised. A future day has not
// happened yet, so it can be read straight from the template and will be
// snapshotted when it arrives.
function ensureRhythmTasks(db, now) {
  const today = now ? new Date(now) : new Date();
  today.setHours(0, 0, 0, 0);
  const tpl = {};
  for (const r of db.prepare('SELECT weekday, theme, target_qty, strain_id, note FROM week_rhythm').all())
    tpl[r.weekday] = r;
  if (!Object.keys(tpl).length) return 0;
  const have = new Set(
    db
      .prepare('SELECT date FROM rhythm_task')
      .all()
      .map((r) => r.date)
  );
  const ins = db.prepare(
    'INSERT INTO rhythm_task(date, weekday, theme, target_qty, strain_id, note, done_qty, created) VALUES(?, ?, ?, ?, ?, ?, 0, ?)'
  );
  const stamp = new Date().toISOString();
  let made = 0;
  for (let back = RHYTHM_LOOKBACK_DAYS; back >= 0; back--) {
    // Back by calendar days, not by 864e5 ms. The spring change day has 23
    // hours, so stepping back from midnight in fixed milliseconds lands at 23:00
    // the day before: for two weeks after the change that Sunday never came up
    // and the window reached fifteen days back. See test/sommerzeit.test.js.
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
    const key = _ymd(d);
    if (have.has(key)) continue;
    const t = tpl[d.getDay()];
    // Nothing to track on a day with no theme, or a themed day with no target:
    // "Thursday is fruiting day" is not a countable job.
    if (!t || t.theme === 'free' || !t.target_qty) continue;
    ins.run(key, d.getDay(), t.theme, t.target_qty, t.strain_id, t.note, stamp);
    made++;
  }
  if (made) incrementDataVersion(db);
  return made;
}
// Record how many were actually made on a date. Absolute, not a delta, so a
// double-tap or a retried request cannot inflate the count.
// Change what ONE date is asking for, leaving the recurring rhythm alone. The
// template is the usual amount; a given week rarely matches it exactly, and
// editing the template to cover one busy Monday would quietly change every
// Monday after it too.
//
// Upserts, because a future date has no snapshot yet — "this Thursday we need
// more" has to be sayable before Thursday arrives. The row is seeded from the
// template so the Sorte, theme and note come along with it.
function setRhythmTarget(db, date, targetQty, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('Not a date: ' + date);
  let qty = null;
  if (targetQty !== null && targetQty !== undefined && targetQty !== '') {
    const n = Number(targetQty);
    if (!Number.isInteger(n) || n < 0) throw new Error('Target must be a whole number of 0 or more');
    if (n > 100000) throw new Error('Target is implausibly large');
    qty = n === 0 ? null : n;
  }
  const weekday = new Date(date + 'T00:00:00').getDay();
  const tpl =
    db.prepare('SELECT theme, target_qty, strain_id, note FROM week_rhythm WHERE weekday = ?').get(weekday) || {};
  const row = db.prepare('SELECT date FROM rhythm_task WHERE date = ?').get(date);
  const stamp = new Date().toISOString();

  // Dieselbe Zahl wie der Rhythmus ist keine Ausnahme, sondern das Ende einer.
  //
  // Sonst gab es keinen Weg zurück: wer einen Tag einmal im Kalender angefasst
  // hatte, hatte ihn für immer vom Rhythmus abgekoppelt, und zwar unsichtbar —
  // die Vorlage später zu ändern ging an diesem Tag wortlos vorbei. Genau das
  // "die beiden wissen nichts voneinander", das die Zahl an zwei Stellen
  // bearbeitbar macht.
  //
  // Nur für Tage, die noch nicht da waren. Ein vergangener Tag ist eine
  // Aufnahme dessen, was verlangt war; die darf keine Vorlagenänderung von
  // heute rückwirkend umschreiben.
  const heute = _ymd(now ? new Date(now) : new Date());
  if (date > heute && tpl.theme && tpl.theme !== 'free' && qty != null && (tpl.target_qty || null) === qty) {
    if (row) {
      db.prepare('DELETE FROM rhythm_task WHERE date = ?').run(date);
      incrementDataVersion(db);
    }
    return { targetQty: qty, followsRhythm: true };
  }

  if (row) {
    db.prepare('UPDATE rhythm_task SET target_qty = ?, updated = ? WHERE date = ?').run(qty, stamp, date);
  } else {
    // Seed from the weekday's template so the new row is a real job, not a bare
    // number floating on a date.
    if (!tpl.theme || tpl.theme === 'free') throw new Error('No rhythm on ' + date);
    db.prepare(
      'INSERT INTO rhythm_task(date, weekday, theme, target_qty, strain_id, note, done_qty, created) VALUES(?, ?, ?, ?, ?, ?, 0, ?)'
    ).run(date, weekday, tpl.theme, qty, tpl.strain_id, tpl.note, stamp);
  }
  incrementDataVersion(db);
  return { targetQty: qty, followsRhythm: false };
}
function listRhythmTasks(db) {
  return db
    .prepare('SELECT date, weekday, theme, target_qty, strain_id, note, done_qty FROM rhythm_task ORDER BY date')
    .all()
    .map((r) => ({
      date: r.date,
      weekday: r.weekday,
      theme: r.theme,
      targetQty: r.target_qty || null,
      strainId: r.strain_id || null,
      note: r.note || null,
      doneQty: r.done_qty || 0
    }));
}

// ─── Wiederkehrende Aufgaben der Anlage ─────────────────────────────────────
//
// Der Rhythmus zählt Produktion. Das hier ist alles andere, was regelmässig zu
// tun ist und keine Buchung hinterlässt: putzen, warten, prüfen. Selbst
// benannt, selbst getaktet, selbst abgehakt.

// Fällt die Aufgabe an diesem Tag?
//
// anchor ist ein Termin, everyWeeks der Takt. Alles andere folgt daraus: der
// Wochentag steckt im anchor, und ob ein Datum ein Termin ist, ist eine
// Division. Vor dem anchor fällt nichts an — eine Aufgabe, die heute angelegt
// wird, hat nicht rückwirkend seit Januar gefehlt.
//
// In UTC gerechnet, damit die Sommerzeit nicht aus sieben Tagen 6,96 macht.
// Monatlich: der Tag des Ankers in jedem Monat, im kuerzeren Monat sein letzter.
function _monatsTag(anchor, jahr, monat) {
  const tag = Number(anchor.slice(8, 10));
  const letzter = new Date(Date.UTC(jahr, monat + 1, 0)).getUTCDate();
  return Math.min(tag, letzter);
}
function recurringDueOn(anchor, everyWeeks, date, monthly) {
  if (!anchor || !date || date < anchor) return false;
  if (monthly) {
    const j = Number(date.slice(0, 4));
    const m = Number(date.slice(5, 7)) - 1;
    return Number(date.slice(8, 10)) === _monatsTag(anchor, j, m);
  }
  const n = Number(everyWeeks);
  if (!Number.isInteger(n) || n < 1) return false;
  const a = Date.parse(anchor + 'T00:00:00Z');
  const d = Date.parse(date + 'T00:00:00Z');
  if (isNaN(a) || isNaN(d)) return false;
  return Math.round((d - a) / 864e5) % (7 * n) === 0;
}

// Die Haken der letzten Wochen, nicht alle. Der Plan schaut sieben Tage vor und
// vierzehn zurück; was davor liegt, müsste die App bei jedem Laden mitschleppen,
// ohne es je anzusehen.
// Wie weit ein versaeumter Termin nachgetragen wird, und wie weit der
// Wochenstreifen nach vorn schaut. Beides gehoert hierher, weil hier auch die
// Termine berechnet werden -- der Browser bekommt sie fertig.
const RECURRING_ARREARS_DAYS = 14;
const RECURRING_AHEAD_DAYS = 6;

// Alle Termine einer Aufgabe in einem Zeitraum.
//
// In UTC gerechnet: eine Woche ist hier 7 x 864e5, und das stimmt nur, solange
// keine Zeitzone dazwischenfunkt. Ende Maerz hat eine Ortszeitwoche 167
// Stunden, Ende Oktober 169.
function recurringDueBetween(anchor, everyWeeks, von, bis, monthly) {
  const out = [];
  if (monthly) {
    if (!anchor || !von || !bis) return out;
    let j = Number(von.slice(0, 4));
    let m = Number(von.slice(5, 7)) - 1;
    for (let i = 0; i < 24; i++) {
      const d =
        String(j) + '-' + String(m + 1).padStart(2, '0') + '-' + String(_monatsTag(anchor, j, m)).padStart(2, '0');
      if (d > bis) break;
      if (d >= von && d >= anchor) out.push(d);
      m++;
      if (m > 11) {
        m = 0;
        j++;
      }
    }
    return out;
  }
  const n = Number(everyWeeks);
  if (!anchor || !Number.isInteger(n) || n < 1) return out;
  const takt = 7 * n * 864e5;
  const a = Date.parse(anchor + 'T00:00:00Z');
  const v = Date.parse(von + 'T00:00:00Z');
  const b = Date.parse(bis + 'T00:00:00Z');
  if (isNaN(a) || isNaN(v) || isNaN(b)) return out;
  let ms = a;
  // Vor dem Anker faellt nichts an -- eine heute angelegte Aufgabe hat nicht
  // rueckwirkend seit Januar gefehlt.
  if (ms < v) ms += Math.ceil((v - ms) / takt) * takt;
  for (; ms <= b; ms += takt) out.push(new Date(ms).toISOString().slice(0, 10));
  return out;
}

function listRecurringTasks(db, now) {
  const heute = now ? new Date(now) : new Date();
  const zeilen = db
    .prepare('SELECT id, name, every_weeks, anchor, active, created, monthly FROM recurring_task ORDER BY id')
    .all();
  // Der Zeitraum richtet sich nach dem laengsten Takt, nicht nach einer Zahl
  // aus der Luft.
  //
  // Hier standen sechzig Tage, waehrend der Browser bis 7 x everyWeeks Tage
  // zurueckschaute -- bei den zwoelf Wochen, die das Menue anbietet, also 84.
  // Ein Termin, der abgehakt WAR, kam ohne seinen Haken an und stand wieder als
  // versaeumt da; nochmal abzuhaken half nicht, weil der Haken auf demselben
  // Datum landete, das weiterhin ausserhalb lag.
  const zurueck = zeilen.reduce(
    (m, r) => Math.max(m, r.monthly ? 31 : 7 * (r.every_weeks || 1)),
    RECURRING_ARREARS_DAYS
  );
  const vonD = new Date(heute);
  vonD.setDate(vonD.getDate() - zurueck);
  const bisD = new Date(heute);
  bisD.setDate(bisD.getDate() + RECURRING_AHEAD_DAYS);
  const von = _ymd(vonD);
  const bis = _ymd(bisD);
  const haken = new Map();
  for (const r of db.prepare('SELECT task_id, date FROM recurring_done WHERE date >= ?').all(von)) {
    if (!haken.has(r.task_id)) haken.set(r.task_id, []);
    haken.get(r.task_id).push(r.date);
  }
  return zeilen.map((r) => ({
    id: r.id,
    name: r.name,
    everyWeeks: r.every_weeks,
    monthly: r.monthly === 1,
    anchor: r.anchor,
    active: r.active === 1,
    done: (haken.get(r.id) || []).sort(),
    // Die Termine fertig ausgerechnet. Vorher rechnete der Browser sie mit
    // einer zweiten Fassung derselben Regel noch einmal aus, und ein Test hielt
    // die beiden Fassungen gegeneinander -- eine Naht, die nur so lange haelt,
    // wie jemand daran denkt. Jetzt gibt es die Regel einmal.
    due: recurringDueBetween(r.anchor, r.every_weeks, von, bis, r.monthly === 1)
  }));
}

function saveRecurringTask(db, t) {
  const name = String((t && t.name) || '')
    .trim()
    .slice(0, 80);
  if (!name) throw new Error('A name is required');
  const every = Number(t.everyWeeks);
  // 52 als Obergrenze, weil darüber "wiederkehrend" nichts mehr beschreibt.
  if (!Number.isInteger(every) || every < 1 || every > 52) throw new Error('Interval must be 1 to 52 weeks');
  const anchor = String(t.anchor || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor)) throw new Error('Not a date: ' + anchor);
  const aktiv = t.active === false ? 0 : 1;
  if (t.id !== undefined && t.id !== null && t.id !== '') {
    const id = Number(t.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error('Not a task id: ' + t.id);
    // Ohne Angabe bleibt, was die Aufgabe war: Pausieren schickt monthly mit,
    // ein aelterer Aufrufer nicht, und dann wuerde sie still woechentlich.
    const alt = db.prepare('SELECT monthly FROM recurring_task WHERE id = ?').get(id);
    const monat = t.monthly === undefined ? (alt ? alt.monthly : 0) : t.monthly ? 1 : 0;
    const info = db
      .prepare('UPDATE recurring_task SET name = ?, every_weeks = ?, anchor = ?, active = ?, monthly = ? WHERE id = ?')
      .run(name, every, anchor, aktiv, monat, id);
    if (!info.changes) throw new Error('No such task: ' + id);
    incrementDataVersion(db);
    return id;
  }
  const info = db
    .prepare('INSERT INTO recurring_task(name, every_weeks, anchor, active, created, monthly) VALUES(?, ?, ?, ?, ?, ?)')
    .run(name, every, anchor, aktiv, new Date().toISOString(), t.monthly ? 1 : 0);
  incrementDataVersion(db);
  return Number(info.lastInsertRowid);
}

function deleteRecurringTask(db, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new Error('Not a task id: ' + id);
  // Die Haken gehen mit: ON DELETE CASCADE steht in der Tabelle, aber
  // PRAGMA foreign_keys ist nicht überall an, und verwaiste Haken wären
  // Zeilen, die auf niemanden mehr zeigen.
  db.prepare('DELETE FROM recurring_done WHERE task_id = ?').run(n);
  const info = db.prepare('DELETE FROM recurring_task WHERE id = ?').run(n);
  if (!info.changes) throw new Error('No such task: ' + n);
  incrementDataVersion(db);
  return true;
}

// Einen Termin abhaken — oder den Haken wieder wegnehmen.
//
// Nur auf einem Datum, an dem die Aufgabe wirklich fällt. Ohne diese Prüfung
// liesse sich ein beliebiger Tag abhaken, und die Rückstandsrechnung fände
// dann Haken auf Tagen, die sie gar nicht kennt.
function setRecurringDone(db, taskId, date, done, who) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Not a task id: ' + taskId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('Not a date: ' + date);
  const t = db.prepare('SELECT every_weeks, anchor, monthly FROM recurring_task WHERE id = ?').get(id);
  if (!t) throw new Error('No such task: ' + id);
  if (done === false) {
    // Wegnehmen ohne Faelligkeitspruefung.
    //
    // Die Pruefung stand vor beiden Zweigen, also liess sich ein Haken nicht
    // mehr entfernen, sobald Takt oder Anker verschoben worden waren: das
    // Datum war dann kein Termin mehr, und die Zeile lag unloeschbar in der
    // Tabelle. Aufraeumen darf nie an derselben Bedingung haengen wie
    // Anlegen -- sonst ist genau das nicht aufraeumbar, was nicht mehr passt.
    db.prepare('DELETE FROM recurring_done WHERE task_id = ? AND date = ?').run(id, date);
  } else {
    if (!recurringDueOn(t.anchor, t.every_weeks, date, t.monthly === 1))
      throw new Error('Not a due date for this task: ' + date);
    db.prepare('INSERT OR REPLACE INTO recurring_done(task_id, date, done, who) VALUES(?, ?, ?, ?)').run(
      id,
      date,
      new Date().toISOString(),
      who ? String(who).slice(0, 60) : null
    );
  }
  incrementDataVersion(db);
  return done !== false;
}

// -- Camera dashboard (admin WIP) --------------------------------------------
const CAMERA_CALIB_FIELDS = [
  ['pxPerMm', 'px_per_mm', 'real'],
  ['incubationBagRadiusPx', 'incubation_bag_radius_px', 'int'],
  ['qrAssignRadiusPx', 'qr_assign_radius_px', 'int'],
  ['yoloConfThreshold', 'yolo_conf_threshold', 'real'],
  ['pinMaxAreaRatio', 'pin_max_area_ratio', 'real'],
  ['harvestGrowthThresholdPct', 'harvest_growth_threshold_pct', 'real'],
  ['harvestStallReadings', 'harvest_stall_readings', 'int'],
  ['colonisationScoreThreshold', 'colonisation_score_threshold', 'real'],
  ['colonisationMinFraction', 'colonisation_min_fraction', 'real'],
  ['unseenBagAlertHours', 'unseen_bag_alert_hours', 'int'],
  ['contamConfThreshold', 'contam_conf_threshold', 'real']
];

function getCameraCalibration(db) {
  const row = db.prepare('SELECT * FROM camera_calibration WHERE id=1').get();
  const out = { updatedAt: row.updated_at || null };
  for (const [js, sql] of CAMERA_CALIB_FIELDS) out[js] = row[sql];
  return out;
}

function updateCameraCalibration(db, patch) {
  const sets = [];
  const vals = [];
  for (const [js, sql, kind] of CAMERA_CALIB_FIELDS) {
    if (patch[js] === undefined) continue;
    const raw = patch[js];
    const num = kind === 'int' ? parseInt(raw, 10) : parseFloat(raw);
    if (!Number.isFinite(num)) throw new Error(js + ' must be a number');
    if (num < 0) throw new Error(js + ' must be >= 0');
    sets.push(sql + '=?');
    vals.push(num);
  }
  if (!sets.length) return;
  sets.push('updated_at=?');
  vals.push(new Date().toISOString());
  db.prepare('UPDATE camera_calibration SET ' + sets.join(', ') + ' WHERE id=1').run(...vals);
}

// A camera address carries its login (rtsp://user:pass@host/…). The list goes
// to the browser, so it leaves with the login replaced by "***"; the edit form
// sends that back unchanged, and updateCamera then keeps the stored login.
const RTSP_LOGIN_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^@/]+)@/i;
const RTSP_HIDDEN_RE = /^([a-z][a-z0-9+.-]*:\/\/)\*\*\*@/i;
function redactRtspUrl(url) {
  return String(url || '').replace(RTSP_LOGIN_RE, '$1***@');
}

function listCameras(db) {
  return db
    .prepare(
      `SELECT id, name, rtsp_url AS rtspUrl, zone_id AS zoneId, enabled, created
       FROM camera_cameras ORDER BY name COLLATE NOCASE`
    )
    .all()
    .map((r) => ({ ...r, rtspUrl: redactRtspUrl(r.rtspUrl), enabled: r.enabled === 1 }));
}

function insertCamera(db, { name, rtspUrl, zoneId, enabled }) {
  if (!name || !name.trim()) throw new Error('Camera name is required');
  if (!rtspUrl || !rtspUrl.trim()) throw new Error('RTSP URL is required');
  if (RTSP_HIDDEN_RE.test(rtspUrl.trim())) throw new Error('Enter the camera login in the RTSP URL, not ***');
  if (zoneId) {
    const z = db.prepare('SELECT id FROM zones WHERE id=?').get(zoneId);
    if (!z) throw new Error('Unknown zone: ' + zoneId);
  }
  const info = db
    .prepare(
      `INSERT INTO camera_cameras(name, rtsp_url, zone_id, enabled, created)
       VALUES(?,?,?,?,?)`
    )
    .run(name.trim(), rtspUrl.trim(), zoneId || null, enabled === false ? 0 : 1, new Date().toISOString());
  return info.lastInsertRowid;
}

function updateCamera(db, id, patch) {
  const cam = db.prepare('SELECT id, rtsp_url FROM camera_cameras WHERE id=?').get(id);
  if (!cam) throw new Error('Camera not found: ' + id);
  const sets = [];
  const vals = [];
  if (patch.name !== undefined) {
    if (!patch.name || !patch.name.trim()) throw new Error('Camera name is required');
    sets.push('name=?');
    vals.push(patch.name.trim());
  }
  if (patch.rtspUrl !== undefined) {
    if (!patch.rtspUrl || !patch.rtspUrl.trim()) throw new Error('RTSP URL is required');
    let url = patch.rtspUrl.trim();
    // "***" is the hidden login the list sent out: keep the stored one, with
    // whatever host and path the form now has.
    const hidden = RTSP_HIDDEN_RE.exec(url);
    if (hidden) {
      const stored = RTSP_LOGIN_RE.exec(cam.rtsp_url || '');
      url = hidden[1] + (stored ? stored[2] + '@' : '') + url.slice(hidden[0].length);
    }
    sets.push('rtsp_url=?');
    vals.push(url);
  }
  if (patch.zoneId !== undefined) {
    if (patch.zoneId) {
      const z = db.prepare('SELECT id FROM zones WHERE id=?').get(patch.zoneId);
      if (!z) throw new Error('Unknown zone: ' + patch.zoneId);
    }
    sets.push('zone_id=?');
    vals.push(patch.zoneId || null);
  }
  if (patch.enabled !== undefined) {
    sets.push('enabled=?');
    vals.push(patch.enabled ? 1 : 0);
  }
  if (!sets.length) return;
  vals.push(id);
  db.prepare('UPDATE camera_cameras SET ' + sets.join(', ') + ' WHERE id=?').run(...vals);
  incrementDataVersion(db);
}

function deleteCamera(db, id) {
  db.prepare('DELETE FROM camera_cameras WHERE id=?').run(id);
}

// Aggregate counts shown on the camera dashboard. The Python module owns most
// of these tables, so we tolerate them not existing yet (sqlite_master check)
// instead of failing the dashboard load on a fresh DB where the Python service
// has never run.
function getCameraDashboardStats(db) {
  function tableExists(name) {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
  }
  function countRows(name, where) {
    if (!tableExists(name)) return 0;
    return db.prepare(`SELECT COUNT(*) AS c FROM ${name} ${where || ''}`).get().c;
  }
  const last7 = `WHERE captured_at >= datetime('now','-7 days')`;
  return {
    cameras: countRows('camera_cameras'),
    enabledCameras: countRows('camera_cameras', 'WHERE enabled=1'),
    measurementsTotal: countRows('camera_measurements'),
    measurementsLast7: countRows('camera_measurements', last7),
    snapshotsTotal: countRows('camera_incubation_snapshots'),
    snapshotsLast7: countRows('camera_incubation_snapshots', last7),
    openHarvestFlags: countRows('camera_harvest_flags', 'WHERE resolved_at IS NULL'),
    openFruitingFlags: countRows('camera_fruiting_ready_flags', 'WHERE resolved_at IS NULL'),
    labelledSamples: countRows('camera_contamination_labels'),
    pendingDetections: countRows('camera_contamination_detections', 'WHERE reviewed=0')
  };
}

function listOpenCameraFlags(db) {
  function tableExists(name) {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
  }
  const harvest = tableExists('camera_harvest_flags')
    ? db
        .prepare(
          `SELECT id, bag_id AS bagId, batch_id AS batchId, flush_number AS flushNumber,
                  flagged_at AS flaggedAt, predicted_harvest_at AS predictedHarvestAt,
                  peak_diameter_mm AS peakDiameterMm
           FROM camera_harvest_flags
           WHERE resolved_at IS NULL
           ORDER BY flagged_at DESC LIMIT 50`
        )
        .all()
    : [];
  const fruiting = tableExists('camera_fruiting_ready_flags')
    ? db
        .prepare(
          `SELECT id, bag_id AS bagId, batch_id AS batchId,
                  flagged_at AS flaggedAt, peak_score AS peakScore
           FROM camera_fruiting_ready_flags
           WHERE resolved_at IS NULL
           ORDER BY flagged_at DESC LIMIT 50`
        )
        .all()
    : [];
  return { harvest, fruiting };
}

function resolveCameraFlag(db, kind, id) {
  const table =
    kind === 'harvest' ? 'camera_harvest_flags' : kind === 'fruiting' ? 'camera_fruiting_ready_flags' : null;
  if (!table) throw new Error('Unknown flag kind: ' + kind);
  const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table);
  if (!exists) throw new Error(table + ' not yet created — run python -m mushroom_camera once');
  db.prepare(`UPDATE ${table} SET resolved_at=? WHERE id=? AND resolved_at IS NULL`).run(new Date().toISOString(), id);
  incrementDataVersion(db);
}

function listRecentCameraMeasurements(db, limit) {
  const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='camera_measurements'`).get();
  if (!exists) return [];
  return db
    .prepare(
      `SELECT id, captured_at AS capturedAt, camera_id AS cameraId, bag_id AS bagId,
              batch_id AS batchId, cap_diameter_mm AS capDiameterMm,
              detection_conf AS detectionConf, mushroom_count AS mushroomCount
       FROM camera_measurements
       ORDER BY captured_at DESC
       LIMIT ?`
    )
    .all(Math.min(parseInt(limit, 10) || 25, 200));
}

function getMcpCfg(db) {
  const row = db.prepare('SELECT * FROM mcp_config WHERE id=1').get();
  return {
    enabled: row.enabled === 1,
    hasToken: !!row.api_token && !row.revoked_at,
    createdAt: row.created_at || null,
    lastUsedAt: row.last_used_at || null,
    revokedAt: row.revoked_at || null
  };
}
// S-08: getMcpToken is called from two places — token verification
// (server.js checkMcpAuth) and admin diagnostics. Neither may write: opening
// the settings page must not bump "last used" and mask actual abuse.
//
// S-17: the verification path used to pass touchLastUsed and the helper stamped
// the column before returning, i.e. before the caller had compared anything. So
// every failed bearer probe refreshed the timestamp, which inverts what the
// column is for — an admin checking whether a token is still in use before
// revoking it would read an attacker's traffic as their own team's. Stamping is
// its own call now, made only after timingSafeEqual has agreed.
function getMcpToken(db) {
  const row = db.prepare('SELECT api_token, revoked_at FROM mcp_config WHERE id=1').get();
  if (!row || !row.api_token) return '';
  if (row.revoked_at) return '';
  return row.api_token;
}

/** Record a *successful* use of the static MCP token. */
function touchMcpTokenUsed(db) {
  db.prepare('UPDATE mcp_config SET last_used_at=? WHERE id=1').run(new Date().toISOString());
}
function updateMcpCfg(db, cfg) {
  db.prepare('UPDATE mcp_config SET enabled=? WHERE id=1').run(cfg.enabled ? 1 : 0);
  incrementDataVersion(db);
}
function generateMcpToken(db) {
  const token = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  // Reset audit columns on rotation: created_at = now, last_used_at and
  // revoked_at cleared so the new token starts fresh.
  db.prepare('UPDATE mcp_config SET api_token=?, created_at=?, last_used_at=NULL, revoked_at=NULL WHERE id=1').run(
    hash,
    new Date().toISOString()
  );
  incrementDataVersion(db);
  return token; // plaintext returned once to show to user; only hash is stored
}
function revokeMcpToken(db) {
  // Soft revoke: keep the hash so audit history remains visible, but mark
  // the token revoked so verification short-circuits to "no token".
  db.prepare('UPDATE mcp_config SET revoked_at=? WHERE id=1').run(new Date().toISOString());
  incrementDataVersion(db);
}

// ── OAuth 2.0 ───────────────────────────────────────────────
function registerOAuthClient(db, { clientId, clientName, redirectUris }) {
  const existing = db.prepare('SELECT client_id FROM oauth_clients WHERE client_id = ?').get(clientId);
  if (existing) {
    db.prepare('UPDATE oauth_clients SET client_name = ?, redirect_uris = ? WHERE client_id = ?').run(
      clientName || '',
      JSON.stringify(redirectUris),
      clientId
    );
  } else {
    db.prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created) VALUES (?, ?, ?, ?)').run(
      clientId,
      clientName || '',
      JSON.stringify(redirectUris),
      new Date().toISOString()
    );
  }
  return db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId);
}

function getOAuthClient(db, clientId) {
  const row = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId);
  if (!row) return null;
  if (row.revoked === 1) return null;
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: JSON.parse(row.redirect_uris || '[]'),
    created: row.created,
    hasSecret: !!row.client_secret_hash,
    secretHash: row.client_secret_hash
  };
}

/** Mark a client as having got this far. Only ever set — see migration 74. */
function touchOAuthClient(db, clientId) {
  db.prepare("UPDATE oauth_clients SET last_used = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE client_id = ?").run(
    clientId
  );
}

function createOAuthCode(db, { code, clientId, userId, redirectUri, codeChallenge, codeChallengeMethod, resource }) {
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes
  try {
    db.prepare(
      'INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires, resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(code, clientId, userId, redirectUri, codeChallenge, codeChallengeMethod || 'S256', expires, resource || '');
  } catch (e) {
    // Fallback if resource column doesn't exist yet (migration v15 not run)
    if (e.message && e.message.includes('resource')) {
      db.prepare(
        'INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(code, clientId, userId, redirectUri, codeChallenge, codeChallengeMethod || 'S256', expires);
    } else {
      throw e;
    }
  }
  // The client got as far as an authorization code: that is a completed flow
  // as far as the sweep is concerned, and nothing later can take it back.
  touchOAuthClient(db, clientId);
}

function getOAuthCode(db, code) {
  const row = db
    .prepare(
      "SELECT * FROM oauth_codes WHERE code = ? AND used = 0 AND expires > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    )
    .get(code);
  if (!row) return null;
  return {
    code: row.code,
    clientId: row.client_id,
    userId: row.user_id,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method,
    expires: row.expires,
    resource: row.resource || ''
  };
}

function markOAuthCodeUsed(db, code) {
  db.prepare('UPDATE oauth_codes SET used = 1 WHERE code = ?').run(code);
}

function createOAuthToken(db, { token, tokenType, clientId, userId, expiresInSeconds, refreshTokenRef }) {
  const expires = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
  db.prepare(
    'INSERT INTO oauth_tokens (token, token_type, client_id, user_id, expires, created, refresh_token_ref) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(token, tokenType, clientId, userId, expires, new Date().toISOString(), refreshTokenRef || null);
  touchOAuthClient(db, clientId);
}

function getOAuthAccessToken(db, tokenHash) {
  const row = db
    .prepare(
      "SELECT * FROM oauth_tokens WHERE token = ? AND token_type = 'access' AND revoked = 0 AND expires > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    )
    .get(tokenHash);
  if (!row) return null;
  return { token: row.token, clientId: row.client_id, userId: row.user_id, expires: row.expires };
}

function getOAuthRefreshToken(db, tokenHash) {
  const row = db
    .prepare(
      "SELECT * FROM oauth_tokens WHERE token = ? AND token_type = 'refresh' AND revoked = 0 AND expires > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    )
    .get(tokenHash);
  if (!row) return null;
  return { token: row.token, clientId: row.client_id, userId: row.user_id, expires: row.expires };
}

function revokeOAuthTokensByRefresh(db, refreshHash) {
  db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE refresh_token_ref = ? OR token = ?').run(
    refreshHash,
    refreshHash
  );
}

function deleteExpiredOAuthData(db) {
  // S-25: the clients first, and that order is the point.
  //
  // POST /oauth/register is unauthenticated by design — MCP clients register
  // themselves — and every call wrote a row that nothing ever collected. Bounds
  // on the input make each row small; only this makes the pile stop growing.
  //
  // Judged **before** the two deletions below, so a token that expired since the
  // last run still speaks for its client this round. Written the other way, a
  // client whose token expired an hour ago was swept in the same call that
  // removed the token — measured, and it made a real registration look exactly
  // like one that never completed a flow.
  //
  // Each condition earns its place. `client_secret_hash IS NULL` is what
  // listOAuthClients already calls autoRegistered, so a client an admin created
  // by hand is never touched. `last_used IS NULL` spares anything that ever got
  // as far as a consent screen, a code or a token — touchOAuthClient stamps it
  // at all three, and migration 74 backfilled the column from the codes and
  // tokens of the clients that predate it. And a day is far longer than
  // register→authorize→token takes.
  //
  // What this does mean: a client that has not been used for long enough that
  // all its tokens have expired *and* been reaped will eventually be swept, and
  // has to register again. That is what dynamic registration is for, and the
  // alternative is keeping every registration ever made for ever.
  //
  // What it must not mean is a client that cannot find its way back. One that
  // caches its id across restarts — mcp-remote does — re-presents a swept id
  // for ever, and learns nothing, because /oauth/authorize can only answer the
  // browser in front of it. So that route says in words that the registration
  // is gone and the cache holding it has to go too.
  db.prepare(
    `DELETE FROM oauth_clients
      WHERE client_secret_hash IS NULL
        AND last_used IS NULL
        AND created < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')`
  ).run();
  db.prepare("DELETE FROM oauth_codes WHERE expires < strftime('%Y-%m-%dT%H:%M:%fZ', 'now') OR used = 1").run();
  db.prepare("DELETE FROM oauth_tokens WHERE expires < strftime('%Y-%m-%dT%H:%M:%fZ', 'now') OR revoked = 1").run();
}

function listOAuthClients(db) {
  const rows = db
    .prepare(
      `SELECT c.client_id, c.client_name, c.redirect_uris, c.client_secret_hash, c.created,
    (SELECT COUNT(*) FROM oauth_tokens t WHERE t.client_id = c.client_id AND t.token_type = 'access' AND t.revoked = 0 AND t.expires > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) as active_sessions
    FROM oauth_clients c WHERE c.revoked = 0 ORDER BY c.created DESC`
    )
    .all();
  return rows.map((r) => ({
    clientId: r.client_id,
    clientName: r.client_name,
    redirectUris: JSON.parse(r.redirect_uris || '[]'),
    created: r.created,
    activeSessions: r.active_sessions,
    autoRegistered: !r.client_secret_hash
  }));
}

function deleteOAuthClient(db, clientId) {
  db.prepare('DELETE FROM oauth_tokens WHERE client_id = ?').run(clientId);
  db.prepare('DELETE FROM oauth_codes WHERE client_id = ?').run(clientId);
  const result = db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(clientId);
  return result.changes;
}

function verifyOAuthClientSecret(db, clientId, secret) {
  const row = db
    .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ? AND revoked = 0')
    .get(clientId);
  if (!row || !row.client_secret_hash) return false;
  const hash = crypto.createHash('sha256').update(secret).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(row.client_secret_hash));
}

// ── Mushroom Strains CRUD ────────────────────────────────────
// Extract the per-Sorte recipe defaults (rec_* columns) from an API payload.
// Keys are column-named so they drop straight into INSERT/UPDATE builders.
function _strainRecipeFields(d) {
  const num = (v, def) => (Number.isFinite(+v) ? +v : def);
  return {
    rec_batch_type: typeof d.recBatchType === 'string' ? d.recBatchType : '',
    rec_substrate: typeof d.recSubstrate === 'string' && d.recSubstrate ? d.recSubstrate : 'holzkleie',
    rec_bag_kg: num(d.recBagKg, 0),
    rec_hardwood_pct: num(d.recHardwoodPct, 0),
    rec_wheatbran_pct: num(d.recWheatbranPct, 0),
    rec_coir_pct: num(d.recCoirPct, 0),
    rec_rh_pct: num(d.recRhPct, 0),
    rec_gypsum: d.recGypsum ? 1 : 0,
    rec_grain_kg: num(d.recGrainKg, 0),
    rec_grain_rh_pct: num(d.recGrainRhPct, 52),
    rec_inc_days: num(d.recIncDays, 14),
    // 0 = not set; the harvest card then shows tent days without a target.
    rec_fruit_days: num(d.recFruitDays, 0),
    // v65 — the mix-run half of the recipe.
    rec_corn_pct: num(d.recCornPct, 0),
    rec_gypsum_pct: num(d.recGypsumPct, 0),
    rec_spawn_pct: num(d.recSpawnPct, 0),
    rec_colon_text: typeof d.recColonText === 'string' ? d.recColonText : '',
    rec_steril_text: typeof d.recSterilText === 'string' ? d.recSterilText : ''
  };
}

// Minimum holdings are NOT recipe fields, and putting them there cost a recipe.
// updateMushroomStrain writes the entire rec_* set as soon as any recipe key is
// present, so editing only a minimum wrote zeros over the blend. They are
// written only when the caller actually sends them.
function _strainMinFields(d) {
  const num = (v, def) => (Number.isFinite(+v) ? +v : def);
  const out = {};
  if ('minSpawnKg' in d) out.min_spawn_kg = num(d.minSpawnKg, 0);
  if ('minLc' in d) out.min_lc = num(d.minLc, 0);
  if ('minMc' in d) out.min_mc = num(d.minMc, 0);
  if ('minPd' in d) out.min_pd = num(d.minPd, 0);
  // Stored as 0/1 rather than a boolean: SQLite has no boolean type, and every
  // other flag in this schema is an integer.
  if ('imProgramm' in d) out.im_programm = d.imProgramm ? 1 : 0;
  return out;
}

// v122: how long a Sorte may stand, and how many the tent should hold. Like the
// minimums, written only when sent, and empty means off (NULL), not 0.
const STRAIN_LIMIT_FIELDS = {
  incMaxDays: 'inc_max_days',
  grainMaxDays: 'grain_max_days',
  tentMaxDays: 'tent_max_days',
  tentMin: 'tent_min',
  tentMax: 'tent_max'
};
function _strainLimitFields(d) {
  const out = {};
  for (const [key, col] of Object.entries(STRAIN_LIMIT_FIELDS)) {
    if (!(key in d)) continue;
    const v = d[key];
    out[col] = v === null || v === '' || v === undefined ? null : Math.round(Number(v));
  }
  return out;
}

function listMushroomStrainLimits(r) {
  const out = {};
  for (const [key, col] of Object.entries(STRAIN_LIMIT_FIELDS)) out[key] = r[col] == null ? null : r[col];
  out.limitsSet = r.limits_set || null;
  return out;
}

// v123: geplante Bloecke pro Woche. Kein Grenzwert: er bucht nichts aus und
// startet darum auch keine Frist (limits_set bleibt, wie es ist).
function _strainPlanFields(d) {
  if (!('weekBlocks' in d)) return {};
  const v = d.weekBlocks;
  return { week_blocks: v === null || v === '' || v === undefined ? null : Math.round(Number(v)) };
}

function listMushroomStrains(db) {
  return db
    .prepare('SELECT * FROM mushroom_strains ORDER BY name')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      kuerzel: r.kuerzel,
      // v131 — scientific name, printed on bag labels; '' = not entered.
      latin: r.latin || '',
      description: r.description || '',
      created: r.created,
      updated: r.updated || null,
      // Production recipe defaults (v46) — drive the Charge/Labor quick-create.
      recBatchType: r.rec_batch_type || '',
      recSubstrate: r.rec_substrate || 'holzkleie',
      recBagKg: r.rec_bag_kg || 0,
      recHardwoodPct: r.rec_hardwood_pct || 0,
      recWheatbranPct: r.rec_wheatbran_pct || 0,
      recCoirPct: r.rec_coir_pct || 0,
      recRhPct: r.rec_rh_pct || 0,
      recGypsum: r.rec_gypsum === 1,
      recGrainKg: r.rec_grain_kg || 0,
      recGrainRhPct: r.rec_grain_rh_pct != null ? r.rec_grain_rh_pct : 52,
      recIncDays: r.rec_inc_days != null ? r.rec_inc_days : 14,
      // v51 — expected days in the fruiting tent; 0 = not set.
      recFruitDays: r.rec_fruit_days || 0,
      // v65 — mix-run recipe constants.
      recCornPct: r.rec_corn_pct || 0,
      recGypsumPct: r.rec_gypsum_pct || 0,
      recSpawnPct: r.rec_spawn_pct || 0,
      recColonText: r.rec_colon_text || '',
      recSterilText: r.rec_steril_text || '',
      // v69 — minimum holdings, per Sorte.
      minSpawnKg: r.min_spawn_kg || 0,
      minLc: r.min_lc || 0,
      // v79 — slants and petri dishes, each with a minimum of their own rather
      // than borrowing the liquid-culture one.
      minMc: r.min_mc || 0,
      minPd: r.min_pd || 0,
      // v78 — is the farm growing this one at the moment? Absent column reads
      // as yes, so a database that has not migrated yet behaves as before.
      imProgramm: r.im_programm == null ? true : r.im_programm !== 0,
      // v122 — max days in incubation / as grain spawn / in the tent, tent min
      // and max count. null = not set, the check is off for this Sorte.
      ...listMushroomStrainLimits(r),
      // v123 — planned blocks per week; null = the last eight weeks count.
      weekBlocks: r.week_blocks == null ? null : r.week_blocks
    }));
}

function createMushroomStrain(db, data) {
  const { name, kuerzel, description } = data || {};
  if (!name || !name.trim()) throw new Error('Name ist Pflichtfeld');
  if (!kuerzel || !kuerzel.trim()) throw new Error('Kürzel ist Pflichtfeld');
  const now = new Date().toISOString();
  const limits = _strainLimitFields(data || {});
  if (Object.keys(limits).length) limits.limits_set = now;
  const rec = {
    ..._strainRecipeFields(data),
    ..._strainMinFields(data || {}),
    ...limits,
    ..._strainPlanFields(data || {})
  };
  const cols = ['name', 'kuerzel', 'latin', 'description', 'created', ...Object.keys(rec)];
  const vals = [
    name.trim(),
    kuerzel.trim(),
    typeof data.latin === 'string' ? data.latin.trim() : '',
    description || '',
    now,
    ...Object.values(rec)
  ];
  try {
    const result = db
      .prepare(`INSERT INTO mushroom_strains(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`)
      .run(...vals);
    incrementDataVersion(db);
    return result.lastInsertRowid;
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) {
      if (e.message.includes('kuerzel')) throw new Error('Kürzel already taken');
    }
    throw e;
  }
}

function updateMushroomStrain(db, id, data, jetzt = new Date()) {
  const { name, kuerzel, description } = data || {};
  const now = jetzt.toISOString();
  const fields = {};
  if (name !== undefined) fields.name = name.trim();
  if (kuerzel !== undefined) fields.kuerzel = kuerzel.trim();
  if (description !== undefined) fields.description = description;
  if (data && data.latin !== undefined) fields.latin = typeof data.latin === 'string' ? data.latin.trim() : '';
  // Recipe defaults — write all rec_* columns when the payload carries any of
  // them (the Sorte editor always sends the full set).
  const recKeys = [
    'recBatchType',
    'recSubstrate',
    'recBagKg',
    'recHardwoodPct',
    'recWheatbranPct',
    'recCoirPct',
    'recRhPct',
    'recGypsum',
    'recGrainKg',
    'recGrainRhPct',
    'recIncDays',
    'recFruitDays',
    'recCornPct',
    'recGypsumPct',
    'recSpawnPct',
    'recColonText',
    'recSterilText'
  ];
  if (recKeys.some((k) => k in (data || {}))) Object.assign(fields, _strainRecipeFields(data));
  Object.assign(fields, _strainMinFields(data || {}), _strainPlanFields(data || {}));
  // limits_set is the start the automatic booking out counts from (brettFristen:
  // nothing goes sooner than four weeks after it). It moves only when a time in
  // incubation or grain spawn is newly set or made shorter — the edits that can
  // put bags over their time at once. A longer time, a removed one, or a change
  // to the fruiting tent's numbers (time, minimum, maximum) leaves it, so editing
  // a Sorte otherwise never moves the day its bags go.
  // One sent unchanged (the editor sends the whole form) changes nothing.
  const limits = _strainLimitFields(data || {});
  if (Object.keys(limits).length) {
    const before = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(id);
    const vorher = (col) => (before && before[col] != null ? before[col] : null);
    if (before && Object.entries(limits).some(([col, v]) => vorher(col) !== v)) {
      Object.assign(fields, limits);
      const kuerzer = ['inc_max_days', 'grain_max_days'].some(
        (col) => col in limits && limits[col] != null && (vorher(col) == null || limits[col] < vorher(col))
      );
      if (kuerzer) fields.limits_set = now;
    }
  }
  if (!Object.keys(fields).length) return;
  // Wieder angeschaltet (im_programm 0 -> 1): siehe _programmWiederAn.
  let wiederAn = false;
  if (fields.im_programm === 1) {
    const vorher = db.prepare('SELECT im_programm FROM mushroom_strains WHERE id=?').get(id);
    wiederAn = !!vorher && vorher.im_programm === 0;
  }
  fields.updated = now;
  const cols = Object.keys(fields);
  const sets = cols.map((c) => `${c}=?`).join(',');
  try {
    db.prepare(`UPDATE mushroom_strains SET ${sets} WHERE id=?`).run(...cols.map((c) => fields[c]), id);
    if (wiederAn) _programmWiederAn(db, Number(id), jetzt);
    // Propagate name/kuerzel changes to batches and cultures that reference this
    // strain.
    //
    // ⚠️ **The two tables do not spell this the same way, and one statement for
    // both was the bug.** A batch is created with `species = "Name (KÜRZEL)"`
    // and `strain` = whatever free text the grower typed for that batch
    // ("Nordlicht", "KQ07", "XXX"). A culture is created with `species = "Name"` and
    // `strain` = the kuerzel; its free text lives in `strain_text`. Writing the
    // culture shape into `batches` did both kinds of damage at once: the species
    // lost its code, and the free text was overwritten with the kuerzel.
    //
    // The species half reached outside the building. The harvest feed sends the
    // species string verbatim and a shop matches on it literally, so a renamed
    // strain quietly stopped matching — a release entered in the lab showed up
    // nowhere, with nothing red on either side. It hit every batch with a
    // strain_id, whatever its species: every one of them was renamed by
    // this line.
    //
    // `batches.strain` is now left alone. It belongs to the batch and not to the
    // strain: renaming a strain says nothing about which lineage went into a bag
    // last April. Nothing restores what was already overwritten — that text is
    // gone unless a backup still has it.
    if (fields.name || fields.kuerzel) {
      const ms = db.prepare('SELECT * FROM mushroom_strains WHERE id=?').get(id);
      if (ms) {
        db.prepare('UPDATE batches SET species=? WHERE strain_id=?').run(`${ms.name} (${ms.kuerzel})`, id);
        db.prepare('UPDATE cultures SET species=?,strain=? WHERE strain_id=?').run(ms.name, ms.kuerzel, id);
      }
    }
    incrementDataVersion(db);
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) {
      if (e.message.includes('kuerzel')) throw new Error('Kürzel already taken');
    }
    throw e;
  }
}

function deleteMushroomStrain(db, id) {
  const batchCount = db.prepare('SELECT COUNT(*) as c FROM batches WHERE strain_id=?').get(id).c;
  const cultureCount = db.prepare('SELECT COUNT(*) as c FROM cultures WHERE strain_id=?').get(id).c;
  if (batchCount > 0 || cultureCount > 0) {
    throw new Error(`Cannot delete: Pilzsorte is still in use (${batchCount} batches, ${cultureCount} cultures).`);
  }
  const result = db.prepare('DELETE FROM mushroom_strains WHERE id=?').run(id);
  if (result.changes > 0) {
    // A rack that held this Sorte holds none now (v122).
    db.prepare('UPDATE racks SET strain_id = NULL WHERE strain_id = ?').run(id);
    incrementDataVersion(db);
  }
  return result.changes > 0;
}

// ── Stämme je Pilzsorte (v87) ────────────────────────────────
//
// Die Pilzsorte sagt, was wächst; der Stamm sagt, welche Linie davon: Nordlicht,
// Blue Seestern 01, SHIKQ07. Bis hierher war der Stamm freier Text an Charge und
// Kultur, und dieselbe Linie hieß an einem Tag "Nordlicht" und am nächsten
// "nordlicht 1". Diese Liste ist das Vokabular dazu — einmal angelegt, danach nur
// noch ausgewählt, wie die Sorte selbst.
//
// An Charge und Kultur steht weiterhin der NAME in strain_text, keine Id. Alles,
// was den Stamm anzeigt, druckt oder in eine Kennung schreibt, liest diese
// Spalte, und die Altbestände mit frei getipptem Text bleiben lesbar, wie sie
// sind. Die Verbindung zur Liste ist deshalb der Name innerhalb der Sorte.

// Leerzeichen am Rand und doppelte in der Mitte sind Tippspuren, keine
// Unterscheidung: "Blue  Seestern 01 " ist derselbe Stamm.
function _stammName(v) {
  return String(v == null ? '' : v)
    .trim()
    .replace(/\s+/g, ' ');
}

function listStaemme(db) {
  return db
    .prepare('SELECT * FROM staemme ORDER BY strain_id, name COLLATE NOCASE')
    .all()
    .map((r) => ({
      id: r.id,
      strainId: r.strain_id,
      name: r.name,
      notes: r.notes || '',
      created: r.created,
      updated: r.updated || null
    }));
}

function createStamm(db, data) {
  const d = data || {};
  const name = _stammName(d.name);
  if (!name) throw new Error('Stamm: name is required');
  const strainId = Number(d.strainId);
  if (!Number.isInteger(strainId) || !db.prepare('SELECT 1 FROM mushroom_strains WHERE id=?').get(strainId)) {
    throw new Error('Pilzsorte nicht gefunden');
  }
  try {
    const info = db
      .prepare('INSERT INTO staemme(strain_id, name, notes, created) VALUES(?, ?, ?, ?)')
      .run(strainId, name, _stammName(d.notes), new Date().toISOString());
    incrementDataVersion(db);
    return info.lastInsertRowid;
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) throw new Error('Stamm: already exists');
    throw e;
  }
}

// Umbenennen zieht die Chargen und Kulturen mit, die den alten Namen tragen —
// sonst stünde ein Tippfehler, der in der Liste korrigiert ist, weiter auf jedem
// Etikett, das danach noch gedruckt wird. Nur innerhalb derselben Sorte.
function updateStamm(db, id, data) {
  const d = data || {};
  const alt = db.prepare('SELECT * FROM staemme WHERE id=?').get(id);
  if (!alt) throw new Error('Stamm: not found');
  const fields = {};
  if (d.name !== undefined) {
    fields.name = _stammName(d.name);
    if (!fields.name) throw new Error('Stamm: name is required');
  }
  if (d.notes !== undefined) fields.notes = _stammName(d.notes);
  if (!Object.keys(fields).length) return false;
  fields.updated = new Date().toISOString();
  const cols = Object.keys(fields);
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE staemme SET ${cols.map((c) => c + '=?').join(',')} WHERE id=?`).run(
      ...cols.map((c) => fields[c]),
      id
    );
    if (fields.name && fields.name !== alt.name) {
      for (const tabelle of ['batches', 'cultures']) {
        db.prepare(`UPDATE ${tabelle} SET strain_text=? WHERE strain_id=? AND TRIM(strain_text)=? COLLATE NOCASE`).run(
          fields.name,
          alt.strain_id,
          alt.name
        );
      }
    }
    incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    if (e.message && e.message.includes('UNIQUE')) throw new Error('Stamm: already exists');
    throw e;
  }
  return true;
}

// Löschen nimmt den Stamm nur aus der Auswahl. Chargen und Kulturen behalten
// ihren Text — er steht auf Etiketten, die schon an Gläsern kleben, und eine
// Linie, die man nicht mehr ansetzt, hat trotzdem die Kulturen gemacht, die
// noch im Regal stehen.
function deleteStamm(db, id) {
  const info = db.prepare('DELETE FROM staemme WHERE id=?').run(id);
  if (info.changes > 0) incrementDataVersion(db);
  return info.changes > 0;
}

// ── Targeted queries for MCP tools (avoid full readAll) ─────
// `bagRows` is an array of {bag_id, bag_kg} for THIS batch — caller fetches
// however they want (single .all() for one batch, pre-built bagsByBatch map
// for bulk callers). `msById` is an optional Map<id, {name,kuerzel}> so bulk
// callers can avoid the per-batch SELECT against mushroom_strains.
function mapBatchRow(r, bagRows, db, msById) {
  let strainName = null,
    strainKuerzel = null,
    strainLatin = null;
  if (r.strain_id) {
    let ms = msById ? msById.get(r.strain_id) : null;
    if (!ms && db) {
      ms = db.prepare('SELECT name, kuerzel, latin FROM mushroom_strains WHERE id=?').get(r.strain_id);
    }
    if (ms) {
      strainName = ms.name;
      strainKuerzel = ms.kuerzel;
      strainLatin = ms.latin || null;
    }
  }
  const bagWeights = {};
  for (const b of bagRows) bagWeights[b.bag_id] = b.bag_kg != null ? b.bag_kg : r.bag_kg || 3;
  return {
    batchId: r.batch_id,
    species: r.species,
    strain: r.strain,
    strainId: r.strain_id || null,
    strainName,
    strainKuerzel,
    strainLatin,
    qty: r.qty,
    days: r.days,
    substrate: {
      hardwood: r.sub_hardwood,
      wheatbran: r.sub_wheatbran,
      soyhull: r.sub_soyhull || 0,
      coir: r.sub_coir || 0,
      rh: r.sub_rh,
      gypsum: r.sub_gypsum === 1
    },
    bagKg: r.bag_kg,
    batchType: r.batch_type,
    grainRh: r.grain_rh || 0,
    grainKg: r.grain_kg || 0,
    sourceId: r.source_id,
    notes: r.notes,
    strainText: r.strain_text || '',
    created: r.created,
    due: r.due,
    bags: bagRows.map((b) => b.bag_id),
    bagWeights
  };
}
function getAllBatches(db) {
  // Bulk-load bags in ONE query and group by batch_id, instead of running
  // bagStmt.all() once per batch (the audit-flagged N+1 — at 200 batches that
  // was 200 prepared statement executions just for bag info).
  const bagsByBatch = new Map();
  for (const b of db.prepare('SELECT batch_id, bag_id, bag_kg FROM bags ORDER BY batch_id, bag_id').all()) {
    let arr = bagsByBatch.get(b.batch_id);
    if (!arr) {
      arr = [];
      bagsByBatch.set(b.batch_id, arr);
    }
    arr.push(b);
  }
  // Same for mushroom_strains — used to be a per-batch SELECT inside
  // mapBatchRow; one bulk query is faster and avoids N re-prepares.
  const msById = new Map(
    db
      .prepare('SELECT id, name, kuerzel FROM mushroom_strains')
      .all()
      .map((m) => [m.id, m])
  );
  return db
    .prepare('SELECT * FROM batches ORDER BY created')
    .all()
    .map((r) => mapBatchRow(r, bagsByBatch.get(r.batch_id) || [], db, msById));
}
function getAllTasks(db) {
  return db
    .prepare('SELECT * FROM manual_tasks ORDER BY id')
    .all()
    .map((r) => ({
      id: r.id,
      text: r.text,
      priority: r.priority,
      done: r.done === 1,
      created: r.created,
      assignee: r.assignee,
      dueDate: r.due_date,
      dueTime: r.due_time,
      dueEndTime: r.due_end_time,
      description: r.description,
      // Carried so a caller can ask canUserSeeTask about the row. It was
      // missing here while readAll had it, which is precisely how the MCP
      // briefing came to hand out task text the web payload was filtering.
      private: r.private === 1,
      recurrence: r.recurrence || null,
      recurrenceUntil: r.recurrence_until || null,
      caldavUid: r.caldav_uid || null,
      sequence: r.sequence || 0
    }));
}
function getAllHarvests(db) {
  return db
    .prepare('SELECT * FROM harvests ORDER BY id')
    .all()
    .map((r) => ({
      id: r.id,
      time: r.time,
      batch: r.batch,
      bag: r.bag,
      species: r.species,
      strain: r.strain,
      grams: r.grams,
      flush: r.flush,
      quality: r.quality || null,
      notes: r.notes || null
    }));
}
function getAllCultures(db) {
  const msStmt = db.prepare('SELECT name, kuerzel FROM mushroom_strains WHERE id=?');
  return db
    .prepare('SELECT * FROM cultures ORDER BY created')
    .all()
    .map((r) => {
      let strainName = null,
        strainKuerzel = null;
      if (r.strain_id) {
        const ms = msStmt.get(r.strain_id);
        if (ms) {
          strainName = ms.name;
          strainKuerzel = ms.kuerzel;
        }
      }
      return {
        id: r.id,
        type: r.type,
        species: r.species,
        strain: r.strain,
        strainId: r.strain_id || null,
        strainName,
        strainKuerzel,
        strainText: r.strain_text || '',
        ml: r.ml || null,
        restMl: r.rest_ml == null ? null : r.rest_ml,
        stueck: r.stueck || null,
        parentId: r.parent_id,
        source: r.source,
        status: r.status,
        notes: r.notes,
        created: r.created,
        researchAt: r.research_at || null
      };
    });
}
function getScanLog(db) {
  return db
    .prepare('SELECT s.*, u.username FROM scan_log s LEFT JOIN users u ON s.user_id = u.id ORDER BY s.id')
    .all()
    .map((r) => ({
      id: r.id,
      time: r.time,
      action: r.action,
      batch: r.batch,
      bag: r.bag,
      from: r.from,
      to: r.to,
      species: r.species,
      strain: r.strain,
      reason: r.reason || null
    }));
}
function getCalendarEvents(db) {
  const assigneeMap = getAllCalendarEventAssignees(db);
  return db
    .prepare('SELECT * FROM calendar_events ORDER BY start_date')
    .all()
    .map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      startDate: r.start_date,
      endDate: r.end_date,
      allDay: r.all_day === 1,
      startTime: r.start_time,
      endTime: r.end_time,
      category: r.category,
      color: r.color,
      caldavUid: r.caldav_uid || null,
      recurrence: r.recurrence || null,
      recurrenceUntil: r.recurrence_until || null,
      teamAssignees: parseTeamAssignees(r.team_assignees),
      exceptionDates: parseExceptionDates(r.exception_dates),
      assignees: assigneeMap.get(r.id) || [],
      sequence: r.sequence || 0,
      locationId: r.location_id || null,
      pickupCapacity: r.pickup_capacity === null || r.pickup_capacity === undefined ? null : r.pickup_capacity
    }));
}
function getInventory(db, logLimit) {
  const inv = db.prepare('SELECT * FROM inventory WHERE id = 1').get();
  const logRows = logLimit
    ? db.prepare('SELECT * FROM inventory_log ORDER BY id DESC LIMIT ?').all(logLimit).reverse()
    : db.prepare('SELECT * FROM inventory_log ORDER BY id').all();
  return {
    stock: {
      hardwood: inv.stock_hardwood,
      wheatbran: inv.stock_wheatbran,
      gypsum: inv.stock_gypsum,
      grain: inv.stock_grain,
      coir: inv.stock_coir || 0,
      corn: inv.stock_corn || 0,
      calcium: inv.stock_calcium || 0,
      soyhull: inv.stock_soyhull || 0
    },
    thresholds: {
      hardwood: { minKg: inv.thresh_hardwood },
      wheatbran: { minKg: inv.thresh_wheatbran },
      gypsum: { minKg: inv.thresh_gypsum },
      grain: { minKg: inv.thresh_grain },
      coir: { minKg: inv.thresh_coir || 0 },
      corn: { minKg: inv.thresh_corn || 0 },
      calcium: { minKg: inv.thresh_calcium || 0 },
      soyhull: { minKg: inv.thresh_soyhull || 0 }
    },
    avgComposition: {
      hwPct: inv.avg_hw_pct,
      wbPct: inv.avg_wb_pct,
      rhPct: inv.avg_rh_pct,
      bagKg: inv.avg_bag_kg,
      grainBagKg: inv.avg_grain_bag_kg,
      grainRhPct: inv.avg_grain_rh_pct != null ? inv.avg_grain_rh_pct : 52
    },
    labThresholds: {
      MC: inv.lab_thresh_mc || 0,
      PD: inv.lab_thresh_pd || 0,
      LC: inv.lab_thresh_lc || 0,
      G2G: inv.lab_thresh_g2g || 0,
      GS: inv.lab_thresh_gs || 0,
      SY: inv.lab_thresh_sy || 0
    },
    bagCountFrom: inv.bag_count_from || null,
    log: logRows.map((r) => ({
      time: r.time,
      mat: r.mat,
      deltaKg: r.delta_kg,
      running: r.running,
      type: r.type,
      ref: r.ref,
      // I-22: surface acting user for audit views.
      user_id: r.user_id != null ? r.user_id : null
    }))
  };
}
function getZonesWithRacks(db) {
  const rackStmt = db.prepare(
    'SELECT id, zone_id, sort_order, created, levels, strain_id FROM racks WHERE zone_id = ? ORDER BY sort_order, id'
  );
  return db
    .prepare('SELECT * FROM zones ORDER BY sort_order, id')
    .all()
    .map((z) => ({
      id: z.id,
      name: z.name,
      role: z.role,
      color: z.color,
      sortOrder: z.sort_order,
      maxCapacity: z.max_capacity || null,
      created: z.created,
      racks: rackStmt.all(z.id).map((r) => ({
        id: r.id,
        sortOrder: r.sort_order,
        created: r.created,
        // v122: how many shelves the rack has (0 = not divided) and the species it holds.
        levels: r.levels || 0,
        strainId: r.strain_id || null
      }))
    }));
}

// ── Daily KPI Snapshot ──────────────────────────────────────
function snapshotDailyKPIs(db, { force } = {}) {
  // I-09: bucket events by lab-local day. The DB stores ISO timestamps in UTC,
  // so we need the UTC range that corresponds to local midnight..23:59:59.999.
  // `new Date('YYYY-MM-DDTHH:MM:SS')` (no Z) parses as local time; `.toISOString()`
  // converts back to UTC.
  const today = localDayString(); // YYYY-MM-DD in lab-local time

  // Skip if already snapshotted today (unless force=true for manual retake)
  const existing = db.prepare('SELECT date FROM kpi_snapshots WHERE date = ?').get(today);
  if (existing && !force) return { skipped: true, date: today };
  if (existing && force) db.prepare('DELETE FROM kpi_snapshots WHERE date = ?').run(today);

  const dayStart = new Date(today + 'T00:00:00').toISOString();
  const dayEnd = new Date(today + 'T23:59:59.999').toISOString();

  // 1. Bags created today
  const bagsCreated = db
    .prepare('SELECT COALESCE(SUM(qty), 0) AS v FROM batches WHERE created >= ? AND created <= ?')
    .get(dayStart, dayEnd).v;

  // 2-4. Materials used today (from inventory_log, type='batch')
  const matRows = db
    .prepare(
      "SELECT mat, COALESCE(SUM(ABS(delta_kg)), 0) AS v FROM inventory_log WHERE type = 'batch' AND time >= ? AND time <= ? GROUP BY mat"
    )
    .all(dayStart, dayEnd);
  const matUsed = {};
  matRows.forEach((r) => {
    matUsed[r.mat] = r.v;
  });

  // 5. Harvest today (kg)
  const harvestKg =
    db.prepare('SELECT COALESCE(SUM(grams), 0) AS v FROM harvests WHERE time >= ? AND time <= ?').get(dayStart, dayEnd)
      .v / 1000;

  // 6. Avg yield per bag (all-time) — total grams / unique bags harvested
  const yieldData = db
    .prepare('SELECT COALESCE(SUM(grams), 0) AS totalG, COUNT(DISTINCT bag) AS uniqueBags FROM harvests')
    .get();
  const avgYield = yieldData.uniqueBags > 0 ? Math.round(yieldData.totalG / yieldData.uniqueBags) : 0;

  // 7. Contamination rate (all-time) — contaminated bags / all bags placed
  const zones = db.prepare('SELECT id, role FROM zones').all();
  const contamZoneIds = zones.filter((z) => z.role === 'contaminated').map((z) => z.id);
  const allBagsPlaced = db
    .prepare("SELECT COUNT(DISTINCT bag) AS v FROM scan_log WHERE action = 'ADD' AND bag IS NOT NULL")
    .get().v;

  let contamBags = 0;
  if (contamZoneIds.length > 0) {
    // I-13: only count contaminated bags that were also ADDed to inventory.
    // Otherwise a MOVE-only bag (e.g. one that moved to CONTAM via the
    // contamination flow without ever having an explicit ADD) inflates the
    // numerator while the denominator counts ADDs only — which previously
    // made `contam_rate_pct` exceed 100%.
    const contamRows = db
      .prepare(
        `SELECT DISTINCT bag FROM scan_log WHERE bag IS NOT NULL AND (` +
          contamZoneIds.map(() => `"to" = ? OR "to" LIKE ? || ':%'`).join(' OR ') +
          `) AND bag IN (SELECT DISTINCT bag FROM scan_log WHERE action = 'ADD' AND bag IS NOT NULL)`
      )
      .all(...contamZoneIds.flatMap((id) => [id, id]));
    contamBags = contamRows.length;
  }
  const contamRate = allBagsPlaced > 0 ? +((contamBags / allBagsPlaced) * 100).toFixed(1) : 0;

  // 8. Days since last contamination
  let daysSinceContam = null;
  if (contamZoneIds.length > 0) {
    const lastContamCondition = contamZoneIds.map(() => `"to" = ? OR "to" LIKE ? || ':%'`).join(' OR ');
    const lastContam = db
      .prepare(`SELECT MAX(time) AS t FROM scan_log WHERE bag IS NOT NULL AND (${lastContamCondition})`)
      .get(...contamZoneIds.flatMap((id) => [id, id]));
    if (lastContam && lastContam.t) {
      daysSinceContam = Math.floor((Date.now() - new Date(lastContam.t).getTime()) / 864e5);
    }
  }

  // 9. Flush 2+ bags
  const flush2Plus = db
    .prepare('SELECT COUNT(*) AS v FROM (SELECT bag, MAX(flush) AS mf FROM harvests GROUP BY bag HAVING mf >= 2)')
    .get().v;

  // 10. Pipeline counts — compute current bag locations from scan_log.
  // I-14: REMOVE always wipes the bag, regardless of `from`. Previously this
  // was guarded by `bagZone[e.bag] === fromZone`, which meant a stale REMOVE
  // (replayed offline after the bag had been moved by another user) would
  // leave the bag tracked at its NEW zone — diverging from
  // getProductionPipeline (which deletes unconditionally) and from the
  // client's getStatus (rewritten in I-10 to derive from last-event-per-bag).
  // P-06: bag-zone state is maintained in-memory by appendScanEntries; we
  // just read the cached map here instead of re-scanning scan_log.
  const zoneRoleMap = {};
  zones.forEach((z) => {
    zoneRoleMap[z.id] = z.role;
  });
  const bagZoneMap = getBagZoneMap(db);
  const roleCounts = { spawn: 0, incubation: 0, fruiting: 0, contaminated: 0 };
  for (const zId of bagZoneMap.values()) {
    const role = zoneRoleMap[zId];
    if (role && roleCounts[role] !== undefined) roleCounts[role]++;
  }

  // 11. Total batches & current stock
  const totalBatches = db.prepare('SELECT COUNT(*) AS v FROM batches').get().v;
  const inv = db.prepare('SELECT stock_hardwood, stock_wheatbran, stock_grain FROM inventory WHERE id = 1').get();

  // Insert snapshot
  db.prepare(
    `INSERT INTO kpi_snapshots (
    date, bags_created, grain_used_kg, harvest_kg, hardwood_used_kg, wheatbran_used_kg,
    avg_yield_g, contam_rate_pct, contam_bags, total_bags_placed, days_since_contam,
    flush_2plus, bags_spawn, bags_incubation, bags_fruiting, bags_contaminated,
    total_batches, stock_hardwood_kg, stock_wheatbran_kg, stock_grain_kg
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    today,
    bagsCreated,
    matUsed.grain || 0,
    harvestKg,
    matUsed.hardwood || 0,
    matUsed.wheatbran || 0,
    avgYield,
    contamRate,
    contamBags,
    allBagsPlaced,
    daysSinceContam,
    flush2Plus,
    roleCounts.spawn,
    roleCounts.incubation,
    roleCounts.fruiting,
    roleCounts.contaminated,
    totalBatches,
    inv ? inv.stock_hardwood : 0,
    inv ? inv.stock_wheatbran : 0,
    inv ? inv.stock_grain : 0
  );

  return { saved: true, date: today };
}

function getKpiSnapshots(db, limit) {
  if (limit) {
    return db.prepare('SELECT * FROM kpi_snapshots ORDER BY date DESC LIMIT ?').all(limit).reverse();
  }
  return db.prepare('SELECT * FROM kpi_snapshots ORDER BY date').all();
}

// ── Contamination Report ─────────────────────────────────
/** Get contamination stats grouped by species, zone, or month */
function getContaminationReport(db, groupBy, startDate, endDate) {
  const zones = db.prepare('SELECT id, role FROM zones').all();
  const contamZoneIds = zones.filter((z) => z.role === 'contaminated').map((z) => z.id);
  if (contamZoneIds.length === 0) return { groupBy, groups: {}, totalContam: 0 };

  // Ein Körnerbeutel, der in Blöcke ging, trägt als Grund "spawn" (Scanner,
  // "Verbraucht") oder "spawn:<Charge>" (beim Anlegen einer Charge). Das ist ein
  // REMOVE mit Grund wie jeder Kontaminations-Abgang, aber kein Verlust — ohne
  // diese Ausnahme zählte jeder verbrauchte Beutel hier als Kontamination.
  // Ebenso "undo": den Grund trägt der Rückweg, mit dem die App eine
  // Verschiebung zurücknimmt (_undoMove in app.js). Ohne die Ausnahme zählte
  // jedes Rückgängig hier als Kontamination. Und "sold": ein Beutel, der an
  // einen Kunden ging (Verkauft im Beutel-Fenster), ist ebenso kein Verlust;
  // "count" auch nicht: Beutel, die beim Zählen am Laborfach fehlten.
  let rows = db
    .prepare(
      "SELECT * FROM scan_log WHERE action IN ('MOVE','REMOVE') AND reason IS NOT NULL AND reason <> 'spawn' AND reason NOT LIKE 'spawn:%' AND reason <> 'undo' AND reason <> 'sold' AND reason <> 'count' AND reason <> 'auto' ORDER BY id"
    )
    .all();
  if (startDate) rows = rows.filter((r) => r.time && r.time.slice(0, 10) >= startDate);
  if (endDate) rows = rows.filter((r) => r.time && r.time.slice(0, 10) <= endDate);

  // S-10: null-prototype accumulator. Every key here is row data — species,
  // zone name, contamination reason — and on a plain {} the key "__proto__"
  // resolves to Object.prototype, which is truthy. The initialiser is skipped,
  // the ++ lands on the prototype, and from then on every object in the
  // process inherits a NaN `count`. Object.create(null) has no such key to
  // hit, and JSON.stringify / Object.keys behave identically on it.
  const groups = Object.create(null);
  for (const r of rows) {
    let key;
    if (groupBy === 'species') key = r.species || 'unknown';
    else if (groupBy === 'zone') key = r.from || 'unknown';
    else key = r.time ? r.time.slice(0, 7) : 'unknown'; // month
    if (!groups[key]) groups[key] = { count: 0, reasons: Object.create(null) };
    groups[key].count++;
    const reason = r.reason || 'unspecified';
    groups[key].reasons[reason] = (groups[key].reasons[reason] || 0) + 1;
  }

  return { groupBy: groupBy || 'month', groups, totalContam: rows.length };
}

// ── Recipes ──────────────────────────────────────────────
/** Insert a new substrate recipe */
function insertRecipe(db, r) {
  const res = db
    .prepare(
      `INSERT INTO recipes(name, hardwood_pct, wheatbran_pct, gypsum_pct, rh_pct, notes, created, soyhull_pct,
                           calcium_pct, hydroxide_pct)
       VALUES(?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      r.name,
      r.hardwood_pct || 0,
      r.wheatbran_pct || 0,
      r.gypsum_pct || 0,
      r.rh_pct || 0,
      r.notes || null,
      r.created || new Date().toISOString(),
      r.soyhull_pct || 0,
      r.calcium_pct || 0,
      r.hydroxide_pct || 0
    );
  incrementDataVersion(db);
  return res.lastInsertRowid;
}

/** Update an existing recipe */
function updateRecipe(db, id, fields) {
  const allowed = [
    'name',
    'hardwood_pct',
    'wheatbran_pct',
    'soyhull_pct',
    'gypsum_pct',
    'calcium_pct',
    'hydroxide_pct',
    'rh_pct',
    'notes'
  ];
  const colMap = {
    name: 'name',
    hardwood_pct: 'hardwood_pct',
    wheatbran_pct: 'wheatbran_pct',
    soyhull_pct: 'soyhull_pct',
    gypsum_pct: 'gypsum_pct',
    calcium_pct: 'calcium_pct',
    hydroxide_pct: 'hydroxide_pct',
    rh_pct: 'rh_pct',
    notes: 'notes'
  };
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k) && v !== undefined) {
      sets.push(`${colMap[k]}=?`);
      vals.push(v);
    }
  }
  if (!sets.length) return;
  vals.push(id);
  db.prepare(`UPDATE recipes SET ${sets.join(',')} WHERE id=?`).run(...vals);
  incrementDataVersion(db);
}

/** Delete a recipe by id */
function deleteRecipe(db, id) {
  const info = db.prepare('DELETE FROM recipes WHERE id=?').run(id);
  if (info.changes) incrementDataVersion(db);
  return info.changes > 0;
}

// Eine Mischung, wie die App sie liest. An einer Stelle, damit Liste und
// Einzelabruf nicht auseinanderlaufen, sobald eine Spalte dazukommt.
function _mapRecipeRow(r) {
  return {
    id: r.id,
    name: r.name,
    hardwoodPct: r.hardwood_pct,
    wheatbranPct: r.wheatbran_pct,
    soyhullPct: r.soyhull_pct || 0,
    gypsumPct: r.gypsum_pct,
    calciumPct: r.calcium_pct || 0,
    hydroxidePct: r.hydroxide_pct || 0,
    rhPct: r.rh_pct,
    notes: r.notes,
    created: r.created
  };
}

/** Get all recipes */
function getAllRecipes(db) {
  // Ohne Ruecksicht auf Gross und Klein, sonst steht "anzucht" hinter "Zucht".
  return db.prepare('SELECT * FROM recipes ORDER BY name COLLATE NOCASE').all().map(_mapRecipeRow);
}

/** Get a single recipe by id */
function getRecipeById(db, id) {
  const r = db.prepare('SELECT * FROM recipes WHERE id=?').get(id);
  return r ? _mapRecipeRow(r) : null;
}

// Der Name einer Mischung, geprueft: nicht leer, hoechstens 60 Zeichen, und
// keine zweite Mischung heisst so. `ausser` ist die Mischung selbst, wenn sie
// umbenannt wird.
function _recipeNameOf(db, raw, ausser) {
  const name = String(raw == null ? '' : raw)
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) throw new Error('Mischung: Bitte einen Namen eingeben.');
  if (name.length > 60) throw new Error('Mischung: Der Name hat höchstens 60 Zeichen.');
  // UNIQUE in der Tabelle unterscheidet Groß und Klein; zwei Mischungen, die
  // sich nur darin unterscheiden, wären in der Auswahl nicht auseinanderzuhalten.
  const da = db.prepare('SELECT id FROM recipes WHERE name = ? COLLATE NOCASE').get(name);
  if (da && da.id !== ausser) throw new Error('Mischung: „' + name + '“ gibt es schon.');
  return name;
}

// Eine Mischung umbenennen. Ansaetze, die schon nach ihr gemischt sind, behalten
// den Namen, unter dem sie angesetzt wurden (recipe_label ist eine Abschrift).
function renameMixRecipe(db, id, rawName) {
  const r = db.prepare('SELECT id FROM recipes WHERE id=?').get(id);
  if (!r) return null;
  const name = _recipeNameOf(db, rawName, r.id);
  db.prepare('UPDATE recipes SET name=? WHERE id=?').run(name, r.id);
  incrementDataVersion(db);
  return getRecipeById(db, r.id);
}

// Eine Mischung wieder entfernen: das Rueckgaengig nach dem Speichern. Haengt
// ein Produkt an ihr, bleibt sie stehen, mit einem Satz statt eines SQL-Fehlers.
function removeMixRecipe(db, id) {
  if (db.prepare('SELECT 1 FROM product_components WHERE recipe_id=?').get(id)) {
    throw new Error('Mischung: Sie wird von einem Produkt verwendet und bleibt deshalb.');
  }
  return deleteRecipe(db, id);
}

// Eine neue Mischung, so wie sie im Ansatz-Formular steht. Bisher ging das nur
// über das MCP-Werkzeug; wer mit Sojaschalen mischen will, braucht die Mischung
// aber dort, wo er mischt. Kleie und Sojaschalen sind Teil der Trockenmischung,
// die Pellets der Rest; Gips, Calciumcarbonat und Calciumhydroxid kommen obendrauf.
// Gespeichert wird die ganze Mischung: wer sie später wählt, bekommt dieselben
// Zahlen wieder, statt den Kalk bei jedem Ansatz neu einzutippen.
//
// Dieselben Grenzen wie das Formular (validateMixOverride im Server), dazu die
// Soll-Feuchte als Pflicht: ohne sie lässt sich mit der Mischung nicht rechnen.
function createMixRecipe(db, d) {
  const o = d || {};
  const name = _recipeNameOf(db, o.name, null);
  const anteil = (v, feld, lo, hi) => {
    const n = v == null || v === '' ? 0 : Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      throw new Error('Mischung: ' + feld + ' liegt zwischen ' + lo + ' und ' + hi + ' %.');
    }
    return n;
  };
  const bran = anteil(o.wheatbranPct, 'Weizenkleie', 0, 95);
  const soy = anteil(o.soyhullPct, 'Sojaschalen', 0, 95);
  const gyp = anteil(o.gypsumPct, 'Gips', 0, 20);
  const calc = anteil(o.calciumPct, 'Calciumcarbonat', 0, 20);
  const hyd = anteil(o.hydroxidePct, 'Calciumhydroxid', 0, 20);
  const rh = anteil(o.rhPct, 'Soll-Feuchte', 20, 90);
  if (bran + soy >= 100) throw new Error('Mischung: Weizenkleie und Sojaschalen lassen keinen Platz für Pellets.');
  const id = insertRecipe(db, {
    name,
    hardwood_pct: 100 - bran - soy,
    wheatbran_pct: bran,
    soyhull_pct: soy,
    gypsum_pct: gyp,
    calcium_pct: calc,
    hydroxide_pct: hyd,
    rh_pct: rh
  });
  return getRecipeById(db, Number(id));
}

// ── Traceability ─────────────────────────────────────────
/** Trace lineage backwards from a batch or culture to its origin */
function traceLineageBack(db, entityType, entityId) {
  const chain = [];
  if (entityType === 'batch') {
    const batch = db.prepare('SELECT * FROM batches WHERE batch_id=?').get(entityId);
    if (!batch) return chain;
    chain.push({
      type: 'batch',
      id: batch.batch_id,
      species: batch.species,
      strain: batch.strain,
      created: batch.created
    });
    if (batch.source_id) {
      const cultureChain = traceLineageBack(db, 'culture', batch.source_id);
      chain.push(...cultureChain);
    }
  } else if (entityType === 'culture') {
    let current = db.prepare('SELECT * FROM cultures WHERE id=?').get(entityId);
    // Guard against parent-pointer cycles. Self-cycles are rejected at insert/update,
    // but legacy data or future edits could still produce a loop — break on revisit.
    const visited = new Set();
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chain.push({
        type: 'culture',
        id: current.id,
        cultureType: current.type,
        species: current.species,
        strain: current.strain,
        status: current.status,
        created: current.created
      });
      current = current.parent_id ? db.prepare('SELECT * FROM cultures WHERE id=?').get(current.parent_id) : null;
    }
  }
  return chain;
}

/** Trace lineage forward from a culture to all batches/harvests it produced */
function traceLineageForward(db, cultureId) {
  const result = { cultures: [], batches: [], harvests: [] };
  const visited = new Set();
  const queue = [cultureId];
  while (queue.length) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    const c = db.prepare('SELECT * FROM cultures WHERE id=?').get(id);
    if (c) {
      result.cultures.push({
        id: c.id,
        type: c.type,
        species: c.species,
        strain: c.strain,
        status: c.status,
        created: c.created
      });
      // Find child cultures
      const children = db.prepare('SELECT id FROM cultures WHERE parent_id=?').all(id);
      for (const child of children) queue.push(child.id);
      // Find batches sourced from this culture
      const batches = db.prepare('SELECT batch_id FROM batches WHERE source_id=?').all(id);
      for (const b of batches) {
        const batch = db.prepare('SELECT * FROM batches WHERE batch_id=?').get(b.batch_id);
        if (batch) {
          result.batches.push({
            batchId: batch.batch_id,
            species: batch.species,
            strain: batch.strain,
            batchType: batch.batch_type,
            created: batch.created,
            due: batch.due
          });
          const harvests = db.prepare('SELECT * FROM harvests WHERE batch=?').all(batch.batch_id);
          for (const h of harvests) {
            result.harvests.push({
              id: h.id,
              batch: h.batch,
              bag: h.bag,
              grams: h.grams,
              flush: h.flush,
              time: h.time
            });
          }
        }
      }
    }
  }
  return result;
}

// ── Production Pipeline ──────────────────────────────────
/** Get aggregated production pipeline overview */
function getProductionPipeline(db) {
  // Active cultures by type and status
  const cultures = db.prepare('SELECT type, status, COUNT(*) AS cnt FROM cultures GROUP BY type, status').all();
  // S-10: keyed by row data (see getContaminationReport).
  const cultureSummary = Object.create(null);
  for (const c of cultures) {
    if (!cultureSummary[c.type]) cultureSummary[c.type] = Object.create(null);
    cultureSummary[c.type][c.status] = c.cnt;
  }

  // Batches by type and phase
  const allBatches = db.prepare('SELECT batch_id, batch_type, due FROM batches').all();
  // I-09: compare against lab-local day, not UTC day. A 22:00 Berlin "due"
  // would otherwise tip into tomorrow under UTC and disappear from the ready bucket.
  const todayStr = localDayString();
  // S-10: the three known types are seeded onto a null prototype, so a row
  // whose batch_type is "__proto__" takes the `if (!batchSummary[type])`
  // branch and gets its own bucket instead of incrementing Object.prototype.
  // This one polluted silently — both branches only increment, so nothing
  // threw and the corruption showed up somewhere else entirely.
  const batchSummary = Object.assign(Object.create(null), {
    grain: { incubating: 0, ready: 0 },
    block: { incubating: 0, ready: 0 },
    liquid: { incubating: 0, ready: 0 }
  });
  for (const b of allBatches) {
    const type = b.batch_type || 'block';
    if (!batchSummary[type]) batchSummary[type] = { incubating: 0, ready: 0 };
    if (b.due && b.due.slice(0, 10) <= todayStr) batchSummary[type].ready++;
    else batchSummary[type].incubating++;
  }

  // Bags per zone with capacity
  // P-06: bag-zone map is maintained in memory; used to be a full scan_log SCAN.
  const zones = db.prepare('SELECT id, name, role, max_capacity FROM zones ORDER BY sort_order').all();
  const bagZoneMap = getBagZoneMap(db);
  const zoneCounts = Object.create(null);
  for (const zId of bagZoneMap.values()) {
    zoneCounts[zId] = (zoneCounts[zId] || 0) + 1;
  }
  const zoneOverview = zones.map((z) => ({
    id: z.id,
    name: z.name,
    role: z.role,
    bagCount: zoneCounts[z.id] || 0,
    maxCapacity: z.max_capacity,
    capacityPct: z.max_capacity ? Math.round(((zoneCounts[z.id] || 0) / z.max_capacity) * 100) : null
  }));

  return { cultures: cultureSummary, batches: batchSummary, zones: zoneOverview };
}

// ── Maintenance Log ──────────────────────────────────────
/** Schedule a maintenance task */
function insertMaintenance(db, m) {
  const res = db
    .prepare(
      'INSERT INTO maintenance_log(asset_id, zone_id, type, description, scheduled_date, notes) VALUES(?,?,?,?,?,?)'
    )
    .run(m.assetId || null, m.zoneId || null, m.type, m.description || null, m.scheduledDate || null, m.notes || null);
  incrementDataVersion(db);
  return res.lastInsertRowid;
}

/** Mark a maintenance task as completed */
function completeMaintenance(db, id, completedBy, notes) {
  db.prepare('UPDATE maintenance_log SET completed_date=?, completed_by=?, notes=COALESCE(?,notes) WHERE id=?').run(
    new Date().toISOString(),
    completedBy || null,
    notes || null,
    id
  );
  incrementDataVersion(db);
}

/** Get due/overdue maintenance tasks (not yet completed) */
function getMaintenanceDue(db) {
  return db
    .prepare('SELECT * FROM maintenance_log WHERE completed_date IS NULL ORDER BY scheduled_date')
    .all()
    .map(mapMaintenanceRow);
}

/** Get maintenance history with optional filters */
function getMaintenanceHistory(db, assetId, zoneId, limit) {
  let sql = 'SELECT * FROM maintenance_log WHERE 1=1';
  const params = [];
  if (assetId) {
    sql += ' AND asset_id=?';
    params.push(assetId);
  }
  if (zoneId) {
    sql += ' AND zone_id=?';
    params.push(zoneId);
  }
  sql += ' ORDER BY COALESCE(completed_date, scheduled_date) DESC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  return db
    .prepare(sql)
    .all(...params)
    .map(mapMaintenanceRow);
}

function mapMaintenanceRow(r) {
  return {
    id: r.id,
    assetId: r.asset_id,
    zoneId: r.zone_id,
    type: r.type,
    description: r.description,
    scheduledDate: r.scheduled_date,
    completedDate: r.completed_date,
    completedBy: r.completed_by,
    notes: r.notes
  };
}

// ── Contamination reports (audit Section 2 MVP) ─────────────
function listContaminationTypes(db, includeInactive) {
  const where = includeInactive ? '' : ' WHERE active = 1';
  return db
    .prepare(
      `SELECT id, key, name_de, name_en, name_pt, color, sort_order, active FROM contamination_types${where} ORDER BY sort_order, name_en`
    )
    .all();
}

function createContaminationReport(db, data) {
  // Idempotent on report_uuid (offline replay): a duplicate returns the existing
  // id and duplicate:true so the caller skips re-running side effects (photos,
  // auto-MOVE). Old clients omit report_uuid and keep the plain insert.
  if (data.report_uuid) {
    const stmt = db.prepare(`INSERT INTO contamination_reports
    (reported_at, user_id, bag_id, batch_id, zone_id, type_id, severity, notes, report_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(report_uuid) WHERE report_uuid IS NOT NULL DO NOTHING`);
    const r = stmt.run(
      data.reported_at || new Date().toISOString(),
      data.user_id || null,
      data.bag_id || null,
      data.batch_id || null,
      data.zone_id || null,
      data.type_id,
      data.severity || 'minor',
      data.notes || '',
      data.report_uuid
    );
    if (r.changes === 0) {
      const existing = db.prepare('SELECT id FROM contamination_reports WHERE report_uuid = ?').get(data.report_uuid);
      return { id: existing ? existing.id : null, duplicate: true };
    }
    return { id: r.lastInsertRowid, duplicate: false };
  }
  const stmt = db.prepare(`INSERT INTO contamination_reports
    (reported_at, user_id, bag_id, batch_id, zone_id, type_id, severity, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const r = stmt.run(
    data.reported_at || new Date().toISOString(),
    data.user_id || null,
    data.bag_id || null,
    data.batch_id || null,
    data.zone_id || null,
    data.type_id,
    data.severity || 'minor',
    data.notes || ''
  );
  return { id: r.lastInsertRowid, duplicate: false };
}

function addContaminationPhoto(db, reportId, photo) {
  const stmt = db.prepare(`INSERT INTO contamination_photos
    (report_id, uuid, rel_path, thumb_path, width, height, bytes, sha256, uploaded_at, uploaded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const r = stmt.run(
    reportId,
    photo.uuid,
    photo.rel_path,
    photo.thumb_path,
    photo.width || null,
    photo.height || null,
    photo.bytes,
    photo.sha256,
    photo.uploaded_at || new Date().toISOString(),
    photo.uploaded_by || null
  );
  return r.lastInsertRowid;
}

function listContaminationReports(db, filters) {
  filters = filters || {};
  const where = [];
  const params = [];
  if (filters.batchId) {
    where.push('cr.batch_id = ?');
    params.push(filters.batchId);
  }
  if (filters.bagId) {
    where.push('UPPER(cr.bag_id) = UPPER(?)');
    params.push(filters.bagId);
  }
  if (filters.typeId) {
    where.push('cr.type_id = ?');
    params.push(filters.typeId);
  }
  if (filters.severity) {
    where.push('cr.severity = ?');
    params.push(filters.severity);
  }
  if (filters.zoneId) {
    where.push('cr.zone_id = ?');
    params.push(filters.zoneId);
  }
  if (filters.startDate) {
    where.push('substr(cr.reported_at, 1, 10) >= ?');
    params.push(filters.startDate);
  }
  if (filters.endDate) {
    where.push('substr(cr.reported_at, 1, 10) <= ?');
    params.push(filters.endDate);
  }
  if (filters.status === 'open') {
    where.push('cr.resolved_at IS NULL');
  } else if (filters.status === 'resolved') {
    where.push('cr.resolved_at IS NOT NULL');
  }
  // first_photo_uuid lets the browse-list render an actual thumbnail per row
  // without a second round-trip. Correlated subquery scans contamination_photos
  // by (report_id) which already has an index from migration v36.
  const sql = `
    SELECT
      cr.id, cr.reported_at, cr.user_id, cr.bag_id, cr.batch_id, cr.zone_id,
      cr.type_id, cr.severity, cr.notes, cr.resolved_at, cr.resolution,
      ct.key AS type_key, ct.color AS type_color, ct.name_en, ct.name_de, ct.name_pt,
      u.username AS reporter,
      (SELECT COUNT(*) FROM contamination_photos WHERE report_id = cr.id) AS photo_count,
      (SELECT uuid FROM contamination_photos WHERE report_id = cr.id ORDER BY id LIMIT 1) AS first_photo_uuid
    FROM contamination_reports cr
    LEFT JOIN contamination_types ct ON ct.id = cr.type_id
    LEFT JOIN users u ON u.id = cr.user_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY cr.reported_at DESC
    LIMIT ?
  `;
  params.push(Math.min(filters.limit || 200, 500));
  return db.prepare(sql).all(...params);
}

function getContaminationReportById(db, id) {
  const report = db
    .prepare(
      `SELECT cr.*, ct.key AS type_key, ct.color AS type_color, ct.name_en, ct.name_de, ct.name_pt, u.username AS reporter
              FROM contamination_reports cr
              LEFT JOIN contamination_types ct ON ct.id = cr.type_id
              LEFT JOIN users u ON u.id = cr.user_id
              WHERE cr.id = ?`
    )
    .get(id);
  if (!report) return null;
  report.photos = db
    .prepare(
      'SELECT id, uuid, rel_path, thumb_path, width, height, bytes, uploaded_at FROM contamination_photos WHERE report_id = ? ORDER BY id'
    )
    .all(id);
  return report;
}

function getContaminationPhotoByUuid(db, uuid) {
  return db
    .prepare('SELECT id, report_id, uuid, rel_path, thumb_path, bytes FROM contamination_photos WHERE uuid = ?')
    .get(uuid);
}

function deleteContaminationReport(db, id) {
  // Photos cascade-delete via FK; caller is responsible for unlinking files on disk.
  const photos = db.prepare('SELECT rel_path, thumb_path FROM contamination_photos WHERE report_id = ?').all(id);
  db.prepare('DELETE FROM contamination_reports WHERE id = ?').run(id);
  return photos;
}

function setContaminationReportScanLogId(db, reportId, scanLogId) {
  db.prepare('UPDATE contamination_reports SET scan_log_id = ? WHERE id = ?').run(scanLogId, reportId);
}

function resolveContaminationReport(db, id, userId, resolution) {
  const r = db
    .prepare(
      `UPDATE contamination_reports
       SET resolved_at = ?, resolved_by = ?, resolution = ?
       WHERE id = ?`
    )
    .run(new Date().toISOString(), userId || null, resolution, id);
  // GET /api/data builds its ETag from data_version and 304s when it has not
  // moved, so without this the route's broadcastSSE wakes every other device,
  // they poll, get a 304, and keep showing the report as unresolved — for good.
  if (r.changes > 0) incrementDataVersion(db);
  return r.changes > 0;
}

function unresolveContaminationReport(db, id) {
  const r = db
    .prepare(
      `UPDATE contamination_reports
       SET resolved_at = NULL, resolved_by = NULL, resolution = NULL
       WHERE id = ?`
    )
    .run(id);
  if (r.changes > 0) incrementDataVersion(db);
  return r.changes > 0;
}

// ── Charge pruefen (v129) ──────────────────────────────────
// Ist ein Beutel kontaminiert, sind es die anderen seiner Charge vielleicht
// auch: gleiche Brut, gleicher Ansatz, gleicher Tag am Autoklav. Die Meldung
// oeffnet darum eine Pruefung der Charge, die fuer alle gilt (nicht je Person
// wie die Glocke) und offen bleibt, bis jemand die uebrigen Beutel angesehen
// und "Geprueft" getippt hat. Wer dabei noch einen kaputten findet, meldet ihn
// wie jeden anderen; die offene Pruefung zaehlt ihn mit.

// Die Beutel einer Charge, die noch im Bestand stehen. Die Kennungen kommen aus
// bags und aus dem Scan-Log: aeltere Chargen haben nicht jeden Beutel in bags.
// Ein Beutel ohne Platz (SQL_OHNE_PLATZ) steht auch da: seit #887 und #891 jeder
// einer neuen Charge, bis jemand ihn ins Fach scannt.
function batchStockBags(db, batchId) {
  if (!batchId) return [];
  const imRegal = getStockBagZoneMap(db);
  const ohnePlatz = new Set(
    db
      .prepare(`SELECT b.bag_id FROM bags b WHERE b.batch_id = ? AND ${SQL_OHNE_PLATZ}`)
      .all(batchId)
      .map((r) => r.bag_id)
  );
  const ids = db
    .prepare(
      `SELECT bag_id AS bag FROM bags WHERE batch_id = ?
       UNION SELECT bag FROM scan_log WHERE batch = ? AND bag IS NOT NULL`
    )
    .all(batchId, batchId)
    .map((r) => r.bag);
  return ids.filter((b) => imRegal.has(b) || ohnePlatz.has(b));
}

// Die Charge eines Beutels: aus der Meldung, sonst aus bags, sonst aus dem Log.
function batchOfBag(db, bagId) {
  if (!bagId) return null;
  const b = db.prepare('SELECT batch_id FROM bags WHERE bag_id = ?').get(bagId);
  if (b) return b.batch_id;
  const s = db
    .prepare('SELECT batch FROM scan_log WHERE bag = ? AND batch IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get(bagId);
  return s ? s.batch : null;
}

// Eine Meldung ueber die Charge: oeffnet die Pruefung oder zaehlt eine offene
// hoch. Steht von der Charge nichts mehr da, gibt es nichts anzusehen, und es
// bleibt bei null. Gibt { id, batchId, left, opened } zurueck; opened heisst,
// die Pruefung ist neu (dann laeutet die Glocke). Laeuft in der Transaktion
// der Meldung, also ohne eigene.
//
// `gemeldet`: die Beutel dieser Meldung. Sie zaehlen nicht zu denen, die noch
// anzusehen sind, auch wenn sie noch stehen (auto_move: false); sonst hiesse
// es "die anderen 4 Beutel", und der kaputte waere einer davon.
function openBatchCheck(db, batchId, userId, gemeldet = []) {
  if (!batchId) return null;
  const ohne = new Set(gemeldet.filter(Boolean).map((b) => String(b).toUpperCase()));
  const left = batchStockBags(db, batchId).filter((b) => !ohne.has(String(b).toUpperCase())).length;
  const now = new Date().toISOString();
  const offen = db.prepare('SELECT id FROM batch_checks WHERE batch_id = ? AND checked_at IS NULL').get(batchId);
  if (offen) {
    db.prepare('UPDATE batch_checks SET reports = reports + 1, last_report = ? WHERE id = ?').run(now, offen.id);
    incrementDataVersion(db);
    return { id: offen.id, batchId, left, opened: false };
  }
  if (!left) return null;
  const info = db
    .prepare('INSERT INTO batch_checks(batch_id, opened_at, opened_by, reports, last_report) VALUES(?, ?, ?, 1, ?)')
    .run(batchId, now, userId || null, now);
  incrementDataVersion(db);
  return { id: Number(info.lastInsertRowid), batchId, left, opened: true };
}

// Die offenen Pruefungen, die neueste Meldung zuerst. Wo die Beutel stehen,
// rechnet der Browser aus dem Scan-Log, wie fuer die Faecher.
function listBatchChecks(db) {
  return db
    .prepare(
      `SELECT id, batch_id AS batchId, opened_at AS openedAt, reports, last_report AS lastReport
         FROM batch_checks WHERE checked_at IS NULL ORDER BY last_report DESC, id DESC`
    )
    .all();
}

// Die Glocke zu einer Pruefung, bei allen: weg, wenn sie zu ist; mit undo
// wieder da. Gelesen bleibt sie.
//
// Zurueck kommen nur die Glocken dieser Pruefung (`check`, ihre Zeile): die ab
// ihrer Oeffnung entstanden, und vor der einer spaeteren derselben Charge.
// Sonst kaemen die einer frueheren, laengst geprueften mit, und jeder haette
// zwei Glocken fuer eine offene Pruefung.
function _batchCheckGlocke(db, batchId, undo, check) {
  if (!undo) {
    db.prepare(
      `UPDATE notifications SET dismissed = 1, read = 1
        WHERE type = 'batch_check' AND link_type = 'batch_check' AND link_id = ?`
    ).run(batchId);
    return;
  }
  const bis = db
    .prepare('SELECT MIN(opened_at) AS t FROM batch_checks WHERE batch_id = ? AND opened_at > ?')
    .get(batchId, check.opened_at).t;
  db.prepare(
    `UPDATE notifications SET dismissed = 0
      WHERE type = 'batch_check' AND link_type = 'batch_check' AND link_id = ?
        AND created >= ? AND (? IS NULL OR created < ?)`
  ).run(batchId, check.opened_at, bis, bis);
}

// "Geprueft": die Pruefung ist zu, fuer alle. undo=true macht sie wieder auf,
// solange fuer die Charge nicht schon eine neue offen ist (dann zaehlt die).
// Gibt true zurueck, wenn sich etwas geaendert hat.
function closeBatchCheck(db, id, userId, undo = false) {
  const row = db.prepare('SELECT * FROM batch_checks WHERE id = ?').get(id);
  if (!row) return false;
  let r;
  if (undo) {
    if (row.checked_at == null) return false;
    const neu = db.prepare('SELECT 1 FROM batch_checks WHERE batch_id = ? AND checked_at IS NULL').get(row.batch_id);
    if (neu) return false;
    r = db.prepare('UPDATE batch_checks SET checked_at = NULL, checked_by = NULL, how = NULL WHERE id = ?').run(id);
  } else {
    r = db
      .prepare(
        "UPDATE batch_checks SET checked_at = ?, checked_by = ?, how = 'checked' WHERE id = ? AND checked_at IS NULL"
      )
      .run(new Date().toISOString(), userId || null, id);
  }
  if (!r.changes) return false;
  _batchCheckGlocke(db, row.batch_id, undo, row);
  incrementDataVersion(db);
  return true;
}

// Steht von einer Charge kein Beutel mehr da (alle geerntet, ausgebucht oder
// ebenfalls kontaminiert), ist nichts mehr anzusehen: die Pruefung schliesst
// sich selbst. Laeuft mit den anderen regelmaessigen Pruefungen.
function closeEmptyBatchChecks(db) {
  let n = 0;
  for (const c of listBatchChecks(db)) {
    if (batchStockBags(db, c.batchId).length) continue;
    db.prepare("UPDATE batch_checks SET checked_at = ?, how = 'empty' WHERE id = ? AND checked_at IS NULL").run(
      new Date().toISOString(),
      c.id
    );
    _batchCheckGlocke(db, c.batchId, false);
    n++;
  }
  if (n) incrementDataVersion(db);
  return n;
}

// R-23: classifier for `Error.message` strings — true if the message comes
// from a known validator and is safe to forward to the client as a 400, false
// for anything else (which should be logged + returned as a generic 500).
//
// The previous implementation was a substring regex
// (`/required|invalid|must be|not found|already|duplicate|too short|too long|cannot|constraint/i`)
// that matched SQLite messages like
// "SQLITE_CONSTRAINT: UNIQUE constraint failed: users.username" and forwarded
// the schema details to clients. The allowlist is curated from every
// `throw new Error(...)` call site in db.js + photo handling in server.js —
// anything not matching falls through to the 500 branch by design.
const SAFE_ERROR_PREFIXES = [
  // Lookups — db.js
  'Batch not found:',
  'Culture not found:',
  'Zone not found:',
  'Rack not found:',
  'batch not found:',
  // Conflicts — db.js
  'Zone already exists:',
  'Username conflicts with existing user:',
  'caldav:',
  'Rack already exists:',
  'A batch with ID ',
  'A culture with ID ',
  'A bag with ID ',
  'Unknown zone:',
  // Validation — db.js
  'invalid material:',
  'project doc:',
  'Invalid culture parent:',
  'Substrate composition must total',
  // Mischen — computeMixBatch. Seit die Anteile im Ansatz-Formular eintippbar
  // sind, sind das erreichbare Tippfehler und keine Programmfehler mehr: ohne
  // sie hier läse der Mischende "Internal server error" statt zu erfahren, dass
  // 6 % Zielfeuchte unter der Restfeuchte der Sackware liegen.
  'Zielfeuchte ',
  'Zielmenge muss',
  'Kleie, Maismehl und Sojaschalen ergeben ',
  // Eine neue Mischung aus dem Ansatz-Formular (createMixRecipe).
  'Mischung: ',
  'Restfeuchte zu hoch',
  // Sterilisierzeit am Ansatz, pH an der Charge: beides eingetippt.
  'Sterilisierzeit ',
  'pH ',
  'Zone has ',
  'Rack has ',
  'Zone name ',
  'Cannot delete:',
  // Release for sale — db.js. Operator-facing on purpose: "release mode is off"
  // and "species required" are the two things worth reading back at the scale,
  // and a generic message there would leave a packed crate unexplained.
  'addHarvestRelease:',
  // Photo upload — server.js (every message is prefixed `photo:`)
  'photo:',
  // Stämme je Pilzsorte — "gibt es schon" soll am Telefon ankommen, nicht als
  // "Internal server error".
  'Stamm:',
  // Laborbuch — Versuche, Gefäße und Notizen. Ein Code, den es schon gibt, oder
  // ein Ausgang, den es nicht gibt, ist eine Auskunft, kein Serverfehler.
  'lab:',
  // Forschungsproben: jede Meldung sagt in Worten, was nicht geht.
  'Probe:'
];

const SAFE_ERROR_BARE = new Set([
  'Dieses alte Etikett kennt die App nicht.',
  'qty must be >= 1',
  'days must be >= 1',
  'grams must be >= 0',
  'order must be an array',
  'mat and name are required',
  'Pilzsorte nicht gefunden',
  'Culture parent_id must not equal its own id (self-cycle rejected)',
  'Name ist Pflichtfeld',
  'Kürzel ist Pflichtfeld',
  'Kürzel already taken',
  'Username already exists'
]);

function isSafeError(msg) {
  const s = String(msg || '');
  if (!s) return false;
  if (SAFE_ERROR_BARE.has(s)) return true;
  return SAFE_ERROR_PREFIXES.some((p) => s.startsWith(p));
}

// ════════════════════════════════════════════════════════════════════
// Order hub (Phase 0) — sales channels → products → production demand.
// See ORDERS_HUB_DESIGN.md. All timestamps are ISO-8601 TEXT; booleans INTEGER.
// ════════════════════════════════════════════════════════════════════

function _lcEmail(s) {
  const e = (s == null ? '' : String(s)).trim().toLowerCase();
  return e || null;
}

// ── Products + components ──
function listProducts(db, { activeOnly = false } = {}) {
  const where = activeOnly ? 'WHERE active = 1' : '';
  return db
    .prepare(
      `SELECT id, sku, name, category, species, strain, active, notes, created,
              stock, lead_days AS leadDays, prod_type AS prodType
       FROM products ${where} ORDER BY name COLLATE NOCASE`
    )
    .all();
}

function getProduct(db, id) {
  const p = db
    .prepare(
      `SELECT id, sku, name, category, species, strain, active, notes, created,
              stock, lead_days AS leadDays,
              prod_type AS prodType, prod_species AS prodSpecies, prod_strain AS prodStrain,
              prod_days AS prodDays, prod_bag_kg AS prodBagKg, prod_substrate AS prodSubstrate,
              prod_hardwood_pct AS prodHardwoodPct, prod_wheatbran_pct AS prodWheatbranPct,
              prod_coir_pct AS prodCoirPct, prod_gypsum AS prodGypsum, prod_rh_pct AS prodRhPct,
              prod_grain_kg AS prodGrainKg, prod_grain_rh_pct AS prodGrainRhPct
       FROM products WHERE id = ?`
    )
    .get(id);
  if (!p) return null;
  // Per-unit raw-material need (dry kg) so the catalog/editor can preview it.
  p.materialNeed = computeProductMaterialNeed(p);
  return p;
}

function upsertProduct(db, p) {
  if (!p || !p.name) throw new Error('upsertProduct: name required');
  const now = new Date().toISOString();
  let id = p.id;
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  const f = {
    sku: p.sku || null,
    name: p.name,
    category: p.category || null,
    species: p.species || null,
    strain: p.strain || null,
    active: p.active === 0 ? 0 : 1,
    notes: p.notes || '',
    stock: num(p.stock, 0),
    leadDays: num(p.leadDays, 0),
    prodType: p.prodType || 'buy',
    prodSpecies: p.prodSpecies || null,
    prodStrain: p.prodStrain || null,
    prodDays: num(p.prodDays, 14),
    prodBagKg: num(p.prodBagKg, 0),
    prodSubstrate: p.prodSubstrate || null,
    prodHardwoodPct: num(p.prodHardwoodPct, 0),
    prodWheatbranPct: num(p.prodWheatbranPct, 0),
    prodCoirPct: num(p.prodCoirPct, 0),
    prodGypsum: p.prodGypsum ? 1 : 0,
    prodRhPct: num(p.prodRhPct, 0),
    prodGrainKg: num(p.prodGrainKg, 0),
    prodGrainRhPct: num(p.prodGrainRhPct, 52)
  };
  const vals = [
    f.sku,
    f.name,
    f.category,
    f.species,
    f.strain,
    f.active,
    f.notes,
    f.stock,
    f.leadDays,
    f.prodType,
    f.prodSpecies,
    f.prodStrain,
    f.prodDays,
    f.prodBagKg,
    f.prodSubstrate,
    f.prodHardwoodPct,
    f.prodWheatbranPct,
    f.prodCoirPct,
    f.prodGypsum,
    f.prodRhPct,
    f.prodGrainKg,
    f.prodGrainRhPct
  ];
  if (id) {
    db.prepare(
      `UPDATE products SET sku=?, name=?, category=?, species=?, strain=?, active=?, notes=?, stock=?, lead_days=?,
        prod_type=?, prod_species=?, prod_strain=?, prod_days=?, prod_bag_kg=?, prod_substrate=?,
        prod_hardwood_pct=?, prod_wheatbran_pct=?, prod_coir_pct=?, prod_gypsum=?, prod_rh_pct=?,
        prod_grain_kg=?, prod_grain_rh_pct=? WHERE id=?`
    ).run(...vals, id);
  } else {
    const info = db
      .prepare(
        `INSERT INTO products(sku,name,category,species,strain,active,notes,stock,lead_days,
          prod_type,prod_species,prod_strain,prod_days,prod_bag_kg,prod_substrate,
          prod_hardwood_pct,prod_wheatbran_pct,prod_coir_pct,prod_gypsum,prod_rh_pct,
          prod_grain_kg,prod_grain_rh_pct,created)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(...vals, now);
    id = info.lastInsertRowid;
  }
  incrementDataVersion(db);
  return id;
}

function deleteProduct(db, id) {
  const info = db.prepare('DELETE FROM products WHERE id = ?').run(id);
  incrementDataVersion(db);
  return info.changes;
}

// ── Per-product production spec → raw-material need ──────────
// Returns dry-kg consumed per ONE unit, keyed to the shared inventory ledger
// (grain/hardwood/wheatbran/gypsum/coir). Mirrors the batch (charge) hydration
// math in computeBatchMaterialDeltas so the order-hub and the Chargen agree.
function computeProductMaterialNeed(p) {
  const need = { grain: 0, hardwood: 0, wheatbran: 0, gypsum: 0, coir: 0 };
  if (!p) return need;
  const num = (v) => (Number.isFinite(+v) ? +v : 0);
  const type = p.prodType || 'buy';
  // Substrate part (block + all-in-one)
  if (type === 'block' || type === 'allinone') {
    const bagKg = num(p.prodBagKg);
    const rh = num(p.prodRhPct);
    const dry = rh > 0 ? bagKg * (1 - rh / 100) : bagKg;
    if ((p.prodSubstrate || 'holzkleie') === 'cvg') {
      const coirPct = num(p.prodCoirPct) || 100;
      need.coir += dry * (coirPct / 100);
    } else {
      need.hardwood += dry * (num(p.prodHardwoodPct) / 100);
      need.wheatbran += dry * (num(p.prodWheatbranPct) / 100);
    }
    if (p.prodGypsum) need.gypsum += dry * 0.01;
  }
  // Grain spawn part (grain + all-in-one)
  if (type === 'grain' || type === 'allinone') {
    const gKg = num(p.prodGrainKg);
    const gRh = p.prodGrainRhPct != null ? num(p.prodGrainRhPct) : 52;
    need.grain += gRh > 0 ? gKg * (1 - gRh / 100) : gKg;
  }
  return need;
}

// ── Channel ↔ product mapping ──
function resolveProductId(db, channel, channelSku, listingId) {
  const row = db
    .prepare(
      `SELECT product_id AS productId FROM product_channel_map
       WHERE channel = ? AND product_id IS NOT NULL
         AND ( (channel_sku IS NOT NULL AND channel_sku = ?) OR (listing_id IS NOT NULL AND listing_id = ?) )
       LIMIT 1`
    )
    .get(channel, channelSku || null, listingId || null);
  return row ? row.productId : null;
}

function mapListing(db, { channel, channelSku, listingId, productId, title } = {}) {
  if (!channel) throw new Error('mapListing: channel required');
  const now = new Date().toISOString();
  // Remember the mapping for future auto-resolution — only meaningful when a
  // sku or listing id is present (manual/title-only lines have neither).
  if (channelSku || listingId) {
    // ⚠️ The ON CONFLICT below cannot carry this on its own. SQLite counts NULLs
    // as distinct in a UNIQUE index, so (channel, 'SKU-1001', NULL) never collides
    // with itself and re-mapping a mistyped SKU *added* a second row instead of
    // correcting the first. Both rows then answered for one article number, and
    // resolveProductId takes whichever one SQLite hands back first, so the
    // correction could lose to the mistake it was meant to replace and the order
    // line be made as the wrong product. `IS` is null-safe equality, which `=`
    // is not.
    //
    // In one transaction: the delete and the insert are a single correction, and
    // a crash between them would leave the article mapped to nothing at all,
    // which is worse than the duplicate this replaces: an ordered line then
    // resolves to no product and drops out of the production plan entirely,
    // rather than landing on one of two.
    // A savepoint rather than BEGIN, which is what the rest of this file uses:
    // it nests, so a caller that already holds a transaction does not turn this
    // into "cannot start a transaction within a transaction" one day.
    withSavepoint(db, 'mt_map', () => {
      db.prepare('DELETE FROM product_channel_map WHERE channel = ? AND channel_sku IS ? AND listing_id IS ?').run(
        channel,
        channelSku || null,
        listingId || null
      );
      db.prepare(
        `INSERT INTO product_channel_map(channel, channel_sku, listing_id, product_id, created)
         VALUES(?,?,?,?,?)
         ON CONFLICT(channel, channel_sku, listing_id) DO UPDATE SET product_id = excluded.product_id`
      ).run(channel, channelSku || null, listingId || null, productId || null, now);
    });
  }
  // Back-resolve currently-unmapped order items for this listing group.
  if (productId && (channelSku || listingId)) {
    // Identified by sku/listing → resolve all matching lines in the channel.
    db.prepare(
      `UPDATE order_items SET product_id = ?
       WHERE product_id IS NULL
         AND ( (channel_sku IS NOT NULL AND channel_sku = ?) OR (listing_id IS NOT NULL AND listing_id = ?) )
         AND order_id IN (SELECT id FROM orders WHERE channel = ?)`
    ).run(productId, channelSku || null, listingId || null, channel);
  } else if (productId && title) {
    // No sku/listing (e.g. a manual entry) → resolve by exact title in the channel.
    db.prepare(
      `UPDATE order_items SET product_id = ?
       WHERE product_id IS NULL AND channel_sku IS NULL AND listing_id IS NULL AND title IS ?
         AND order_id IN (SELECT id FROM orders WHERE channel = ?)`
    ).run(productId, title, channel);
  }
  incrementDataVersion(db);
}

/**
 * The standing article ↔ listing mappings of one channel.
 *
 * listUnmappedItems() answers a different question — which *ordered* lines still
 * need a product — and for a long while it was the only way into
 * product_channel_map, because the screen was built around it. That left the
 * first order for any article unresolvable by construction: a line finds its
 * product only through a mapping, and the mapping could only be made once a line
 * had already arrived without one.
 */
function listChannelMappings(db, channel) {
  return db
    .prepare(
      `SELECT m.id, m.channel, m.channel_sku AS channelSku, m.listing_id AS listingId,
              m.product_id AS productId, p.name AS productName, p.active AS productActive
         FROM product_channel_map m
         LEFT JOIN products p ON p.id = m.product_id
        WHERE m.channel = ?
        ORDER BY m.channel_sku IS NULL, m.channel_sku, m.listing_id`
    )
    .all(channel);
}

function listUnmappedItems(db) {
  return db
    .prepare(
      `SELECT o.channel, oi.channel_sku AS channelSku, oi.listing_id AS listingId, oi.title,
              SUM(oi.qty) AS qty, COUNT(*) AS lines
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE oi.product_id IS NULL AND o.status NOT IN ('shipped','cancelled')
       GROUP BY o.channel, oi.channel_sku, oi.listing_id, oi.title
       ORDER BY qty DESC`
    )
    .all();
}

// One-way identifier for the erasure suppression list. The marketplace handle
// names a person, so it is never stored back in the clear — only enough to
// recognise the same buyer arriving on a later sync.
function _identityHash(channel, handle) {
  return crypto
    .createHash('sha256')
    .update(String(channel) + '|' + String(handle))
    .digest('hex');
}
// Has this identity been erased on request? Returns the tombstoned customer id
// (which may be null if the row was since removed) or undefined when not erased.
function isIdentityErased(db, channel, handle) {
  if (!channel || !handle) return undefined;
  const row = db
    .prepare('SELECT customer_id FROM erased_identities WHERE channel = ? AND handle_hash = ?')
    .get(channel, _identityHash(channel, handle));
  return row ? row.customer_id : undefined;
}

// ── Customers (dedup + rolled-up stats) ──
function upsertCustomerFromOrder(db, o) {
  const email = _lcEmail(o.customerEmail);
  const handle = o.buyerHandle ? String(o.buyerHandle).trim() : email; // eBay masks email → username fallback
  const now = new Date().toISOString();
  // An erased buyer ordering again must not resurrect the old identity. Re-point
  // at the tombstoned customer and leave its PII columns alone — writing the name
  // back is exactly what made the erase temporary. A genuinely new order still
  // gets fulfilled: upsertOrder keeps the ship_* fields it needs for THIS order.
  const erasedId = isIdentityErased(db, o.channel, handle);
  if (erasedId !== undefined) return erasedId;
  // Nothing to identify and nothing to call them: no customer. Without this the
  // insert below would mint a fresh nameless row for every such order, none of
  // which can ever be matched again — and a channel that deliberately imports no
  // personal data (Billbee) would fill the customer list with one blank stranger
  // per order. An order without a customer is fine: customer_id is nullable and
  // the hub shows a dash.
  if (!handle && !email && !o.customerName) return null;
  // A channel that brings a name only for display (Billbee, for the packing
  // list) has nothing to match a customer on, so every sync would mint another
  // one. The name stays on the order row; no customer is built from it.
  if (o.noCustomerRecord) return null;
  let customerId = null;
  if (handle) {
    const idn = db
      .prepare('SELECT customer_id AS id FROM customer_identities WHERE channel = ? AND handle = ?')
      .get(o.channel, handle);
    if (idn) customerId = idn.id;
  }
  if (!customerId && email) {
    const c = db.prepare('SELECT id FROM customers WHERE email = ?').get(email);
    if (c) customerId = c.id;
  }
  if (!customerId) {
    const info = db
      .prepare(
        `INSERT INTO customers(email, name, country, first_channel, first_order, last_order, order_count, total_spent, currency, notes, created)
         VALUES(?,?,?,?,?,?,0,0,?,?,?)`
      )
      .run(
        email,
        o.customerName || null,
        o.shipCountry || null,
        o.channel,
        o.orderDate || now,
        o.orderDate || now,
        o.currency || null,
        '',
        now
      );
    customerId = info.lastInsertRowid;
  }
  if (handle) {
    db.prepare('INSERT OR IGNORE INTO customer_identities(customer_id, channel, handle, created) VALUES(?,?,?,?)').run(
      customerId,
      o.channel,
      handle,
      now
    );
  }
  return customerId;
}

function recomputeCustomerStats(db, customerId) {
  if (!customerId) return;
  const agg = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS spent,
              MIN(order_date) AS first, MAX(order_date) AS last
       FROM orders WHERE customer_id = ? AND status != 'cancelled'`
    )
    .get(customerId);
  db.prepare(
    'UPDATE customers SET order_count = ?, total_spent = ?, first_order = COALESCE(?, first_order), last_order = COALESCE(?, last_order) WHERE id = ?'
  ).run(agg.cnt, agg.spent, agg.first, agg.last, customerId);
}

function listCustomers(db, { limit = 200 } = {}) {
  const lim = Math.max(1, Math.min(1000, parseInt(limit, 10) || 200));
  return db
    .prepare(
      `SELECT c.id, c.email, c.name, c.country, c.first_channel AS firstChannel,
              c.first_order AS firstOrder, c.last_order AS lastOrder,
              c.order_count AS orderCount, c.total_spent AS totalSpent, c.currency,
              c.erased_at AS erasedAt,
              (SELECT GROUP_CONCAT(DISTINCT ci.channel) FROM customer_identities ci WHERE ci.customer_id = c.id) AS channels
       FROM customers c ORDER BY c.total_spent DESC, c.order_count DESC LIMIT ?`
    )
    .all(lim);
}

function mergeCustomers(db, primaryId, secondaryId) {
  if (!primaryId || !secondaryId || primaryId === secondaryId) return;
  db.prepare('UPDATE orders SET customer_id = ? WHERE customer_id = ?').run(primaryId, secondaryId);
  db.prepare('UPDATE OR IGNORE customer_identities SET customer_id = ? WHERE customer_id = ?').run(
    primaryId,
    secondaryId
  );
  db.prepare('DELETE FROM customer_identities WHERE customer_id = ?').run(secondaryId);
  db.prepare('DELETE FROM customers WHERE id = ?').run(secondaryId);
  recomputeCustomerStats(db, primaryId);
  incrementDataVersion(db);
}

// Resolve a per-channel buyer handle (eBay username, Etsy buyer id, or an email)
// to the deduped customer row. Entry point for an account-closure notification,
// which identifies the person only by their platform handle.
function findCustomerByIdentity(db, channel, handle) {
  if (!channel || !handle) return null;
  const h = String(handle).trim();
  if (!h) return null;
  const idn = db
    .prepare('SELECT customer_id AS id FROM customer_identities WHERE channel = ? AND handle = ?')
    .get(channel, h);
  if (idn) return idn.id;
  const c = db.prepare('SELECT id FROM customers WHERE email = ?').get(_lcEmail(h));
  return c ? c.id : null;
}

// Erasure for a deletion request (GDPR Art. 17, or an eBay account-closure
// notification). Strips the personal data — name, email, address, phone, and the
// raw channel payloads that embed all of it — from the customer and every order
// they placed, but keeps the rows and their aggregates so revenue and channel
// statistics stay intact. label_url goes too: that PDF renders the full shipping
// address. Idempotent — running it twice is a no-op.
function eraseCustomer(db, customerId) {
  if (!customerId) return { orders: 0, found: false, subject: null };
  const now = new Date().toISOString();
  // Captured before the write and handed back so the caller's audit line can name
  // the subject. Afterwards nothing in the database resolves this id to a person,
  // which is the point — but it also means the log is the only remaining record.
  const before = db.prepare('SELECT name, email FROM customers WHERE id = ?').get(customerId);
  if (!before) return { orders: 0, found: false, subject: null };
  const subject = before.name || before.email || null;
  // All of it or none of it. Four unwrapped writes meant a SQLITE_BUSY from the
  // concurrent sync writer part-way through could leave the addresses destroyed
  // while the name still identified the person — and the caller's audit line is
  // never reached on the throw, so nothing would record that data was lost.
  db.exec('BEGIN');
  try {
    // Suppression list BEFORE the identities are dropped: hash each handle so a
    // later sync recognises this buyer without us keeping anything that names
    // them. Without it, upsertCustomerFromOrder cannot match the person, inserts
    // a second customer, and the next poll repopulates the PII we just removed.
    const ins = db.prepare(
      'INSERT OR REPLACE INTO erased_identities(channel, handle_hash, customer_id, erased_at) VALUES(?,?,?,?)'
    );
    for (const r of db.prepare('SELECT channel, handle FROM customer_identities WHERE customer_id = ?').all(customerId))
      ins.run(r.channel, _identityHash(r.channel, r.handle), customerId, now);
    // The email is an identity too — an order arriving with it must not rebuild
    // the customer either.
    const cur = db.prepare('SELECT email FROM customers WHERE id = ?').get(customerId);
    if (cur && cur.email) {
      for (const ch of db.prepare('SELECT DISTINCT channel FROM orders WHERE customer_id = ?').all(customerId))
        ins.run(ch.channel, _identityHash(ch.channel, cur.email), customerId, now);
    }
    // provider_parcel_id and the tracking fields are live handles: they resolve
    // the recipient's name and address at Sendcloud and at the carrier, and
    // `error` echoes the address verbatim on a validation failure. Tracking is
    // kept only while a parcel is still moving — stranding an in-flight delivery
    // helps nobody — and goes as soon as it is delivered.
    db.prepare(
      `UPDATE shipments SET label_url = NULL, provider_parcel_id = NULL, error = NULL
         WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)`
    ).run(customerId);
    db.prepare(
      `UPDATE shipments SET tracking_number = NULL, tracking_url = NULL
         WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)
           AND (status IS NULL OR status IN ('delivered','cancelled','error'))`
    ).run(customerId);
    const orders = db
      .prepare(
        `UPDATE orders SET customer_name = NULL, customer_email = NULL, raw_json = NULL,
              ship_name = NULL, ship_company = NULL, ship_street = NULL, ship_house = NULL,
              ship_address2 = NULL, ship_city = NULL, ship_postal = NULL, ship_phone = NULL
       WHERE customer_id = ?`
      )
      .run(customerId).changes;
    // email is UNIQUE, but SQLite allows many NULLs — erased rows never collide.
    // erased_at is what stops the sync path writing the PII back.
    db.prepare("UPDATE customers SET email = NULL, name = NULL, notes = '', erased_at = ? WHERE id = ?").run(
      now,
      customerId
    );
    db.prepare('DELETE FROM customer_identities WHERE customer_id = ?').run(customerId);
    incrementDataVersion(db);
    db.exec('COMMIT');
    return { orders, found: true, subject };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ── Orders (idempotent ingestion) ──
function _insertOrderItems(db, orderId, channel, items) {
  const ins = db.prepare(
    'INSERT INTO order_items(order_id, channel_sku, listing_id, title, qty, product_id, unit_price) VALUES(?,?,?,?,?,?,?)'
  );
  for (const it of items || []) {
    const productId = it.productId || resolveProductId(db, channel, it.channelSku, it.listingId);
    ins.run(
      orderId,
      it.channelSku || null,
      it.listingId || null,
      it.title || null,
      it.qty || 1,
      productId || null,
      it.unitPrice != null ? it.unitPrice : null
    );
  }
}

function upsertOrder(db, o) {
  if (!o || !o.channel || o.channelOrderId == null) throw new Error('upsertOrder: channel + channelOrderId required');
  const now = new Date().toISOString();
  const coid = String(o.channelOrderId);
  const customerId = upsertCustomerFromOrder(db, o);
  const existing = db
    .prepare('SELECT id, status FROM orders WHERE channel = ? AND channel_order_id = ?')
    .get(o.channel, coid);
  let orderId;
  // An erased customer's PII must not come back on the next sync. The columns
  // below are written unconditionally (customer_name/email/raw_json) or through
  // COALESCE (ship_*), and COALESCE takes the incoming value precisely because
  // the erase left the column NULL — so without this the erase lasted until the
  // next poll. Everything non-identifying (status, totals, dates, weight) still
  // syncs normally, so revenue and fulfilment state stay correct.
  const erased = customerId
    ? !!(db.prepare('SELECT erased_at FROM customers WHERE id = ?').get(customerId) || {}).erased_at
    : false;
  const raw = erased ? null : o.raw != null ? JSON.stringify(o.raw) : null;
  const cName = erased ? null : o.customerName || null;
  const cEmail = erased ? null : _lcEmail(o.customerEmail);
  // Structured ship-to address from the channel, so synced orders are ready to
  // label without manual entry. null values preserve any existing/edited value.
  const sName = erased ? null : o.shipName || null,
    sCompany = erased ? null : o.shipCompany || null,
    sStreet = erased ? null : o.shipStreet || null,
    sHouse = erased ? null : o.shipHouse || null,
    sAddr2 = erased ? null : o.shipAddress2 || null,
    sCity = erased ? null : o.shipCity || null,
    sPostal = erased ? null : o.shipPostal || null,
    sPhone = erased ? null : o.shipPhone || null,
    sWeight = o.shipWeightG != null && o.shipWeightG !== '' ? o.shipWeightG : null;
  if (existing) {
    orderId = existing.id;
    // Don't let a channel re-sync downgrade locally-advanced progress. Channels
    // only emit 'new' (unshipped) or the terminal 'shipped'/'cancelled'; a local
    // 'in_production'/'ready'/'shipped' must survive the next sync. Terminal
    // channel states stay authoritative; an incoming 'new' never overwrites a
    // higher local rank (null → COALESCE keeps the current status).
    const _rank = { new: 0, in_production: 1, ready: 2, shipped: 3, cancelled: 3 };
    const _incoming = o.status || null;
    let _nextStatus;
    if (_incoming === 'shipped' || _incoming === 'cancelled') _nextStatus = _incoming;
    else if (_incoming && (_rank[_incoming] || 0) >= (_rank[existing.status] || 0)) _nextStatus = _incoming;
    else _nextStatus = null;
    db.prepare(
      `UPDATE orders SET status = COALESCE(?, status), order_date = ?, ship_by = ?, customer_id = ?,
        customer_name = ?, customer_email = ?, ship_country = ?, total_amount = ?, currency = ?, raw_json = ?,
        ship_name = COALESCE(?, ship_name), ship_company = COALESCE(?, ship_company), ship_street = COALESCE(?, ship_street),
        ship_house = COALESCE(?, ship_house), ship_address2 = COALESCE(?, ship_address2), ship_city = COALESCE(?, ship_city),
        ship_postal = COALESCE(?, ship_postal), ship_phone = COALESCE(?, ship_phone), ship_weight_g = COALESCE(?, ship_weight_g),
        updated = ?
       WHERE id = ?`
    ).run(
      _nextStatus,
      o.orderDate || null,
      o.shipBy || null,
      customerId,
      cName,
      cEmail,
      o.shipCountry || null,
      o.totalAmount != null ? o.totalAmount : null,
      o.currency || null,
      raw,
      sName,
      sCompany,
      sStreet,
      sHouse,
      sAddr2,
      sCity,
      sPostal,
      sPhone,
      sWeight,
      now,
      orderId
    );
    if (Array.isArray(o.items)) {
      // order_allocations.order_item_id is ON DELETE CASCADE, so the old
      // delete-then-reinsert silently destroyed every production reservation for
      // this order on each re-sync — and channels.js always sends an items array,
      // so a routine poll was enough. computeProductionDemand then read
      // reserved = 0 and the farm scheduled a second batch for an order that was
      // already covered. Carry the allocations across the rebuild.
      const saved = db
        .prepare(
          `SELECT a.batch_id, a.qty, a.status, a.created,
                  i.channel_sku AS _sku, i.listing_id AS _listing, i.title AS _title
             FROM order_allocations a JOIN order_items i ON i.id = a.order_item_id
            WHERE i.order_id = ?`
        )
        .all(orderId);
      db.prepare('DELETE FROM order_items WHERE order_id = ?').run(orderId);
      _insertOrderItems(db, orderId, o.channel, o.items);
      if (saved.length) {
        // The CASCADE already removed the allocation rows, so re-insert rather
        // than re-point them. Match on what was ordered (sku, else listing id,
        // else title) — the row ids are new, but the line a reservation belongs
        // to is identified by the product, not by its id.
        const fresh = db
          .prepare('SELECT id, channel_sku, listing_id, title FROM order_items WHERE order_id = ?')
          .all(orderId);
        const ins = db.prepare(
          `INSERT INTO order_allocations(order_item_id, batch_id, qty, status, created)
             VALUES(?,?,?,?,?) ON CONFLICT(order_item_id, batch_id) DO NOTHING`
        );
        for (const a of saved) {
          const match =
            (a._sku && fresh.find((f) => f.channel_sku === a._sku)) ||
            (a._listing && fresh.find((f) => f.listing_id === a._listing)) ||
            (a._title && fresh.find((f) => f.title === a._title));
          if (match) ins.run(match.id, a.batch_id, a.qty, a.status, a.created);
          // No match means the channel genuinely removed that line, so the
          // reservation has nothing left to attach to. Say so rather than
          // dropping it silently, which is what this whole block is fixing.
          else console.log(`[orders] re-sync dropped allocation for order ${orderId} batch ${a.batch_id} (line gone)`);
        }
      }
    }
  } else {
    const info = db
      .prepare(
        `INSERT INTO orders(channel, channel_order_id, status, order_date, ship_by, customer_id,
           customer_name, customer_email, ship_country, total_amount, currency, raw_json,
           ship_name, ship_company, ship_street, ship_house, ship_address2, ship_city, ship_postal, ship_phone, ship_weight_g,
           imported, updated)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        o.channel,
        coid,
        o.status || 'new',
        o.orderDate || now,
        o.shipBy || null,
        customerId,
        cName,
        cEmail,
        o.shipCountry || null,
        o.totalAmount != null ? o.totalAmount : null,
        o.currency || null,
        raw,
        sName,
        sCompany,
        sStreet,
        sHouse,
        sAddr2,
        sCity,
        sPostal,
        sPhone,
        sWeight,
        now,
        now
      );
    orderId = info.lastInsertRowid;
    _insertOrderItems(db, orderId, o.channel, o.items);
  }
  recomputeCustomerStats(db, customerId);
  incrementDataVersion(db);
  return orderId;
}

function listOrders(db, { status, channel, limit = 200 } = {}) {
  const lim = Math.max(1, Math.min(1000, parseInt(limit, 10) || 200));
  const conds = [];
  const args = [];
  if (status) {
    conds.push('o.status = ?');
    args.push(status);
  }
  if (channel) {
    conds.push('o.channel = ?');
    args.push(channel);
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  args.push(lim);
  return db
    .prepare(
      `SELECT o.id, o.channel, o.channel_order_id AS channelOrderId, o.status, o.order_date AS orderDate,
              o.ship_by AS shipBy, o.customer_name AS customerName, o.ship_country AS shipCountry,
              o.total_amount AS totalAmount, o.currency,
              (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS itemCount,
              (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id IS NULL) AS unmappedCount
       FROM orders o ${where}
       ORDER BY (o.ship_by IS NULL), o.ship_by ASC, o.order_date DESC
       LIMIT ?`
    )
    .all(...args);
}

/**
 * The orders the packing board looks at: everything ordered since `sinceIso`,
 * with its lines and its parsed raw record. No customer columns — the board
 * says what to pack and what to make, never who it is for (order-board.js).
 */
function listBoardOrders(db, { sinceIso } = {}) {
  const orders = db
    .prepare(
      `SELECT id, channel, channel_order_id AS channelOrderId, status, order_date AS orderDate,
              ship_by AS shipBy, ship_country AS shipCountry, raw_json AS rawJson,
              customer_name AS customerName
         FROM orders
        WHERE order_date >= ?
        ORDER BY order_date ASC, id ASC`
    )
    .all(sinceIso || '1970-01-01T00:00:00.000Z');
  if (!orders.length) return [];
  const itemStmt = db.prepare(
    'SELECT channel_sku AS sku, title, qty FROM order_items WHERE order_id = ? ORDER BY id ASC'
  );
  const markStmt = db.prepare(
    'SELECT kind, marked_by AS "by", marked_at AS "at" FROM order_marks WHERE channel = ? AND channel_order_id = ?'
  );
  return orders.map((o) => {
    let raw = null;
    try {
      raw = o.rawJson ? JSON.parse(o.rawJson) : null;
    } catch {
      raw = null;
    }
    return {
      id: o.id,
      channel: o.channel,
      channelOrderId: o.channelOrderId,
      status: o.status,
      orderDate: o.orderDate,
      shipBy: o.shipBy,
      shipCountry: o.shipCountry,
      // Who the parcel is for. The route strips it for users without the
      // shipping permission, the same rule as the order list.
      customerName: o.customerName || null,
      raw,
      items: itemStmt.all(o.id),
      marks: Object.fromEntries(
        markStmt.all(o.channel, o.channelOrderId).map((m) => [m.kind, { by: m.by || null, at: m.at }])
      )
    };
  });
}

/**
 * Forget the recipient's name on Billbee orders older than `days`. The name is
 * kept only so the packing list can say whose parcel is whose; once an order is
 * long out of the board's window, nobody packs it any more. Returns the count.
 */
function clearOldBillbeeNames(db, days = 45) {
  const before = new Date(Date.now() - days * 86400000).toISOString();
  return db
    .prepare(
      "UPDATE orders SET customer_name = NULL WHERE channel = 'billbee' AND customer_name IS NOT NULL AND order_date < ?"
    )
    .run(before).changes;
}

/** When the packing board's marks began (see migration 101), or null. */
function orderMarksSince(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'order_marks_since'").get();
  return row ? row.value : null;
}

/**
 * Set or clear one packing-board mark ('packed' or 'made') on an order, by its
 * row id. Returns false when there is no such order. Local to this app: the
 * order in Billbee is not touched.
 */
function setOrderMark(db, orderId, kind, on, user) {
  if (kind !== 'packed' && kind !== 'made') throw new Error('setOrderMark: invalid kind');
  const o = db.prepare('SELECT id, channel, channel_order_id AS coid FROM orders WHERE id = ?').get(orderId);
  if (!o) return false;
  withSavepoint(db, 'mt_mark', () => {
    // Gepackt: die Beutel sind aus dem Fach. Waren sie nie eingebucht, faellt das
    // Fach sonst unter 0, und der Boden hebt es. Vorher abgleichen, so ist die
    // Bestellung gebucht, auch wenn sie eben erst mit dem Etikett kam. Gehoben
    // werden nur ihre Faecher, und was dort schon vorher fehlte, vor dem Haken
    // und ohne ref: die Zeilen mit ihr als ref tragen so genau, was ihr Packen
    // gehoben hat, und nur das nimmt Zuruecknehmen wieder ab.
    let shelf = [];
    if (kind === 'packed' && on) {
      syncShelfOrders(db);
      shelf = db
        .prepare('SELECT DISTINCT item_id AS id FROM shelf_order_booked WHERE order_id = ? AND qty > 0')
        .all(o.id)
        .map((r) => r.id);
      for (const id of shelf) floorShelfStock(db, id);
    }
    if (on) {
      db.prepare(
        `INSERT INTO order_marks(channel, channel_order_id, kind, marked_by, marked_at) VALUES(?,?,?,?,?)
         ON CONFLICT(channel, channel_order_id, kind) DO UPDATE SET marked_by = excluded.marked_by, marked_at = excluded.marked_at`
      ).run(o.channel, o.coid, kind, user || null, new Date().toISOString());
    } else {
      db.prepare('DELETE FROM order_marks WHERE channel = ? AND channel_order_id = ? AND kind = ?').run(
        o.channel,
        o.coid,
        kind
      );
    }
    for (const id of shelf) floorShelfStock(db, id, o.id);
    if (kind === 'packed' && !on) _unfloorShelfStock(db, o.id);
    // Gepackt nimmt die Spritzen aus dem Labor, Zuruecknehmen legt sie zurueck.
    if (kind === 'packed') syncSyringeOrders(db, { orderId: o.id });
    incrementDataVersion(db);
  });
  return true;
}

/**
 * The label on a packed parcel was scanned: find its order and mark it packed,
 * the same mark the "Gepackt" button sets. What was scanned is matched by
 * orderBoard.matchLabelScan and then forgotten; the address on the label is
 * never stored or logged.
 *
 * An order with two labels (two parcels) is packed once both were scanned. An
 * order of the same buyer that has no label of its own is packed with it, but
 * only if the board has it under "Heute packen": an order that is unpaid or
 * still waits to be made is not in this parcel, label or not.
 *
 * Returns { error } when nothing fits, else { via, orders, bags, undo }: orders
 * as {id, number, labels, scanned, packed, wasPacked}, bags what left the shelf
 * with them, undo what undoShippingLabelScan needs to put it back.
 */
function scanShippingLabel(db, code, user, now) {
  // Hier geladen, nicht oben: db.js wird auch allein geladen (der DuckDNS-
  // Ersatz-Timer, CI kopiert nur db.js, duckdns.js und scripts/).
  const orderBoard = require('./order-board.js');
  const nowMs = now ? new Date(now).getTime() : Date.now();
  const since = new Date(nowMs - orderBoard.BOARD_WINDOW_DAYS * 86400000).toISOString();
  const orders = listBoardOrders(db, { sinceIso: since });
  const m = orderBoard.matchLabelScan(code, orders);
  const number = (o) => String((o.raw && o.raw.OrderNumber) || o.channelOrderId);
  if (m.error) {
    return {
      error: m.error,
      orders: (m.orders || []).map((o) => ({ id: o.id, number: number(o), labels: orderBoard.labelIds(o).length }))
    };
  }
  // Same buyer, no label of its own, and ready to pack by the board's own
  // reading (paid, nothing left to make): it is in this parcel.
  const readyToPack = new Set(
    orderBoard.buildOrderBoard(orders, { now: new Date(nowMs), marksSince: orderMarksSince(db) }).pack.map((r) => r.id)
  );
  const targets = [...m.orders];
  for (const hit of m.orders) {
    const key = hit.raw && hit.raw.CustomerKey;
    if (!key) continue;
    for (const o of orders) {
      if (targets.includes(o) || !readyToPack.has(o.id)) continue;
      if (!o.raw || o.raw.CustomerKey !== key || orderBoard.labelIds(o).length) continue;
      targets.push(o);
    }
  }
  const at = new Date(nowMs).toISOString();
  const scannedOf = db.prepare('SELECT label FROM order_label_scans WHERE channel = ? AND channel_order_id = ?');
  const addScan = db.prepare(
    `INSERT OR IGNORE INTO order_label_scans(channel, channel_order_id, label, scanned_by, scanned_at)
     VALUES(?,?,?,?,?)`
  );
  const out = { via: m.via, orders: [], bags: [], undo: { packed: [], scans: [] } };
  _blockTx(db, () => {
    for (const o of targets) {
      const ids = orderBoard.labelIds(o);
      const byLabel = m.via === 'label' && m.orders.includes(o);
      if (byLabel)
        for (const label of m.labels) {
          if (ids.includes(label) && addScan.run(o.channel, o.channelOrderId, label, user || null, at).changes)
            out.undo.scans.push({ id: o.id, label });
        }
      const seen = new Set(scannedOf.all(o.channel, o.channelOrderId).map((r) => r.label));
      const scanned = ids.filter((id) => seen.has(id)).length;
      const wasPacked = !!(o.marks && o.marks.packed);
      const complete = !byLabel || ids.length <= 1 || scanned >= ids.length;
      if (complete && !wasPacked) {
        setOrderMark(db, o.id, 'packed', true, user);
        out.undo.packed.push(o.id);
      }
      out.orders.push({
        id: o.id,
        number: number(o),
        labels: ids.length,
        scanned,
        packed: wasPacked || complete,
        wasPacked
      });
    }
  });
  if (out.undo.packed.length) {
    const marks = out.undo.packed.map(() => '?').join(',');
    out.bags = db
      .prepare(
        `SELECT s.name, SUM(b.qty) AS qty FROM shelf_order_booked b JOIN shelf_items s ON s.id = b.item_id
          WHERE b.order_id IN (${marks}) AND b.qty > 0 GROUP BY s.id ORDER BY s.name COLLATE NOCASE`
      )
      .all(...out.undo.packed)
      .map((r) => ({ name: r.name, qty: r.qty }));
  }
  return out;
}

/** Put a label scan back: its scans forgotten, the marks it set taken off. */
function undoShippingLabelScan(db, undo, user) {
  const u = undo || {};
  const orderOf = db.prepare('SELECT channel, channel_order_id AS coid FROM orders WHERE id = ?');
  _blockTx(db, () => {
    for (const s of Array.isArray(u.scans) ? u.scans : []) {
      const o = orderOf.get(Number(s && s.id));
      if (!o) continue;
      db.prepare('DELETE FROM order_label_scans WHERE channel = ? AND channel_order_id = ? AND label = ?').run(
        o.channel,
        o.coid,
        String(s.label || '')
      );
    }
    for (const id of Array.isArray(u.packed) ? u.packed : []) setOrderMark(db, Number(id), 'packed', false, user);
    incrementDataVersion(db);
  });
  return true;
}

// -- Sales channel config (live order sync: Etsy / eBay / Billbee) --
// Reuses the sales_channel_config table (v42). Rows are created lazily.
// Orders keep the channel they came in under after it leaves this list: those
// imported from Wix, until its connection was removed (v130), still list,
// filter and count as 'wix'. Only the connection is gone.
const SALES_CHANNELS = ['etsy', 'ebay', 'billbee'];
// The two Billbee stands in for. Billbee is not a shop but the merchant's own
// order hub: it already holds the orders of every channel they sell on, so a shop
// that is in Billbee *and* connected here directly delivers the same sale twice —
// once as a 'billbee' order keyed on BillBeeOrderId, once as an 'etsy'/'ebay'
// order keyed on the marketplace's own id. Those two keys have nothing to do with
// each other, so upsertOrder cannot merge them: it files both, and the production
// planning makes the order twice.
const BILLBEE_SUPERSEDES = ['etsy', 'ebay'];
function _ensureChannelRow(db, channel) {
  db.prepare('INSERT OR IGNORE INTO sales_channel_config(channel, created) VALUES(?, ?)').run(
    channel,
    new Date().toISOString()
  );
}
function getChannelConfig(db, channel) {
  _ensureChannelRow(db, channel);
  const r = db.prepare('SELECT * FROM sales_channel_config WHERE channel = ?').get(channel) || {};
  return {
    channel,
    enabled: r.enabled === 1,
    apiKey: r.api_key || '',
    siteId: r.site_id || '',
    clientId: r.client_id || '',
    clientSecret: r.client_secret || '',
    accessToken: r.access_token || '',
    refreshToken: r.refresh_token || '',
    tokenExpires: r.token_expires || null,
    webhookSecret: r.webhook_secret || '',
    lastSync: r.last_sync || null,
    lastCursor: r.last_cursor || null,
    lastError: r.last_error || null
  };
}
// Is the order hub in use? It is the part of Bestellungen that only works with
// a shop connected directly: products that channel articles are mapped to, and
// customers the direct connections bring in. An installation that takes its
// orders in through Billbee has neither, and the two views for them
// (Produkt-Zuordnung, Kunden) are lists that stay empty.
//
// In use means: a direct channel is switched on, or there is something in
// either table already. Switched on is enough, connected is not asked for:
// the mapping is prepared before the first order arrives. And data that
// exists is never hidden, whatever the switches say.
//
// Reads only. It goes out with every /api/data, and getChannelConfig() writes
// the row it does not find.
function orderHubInUse(db) {
  const on = db.prepare("SELECT 1 FROM sales_channel_config WHERE channel != 'billbee' AND enabled = 1 LIMIT 1").get();
  if (on) return true;
  if (db.prepare('SELECT 1 FROM products LIMIT 1').get()) return true;
  return !!db.prepare('SELECT 1 FROM customers LIMIT 1').get();
}
// Is the shipping service in use? Bestellungen › Versandetiketten buys labels
// from it. Switched off, the view is a notice that it is switched off, for
// everyone who opens it. In use means: it is switched on, or a label was
// bought before; a label that exists can be bought again from that view, and
// data that exists is never hidden. Whether the keys are entered is not
// asked: the view says so itself. Reads only; it goes out with /api/data, so
// a user who may not read the setup learns no more than this yes or no.
function shippingInUse(db) {
  const on = db.prepare('SELECT 1 FROM shipping_config WHERE id = 1 AND enabled = 1').get();
  if (on) return true;
  return !!db.prepare('SELECT 1 FROM shipments LIMIT 1').get();
}
// Client-facing list — secrets are reduced to "is set" flags, never exposed.
//
// This is also where the Billbee-supersedes rule is decided, once, because the
// settings page and the sync itself have to agree on it. Until the rule lived
// here the page warned about a double import while the server cheerfully
// performed one: two answers to the same question, and only the harmless one was
// shown to anybody.
function listChannelConfigs(db) {
  const rows = SALES_CHANNELS.map((c) => {
    const cfg = getChannelConfig(db, c);
    return {
      channel: c,
      enabled: cfg.enabled,
      siteId: cfg.siteId,
      clientId: cfg.clientId,
      hasApiKey: !!cfg.apiKey,
      hasClientSecret: !!cfg.clientSecret,
      hasWebhookSecret: !!cfg.webhookSecret,
      // Each channel is "connected" once it holds what its own auth needs: Billbee
      // a key plus the login it belongs to, the two OAuth channels a token.
      connected: c === 'billbee' ? !!cfg.apiKey && !!cfg.clientId && !!cfg.clientSecret : !!cfg.accessToken,
      tokenExpires: cfg.tokenExpires,
      lastSync: cfg.lastSync,
      lastError: cfg.lastError
    };
  });
  // Only a Billbee that would actually deliver supersedes anything: switched off,
  // or without its key, it imports nothing, and standing the direct connections
  // down for it would stop the orders altogether.
  const bb = rows.find((r) => r.channel === 'billbee');
  const hub = !!(bb && bb.enabled && bb.connected);
  for (const r of rows) {
    // And only a channel that would actually pull is superseded. Marking an
    // unconnected one "off because of Billbee" would paper over the real reason
    // it is idle, which is that it was never connected.
    r.supersededBy = hub && BILLBEE_SUPERSEDES.includes(r.channel) && r.enabled && r.connected ? 'billbee' : null;
  }
  return rows;
}
function updateChannelConfig(db, channel, f) {
  if (!SALES_CHANNELS.includes(channel)) throw new Error('unknown channel: ' + channel);
  _ensureChannelRow(db, channel);
  const cur = getChannelConfig(db, channel);
  const cols = {
    enabled: f.enabled !== undefined ? (f.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
    api_key: f.apiKey !== undefined ? f.apiKey : cur.apiKey,
    site_id: f.siteId !== undefined ? f.siteId : cur.siteId,
    client_id: f.clientId !== undefined ? f.clientId : cur.clientId,
    client_secret: f.clientSecret !== undefined ? f.clientSecret : cur.clientSecret,
    access_token: f.accessToken !== undefined ? f.accessToken : cur.accessToken,
    refresh_token: f.refreshToken !== undefined ? f.refreshToken : cur.refreshToken,
    token_expires: f.tokenExpires !== undefined ? f.tokenExpires : cur.tokenExpires,
    webhook_secret: f.webhookSecret !== undefined ? f.webhookSecret : cur.webhookSecret
  };
  const keys = Object.keys(cols);
  db.prepare(`UPDATE sales_channel_config SET ${keys.map((k) => k + '=?').join(',')} WHERE channel=?`).run(
    ...keys.map((k) => cols[k]),
    channel
  );
  incrementDataVersion(db);
}
function setChannelSyncState(db, channel, s) {
  _ensureChannelRow(db, channel);
  db.prepare('UPDATE sales_channel_config SET last_sync=?, last_cursor=?, last_error=? WHERE channel=?').run(
    s.lastSync !== undefined ? s.lastSync : null,
    s.lastCursor !== undefined ? s.lastCursor : null,
    s.lastError !== undefined ? s.lastError : null,
    channel
  );
  incrementDataVersion(db);
}

// ── Spritzen- und Petrischalenbestand → Billbee ──
// Eine Spritze ist eine Zeile in cultures (type 'SY'), eine Petrischale eine mit
// type 'PD'. Auf Lager ist sie, solange sie aktiv oder gelagert ist; 'used',
// 'contam' und 'sold' sind weg. Gezaehlt wird je Art (Spritzen dazu je Groesse),
// und genau diese Zahl bekommt Billbee — nicht eine Aenderung, siehe
// syringe-stock.js fuer das Warum.
const SYRINGE_STOCK_STATUSES = ['active', 'stored'];
const SYRINGE_SYNC_KEY = 'syringe_stock_sync';
// Bewachsene Koernerbrut geht in Beuteln dieser Groessen in kg, wie KB_KG in
// app.js. Ein Beutel anderer Groesse (aeltere Chargen mit 2,5 oder 3 kg) ist
// kein Artikel im Shop und zaehlt nicht.
const GRAIN_SALE_KG = [1, 2, 5];
// Was je Art ein eigener Artikel im Shop ist: jede Spritzengroesse, die
// Petrischale und jede Beutelgroesse Koernerbrut. Die Petrischale hat keine
// Groesse; ihre Zeile traegt ml 0. Bei der Koernerbrut steht in ml die
// Beutelgroesse in kg (Migration 105).
const STOCK_SLOTS = [
  ...SYRINGE_SIZES.map((ml) => ({ type: 'SY', ml })),
  { type: 'PD', ml: 0 },
  ...GRAIN_SALE_KG.map((kg) => ({ type: 'GS', ml: kg }))
];

// Welcher Artikel gemeint ist: eine Spritzengroesse (10, 20, 50), 'pd' fuer
// die Petrischale oder 'kb1', 'kb2', 'kb5' fuer einen Beutel Koernerbrut. So
// heisst es auch in der Adresse /api/syringe-stock/<Art>/<slot>.
function _stockSlot(slot) {
  const s = String(slot).toLowerCase();
  if (s === 'pd') return { type: 'PD', ml: 0 };
  if (s.startsWith('kb')) {
    const kg = Number(s.slice(2));
    if (!GRAIN_SALE_KG.includes(kg)) {
      throw new Error('Körnerbrut gibt es in Beuteln mit ' + GRAIN_SALE_KG.join(', ') + ' kg, nicht mit ' + s.slice(2));
    }
    return { type: 'GS', ml: kg };
  }
  const ml = Number(slot);
  if (!SYRINGE_SIZES.includes(ml)) {
    throw new Error('Spritzen gibt es in ' + SYRINGE_SIZES.join(', ') + ' ml, nicht in ' + slot);
  }
  return { type: 'SY', ml };
}

function syringeStockSyncEnabled(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(SYRINGE_SYNC_KEY);
  return !!(row && row.value === '1');
}
function setSyringeStockSyncEnabled(db, on) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
    SYRINGE_SYNC_KEY,
    on ? '1' : '0'
  );
  incrementDataVersion(db);
}

/**
 * Jede Art in jeder Spritzengroesse und als Petrischale, mit ihrer Zahl und,
 * falls vergeben, ihrer Billbee-SKU. Eine 10er, eine 50er und eine Petrischale
 * sind im Shop drei Artikel, also drei Zeilen. `slot` sagt, welcher: die
 * Groesse in ml oder 'pd'.
 *
 * Gezeigt wird eine Art (mit allen Zeilen), wenn sie im Programm ist, eine SKU
 * hat oder etwas auf Lager hat — eine Art ausser Programm mit Spritzen im
 * Kuehlschrank darf nicht unsichtbar werden. Alte Zeilen ohne strain_id zaehlen
 * ueber den Namen, Spritzen ohne Groesse als 10er.
 */
// Koernerbrut, die verkauft werden kann: Beutel einer Verkaufsgroesse, die
// noch im Regal stehen (zuletzt hinein- oder umgescannt, nicht heraus, nicht
// in die Kontamination), je Art
// und Groesse. Beutel ohne Platz (SQL_OHNE_PLATZ) zaehlen mit, wie in
// _grainKgOnShelf: seit #887 steht neue Koernerbrut bis nach der Pruefung
// nirgends, und auch ungeprueft geht sie an den Shop. So sagen das Fach, der
// Bedarf und Billbee dieselbe Zahl. Fertig ist ein Beutel ab dem Faelligkeitstag seiner Charge;
// davor waechst er, und das steht daneben, mit dem Tag, an dem der erste
// fertig wird. Eine Charge ohne Art zaehlt nicht: sie gehoert zu keinem Artikel.
function _grainSaleStock(db, nowIso) {
  const imRegal = getStockBagZoneMap(db);
  const out = new Map();
  const rows = db
    .prepare(
      `SELECT b.bag_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg, ba.strain_id, ba.due, ${SQL_OHNE_PLATZ} AS ohne_platz
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id IS NOT NULL`
    )
    .all();
  for (const r of rows) {
    if (!imRegal.has(r.bag_id) && !r.ohne_platz) continue;
    if (!GRAIN_SALE_KG.includes(Number(r.kg))) continue;
    const key = r.strain_id + ':' + Number(r.kg);
    const z = out.get(key) || { ready: 0, growing: 0, readyAt: null };
    if (!r.due || r.due <= nowIso) z.ready++;
    else {
      z.growing++;
      if (!z.readyAt || r.due < z.readyAt) z.readyAt = r.due;
    }
    out.set(key, z);
  }
  return out;
}

// Offen bestellt je SKU: Bestellzeilen aus dem Bestellungen-Hub, deren
// Bestellung noch nicht verschickt und nicht storniert ist. Eine Zeile mit
// negativer Menge (Rabatt, Korrektur) ist kein Artikel, der das Regal verlaesst.
function _openOrderedBySku(db) {
  const out = new Map();
  const rows = db
    .prepare(
      `SELECT i.channel_sku AS sku, SUM(i.qty) AS n
         FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status = 'new' AND i.qty > 0 AND i.channel_sku IS NOT NULL AND i.channel_sku <> ''
        GROUP BY i.channel_sku`
    )
    .all();
  for (const r of rows) out.set(r.sku, r.n);
  return out;
}

// Was von einem Artikel angesetzt werden muss, und wie dringend.
//
// Verfuegbar ist, was im Labor ist, plus was noch waechst, minus was schon
// bestellt und nicht verschickt ist. Liegt das unter dem Soll, fehlt die
// Differenz. Ohne Soll (auf Bestellung) fehlt nur, was bestellt und nicht
// gedeckt ist. Dringend ('now') ist nur eine offene Bestellung, die gerade
// nicht aus dem Regal gehen kann: sie wartet auf jemanden. Alles andere unter
// dem Soll ist knapp ('low'), auch bei null; sonst waere bei vierzig Luecken
// fast alles rot, und Rot hiesse nichts mehr.
//
// Das Soll rechnet mit den fertigen Spritzen dieser Groesse. Was der Shop
// anbietet, rechnet anders: aus einer grossen Spritze werden kleine
// (_spritzenVorrat).
// Gewichte (Koernerbrut in kg) auf ein Zehntel, damit 3 x 1,2 kg gegen 3,6
// nicht als 0,0000001 fehlend stehen bleibt.
function saleNeed({ count, growing = 0, ordered = 0, soll = null }) {
  const verfuegbar = count + growing - ordered;
  const make = Math.max(0, Math.round(((soll || 0) - verfuegbar) * 10) / 10);
  if (!make) return { make: 0, urgency: null };
  return { make, urgency: ordered > count ? 'now' : 'low' };
}

// Offene Bestellungen, deren Spritzen schon ausgebucht sind: gepackt, aber
// noch nicht verschickt. Billbee zieht sie noch ab, das Labor hat sie nicht
// mehr. Je SKU.
function _bookedOpenBySku(db) {
  const out = new Map();
  const rows = db
    .prepare(
      `SELECT i.channel_sku AS sku, SUM(i.qty) AS n
         FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status = 'new' AND i.qty > 0 AND i.channel_sku IS NOT NULL AND i.channel_sku <> ''
          AND EXISTS (SELECT 1 FROM syringe_order_booked b WHERE b.order_id = o.id AND b.culture_id IS NOT NULL)
        GROUP BY i.channel_sku`
    )
    .all();
  for (const r of rows) out.set(r.sku, r.n);
  return out;
}

// ── Gepackt bucht die Spritzen aus ──
// Eine Bestellung, die gepackt oder verschickt ist, nimmt ihre Spritzen aus dem
// Labor. Je Spritze ihrer Groesse geht eine fertige als verkauft raus, die
// aelteste zuerst. Gibt es keine, wird aus der Spritze umgefuellt, in der am
// wenigsten noch reicht, wie der Shop rechnet (_spritzenVorrat): sie steht dann
// mit ihrem Rest da (rest_ml) und geht raus, wenn sie leer ist. Gross zuerst,
// damit eine 20er-Bestellung nicht hinter zwei 10ern ohne passende Spritze steht.
//
// Jede Bestellung wird einmal gebucht; syringe_order_booked haelt fest, was sie
// genommen hat. Ist sie wieder ungepackt und nicht verschickt, geht alles
// zurueck. Gepackt und danach storniert bleibt gebucht: das Paket ist raus.
// Was vor dieser Regel schon gepackt, verschickt oder storniert war, hat dort
// eine Zeile ohne Kultur (Migration 133) und bucht nichts.
//
// `orderId` nimmt nur diese eine Bestellung (setOrderMark); ohne alle, die eine
// Spritzen-SKU haben (checkShelf in server.js, fuer Verschicktes ohne Haken).
function syncSyringeOrders(db, { orderId = null, now = new Date() } = {}) {
  const at = now.toISOString();
  const orders = db
    .prepare(
      `SELECT o.id, o.status,
              EXISTS (SELECT 1 FROM order_marks m
                       WHERE m.channel = o.channel AND m.channel_order_id = o.channel_order_id
                         AND m.kind = 'packed') AS packed,
              EXISTS (SELECT 1 FROM syringe_order_booked b WHERE b.order_id = o.id) AS booked
         FROM orders o
        WHERE (? IS NULL OR o.id = ?)
          AND EXISTS (SELECT 1 FROM order_items i JOIN syringe_stock_sku s ON s.sku = i.channel_sku AND s.type = 'SY'
                       WHERE i.order_id = o.id AND i.qty > 0)`
    )
    .all(orderId, orderId);
  let n = 0;
  for (const o of orders) {
    const raus = !!o.packed || o.status === 'shipped';
    if (raus && !o.booked) n += _bookSyringeOrder(db, o.id, at);
    else if (!raus && o.booked) n += _unbookSyringeOrder(db, o.id);
  }
  if (n) incrementDataVersion(db);
  return n;
}

// Die Spritze, aus der eine Bestellung von `ml` gefuellt wird: eine fertige
// dieser Groesse, die aelteste; sonst die mit dem kleinsten Inhalt, der reicht,
// eine angebrochene vor einer vollen gleichen Inhalts.
function _syringeToTake(db, strainId, ml) {
  const st = SYRINGE_STOCK_STATUSES.map(() => '?').join(',');
  const alle = db
    .prepare(
      `SELECT c.id, c.status, COALESCE(c.ml, 10) AS ml, c.rest_ml AS rest, c.created
         FROM cultures c JOIN mushroom_strains ms
           ON c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name)
        WHERE ms.id = ? AND c.type = 'SY' AND c.status IN (${st}) AND c.research_at IS NULL
        ORDER BY c.created, c.id`
    )
    .all(strainId, ...SYRINGE_STOCK_STATUSES);
  const fertig = alle.find((c) => c.rest == null && c.ml === ml);
  if (fertig) return { ...fertig, whole: true };
  let best = null;
  for (const c of alle) {
    const drin = c.rest == null ? c.ml : c.rest;
    if (drin < ml) continue;
    const bestDrin = best && (best.rest == null ? best.ml : best.rest);
    if (!best || drin < bestDrin || (drin === bestDrin && best.rest == null && c.rest != null)) best = c;
  }
  return best ? { ...best, whole: false, drin: best.rest == null ? best.ml : best.rest } : null;
}

function _bookSyringeOrder(db, orderId, at) {
  const lines = db
    .prepare(
      `SELECT s.strain_id, s.ml, SUM(i.qty) AS qty
         FROM order_items i JOIN syringe_stock_sku s ON s.sku = i.channel_sku AND s.type = 'SY'
        WHERE i.order_id = ? AND i.qty > 0
        GROUP BY s.strain_id, s.ml
        ORDER BY s.ml DESC`
    )
    .all(orderId);
  const ins = db.prepare(
    'INSERT INTO syringe_order_booked(order_id, culture_id, ml, whole, prev_status, booked_at) VALUES(?, ?, ?, ?, ?, ?)'
  );
  const verkauft = db.prepare("UPDATE cultures SET status = 'sold' WHERE id = ?");
  const rest = db.prepare(
    "UPDATE cultures SET rest_ml = ?, status = CASE WHEN ? <= 0 THEN 'sold' ELSE status END WHERE id = ?"
  );
  let n = 0;
  for (const l of lines) {
    for (let k = 0; k < l.qty; k++) {
      const c = _syringeToTake(db, l.strain_id, l.ml);
      if (!c) break;
      if (c.whole) verkauft.run(c.id);
      else rest.run(c.drin - l.ml, c.drin - l.ml, c.id);
      ins.run(orderId, c.id, l.ml, c.whole ? 1 : 0, c.status, at);
      n++;
    }
  }
  // Nichts da, was es fuellen koennte: erledigt, sonst versuchte es jeder Lauf.
  if (!n) ins.run(orderId, null, 0, 0, null, at);
  return n;
}

function _unbookSyringeOrder(db, orderId) {
  const rows = db
    .prepare('SELECT * FROM syringe_order_booked WHERE order_id = ? AND culture_id IS NOT NULL ORDER BY id DESC')
    .all(orderId);
  for (const r of rows) {
    const c = db.prepare('SELECT status, COALESCE(ml, 10) AS ml, rest_ml FROM cultures WHERE id = ?').get(r.culture_id);
    if (!c) continue;
    // Verkauft durch diese Bestellung: zurueck, wie sie war. Danach leer
    // umgefuellt (_spritzeUmfuellen): mit den ml wieder im Bestand.
    const status =
      c.status === 'sold' && r.prev_status
        ? r.prev_status
        : c.status === 'used' && c.rest_ml === 0 && !r.whole
          ? 'active'
          : c.status;
    if (r.whole) {
      db.prepare('UPDATE cultures SET status = ? WHERE id = ?').run(status, r.culture_id);
      continue;
    }
    const drin = (c.rest_ml == null ? c.ml : c.rest_ml) + r.ml;
    db.prepare('UPDATE cultures SET rest_ml = ?, status = ? WHERE id = ?').run(
      drin >= c.ml ? null : drin,
      status,
      r.culture_id
    );
  }
  db.prepare('DELETE FROM syringe_order_booked WHERE order_id = ?').run(orderId);
  return rows.length;
}

// Die Spritzen einer Art als ein Vorrat. Aus einer 50er werden zwei 20er und
// eine 10er, oder fuenf 10er; aus zwei 10ern wird keine 20er. Darum bietet der
// Shop eine Groesse an, solange eine Spritze dieser Groesse oder eine groessere
// da ist, und nicht nur die fertigen.
//
// Zuerst gehen die offenen Bestellungen ab, die groessten zuerst, jede aus dem
// kleinsten Stueck, das noch reicht; was von einer angebrochenen Spritze
// bleibt, ist wieder ein Stueck. Was dann noch da ist, ist frei, je Groesse
// gezaehlt. Jede Groesse rechnet fuer sich: kauft jemand fuenf 10er aus der
// letzten 50er, sinkt die 50er erst mit der naechsten Zaehlung, und die kommt
// Sekunden nach dem Abgleich der Bestellungen (broadcastSSE in server.js).
//
// have und ordered: ml -> Anzahl. Gibt frei(ml) zurueck und je Groesse, wie
// viele Bestellungen kein Stueck mehr fanden (offen).
function _spritzenVorrat(have, ordered) {
  const stuecke = new Map();
  for (const [ml, n] of have) if (n > 0) stuecke.set(ml, n);
  const offen = new Map();
  for (const ml of [...ordered.keys()].sort((x, y) => y - x)) {
    for (let k = 0; k < ordered.get(ml); k++) {
      let best = null;
      for (const [s, n] of stuecke) if (n > 0 && s >= ml && (best == null || s < best)) best = s;
      if (best == null) {
        offen.set(ml, (offen.get(ml) || 0) + 1);
        continue;
      }
      stuecke.set(best, stuecke.get(best) - 1);
      if (best > ml) stuecke.set(best - ml, (stuecke.get(best - ml) || 0) + 1);
    }
  }
  const frei = (ml) => {
    let n = 0;
    for (const [s, k] of stuecke) n += k * Math.floor(s / ml);
    return n;
  };
  return { frei, offen };
}

function listSyringeStock(db, now = new Date()) {
  const grain = _grainSaleStock(db, now.toISOString());
  const ordered = _openOrderedBySku(db);
  // Gepackt, aber noch nicht verschickt: die Spritzen sind schon ausgebucht
  // (syncSyringeOrders), Billbee zieht die Bestellung aber noch ab.
  const gebucht = _bookedOpenBySku(db);
  const ungepackt = (sku) => Math.max(0, (ordered.get(sku) || 0) - (gebucht.get(sku) || 0));
  const st = SYRINGE_STOCK_STATUSES.map(() => '?').join(',');
  const slots = STOCK_SLOTS.map(() => '(?, ?)').join(',');
  const rows = db
    .prepare(
      `WITH sz(type, ml) AS (VALUES ${slots})
       SELECT ms.id AS strain_id, ms.name, ms.im_programm, sz.type, sz.ml,
              (SELECT COUNT(*) FROM cultures c
                WHERE sz.type <> 'GS' AND c.type = sz.type AND c.status IN (${st}) AND c.research_at IS NULL
                  AND (sz.type = 'PD' OR (COALESCE(c.ml, 10) = sz.ml AND c.rest_ml IS NULL))
                  AND (c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name))) AS n,
              (SELECT COUNT(*) FROM cultures c
                WHERE sz.type = 'SY' AND c.type = 'SY' AND c.status IN (${st}) AND c.research_at IS NULL
                  AND COALESCE(c.ml, 10) = sz.ml AND c.rest_ml IS NOT NULL
                  AND (c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name))) AS opened_n,
              (SELECT COALESCE(SUM(c.rest_ml), 0) FROM cultures c
                WHERE sz.type = 'SY' AND c.type = 'SY' AND c.status IN (${st}) AND c.research_at IS NULL
                  AND COALESCE(c.ml, 10) = sz.ml AND c.rest_ml IS NOT NULL
                  AND (c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name))) AS opened_ml,
              s.sku, s.pushed_count, s.pushed_at, s.billbee_stock, s.last_error, s.last_try, s.soll, ms.min_pd
         FROM mushroom_strains ms
         CROSS JOIN sz
         LEFT JOIN syringe_stock_sku s ON s.strain_id = ms.id AND s.type = sz.type AND s.ml = sz.ml
        ORDER BY ms.name COLLATE NOCASE, CASE sz.type WHEN 'SY' THEN 0 WHEN 'PD' THEN 1 ELSE 2 END, sz.ml`
    )
    .all(
      ...STOCK_SLOTS.flatMap((s) => [s.type, s.ml]),
      ...SYRINGE_STOCK_STATUSES,
      ...SYRINGE_STOCK_STATUSES,
      ...SYRINGE_STOCK_STATUSES
    );
  for (const r of rows) {
    if (r.type !== 'GS') continue;
    const z = grain.get(r.strain_id + ':' + r.ml);
    r.n = z ? z.ready : 0;
    r.growing = z ? z.growing : 0;
    r.ready_at = z ? z.readyAt : null;
  }
  // Je Art ein Vorrat aus allen Spritzengroessen, auch denen ohne SKU: eine
  // 50er, die niemand als 50er verkauft, fuellt trotzdem 10er.
  const vorrat = new Map();
  const dazu = (m, ml, n) => m.set(ml, (m.get(ml) || 0) + n);
  for (const r of rows) {
    if (r.type !== 'SY') continue;
    if (!vorrat.has(r.strain_id)) vorrat.set(r.strain_id, { have: new Map(), ordered: new Map() });
    const v = vorrat.get(r.strain_id);
    dazu(v.have, r.ml, r.n);
    if (r.sku) v.ordered.set(r.ml, ungepackt(r.sku));
  }
  // Eine angebrochene Spritze ist ein Stueck mit ihrem Rest: 40 ml fuellen
  // noch vier 10er oder zwei 20er.
  for (const a of db
    .prepare(
      `SELECT ms.id AS strain_id, c.rest_ml AS rest
         FROM cultures c JOIN mushroom_strains ms
           ON c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name)
        WHERE c.type = 'SY' AND c.status IN (${st}) AND c.research_at IS NULL AND c.rest_ml > 0`
    )
    .all(...SYRINGE_STOCK_STATUSES)) {
    const v = vorrat.get(a.strain_id);
    if (v) dazu(v.have, a.rest, 1);
  }
  for (const [id, v] of vorrat) vorrat.set(id, _spritzenVorrat(v.have, v.ordered));
  // Was Billbee je Artikel bekommt. Billbee zieht die offenen Bestellungen
  // dieses Artikels selbst ab (syringe-stock.js); damit der Shop genau das
  // Freie zeigt, sind sie hier wieder drin: die ungepackten, soweit der Vorrat
  // sie deckt, und die gepackten, deren Spritzen schon raus sind. Eine
  // Petrischale und ein Beutel Koernerbrut teilen sich nicht: ihre Laborzahl.
  const zuMelden = (r) => {
    if (r.type !== 'SY') return { report: r.n };
    const auf = { opened: r.opened_n, openedMl: r.opened_ml };
    if (!r.sku) return { report: r.n, ...auf };
    const v = vorrat.get(r.strain_id);
    const offen = v.offen.get(r.ml) || 0;
    const report = v.frei(r.ml) + ungepackt(r.sku) - offen + (gebucht.get(r.sku) || 0);
    return { report, uncovered: offen, ...auf };
  };
  const zeigen = new Set(rows.filter((r) => r.im_programm !== 0 || r.sku || r.n > 0).map((r) => r.strain_id));
  return rows
    .filter((r) => zeigen.has(r.strain_id))
    .map((r) => ({
      strainId: r.strain_id,
      name: r.name,
      type: r.type,
      ml: r.type === 'SY' ? r.ml : null,
      kg: r.type === 'GS' ? r.ml : null,
      slot: r.type === 'PD' ? 'pd' : r.type === 'GS' ? 'kb' + r.ml : r.ml,
      count: r.n,
      ...zuMelden(r),
      ...(r.type === 'GS' ? { growing: r.growing, readyAt: r.ready_at } : {}),
      // Nur ein Artikel mit SKU wird verkauft; nur er hat Bestellungen und ein Soll.
      ...(r.sku
        ? (() => {
            // Bei Spritzen nur, was noch nicht gepackt ist: das Gepackte ist
            // schon aus dem Labor (syncSyringeOrders).
            const auf = r.type === 'SY' ? ungepackt(r.sku) : ordered.get(r.sku) || 0;
            // Die Petrischale hat ihr Soll an der Sorte (Migration 108); eine
            // Sorte ausser Programm hat keins, nur ihre Bestellungen zaehlen.
            const roh = r.type === 'PD' ? r.min_pd || null : r.soll == null ? null : r.soll;
            const soll = r.im_programm === 0 ? null : roh;
            return {
              ordered: auf,
              soll: roh,
              ...saleNeed({ count: r.n, growing: r.growing || 0, ordered: auf, soll })
            };
          })()
        : {}),
      sku: r.sku || '',
      pushedCount: r.pushed_count,
      pushedAt: r.pushed_at || null,
      billbeeStock: r.billbee_stock,
      lastError: r.last_error || null,
      lastTry: r.last_try || null
    }));
}

/**
 * SKU einer Art setzen, fuer eine Spritzengroesse oder (slot 'pd') die
 * Petrischale; leer nimmt sie aus dem Abgleich.
 */
function setSyringeSku(db, strainId, slot, sku) {
  const id = Number(strainId);
  if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM mushroom_strains WHERE id = ?').get(id)) {
    throw new Error('Diese Art gibt es nicht');
  }
  const { type, ml } = _stockSlot(slot);
  const clean = String(sku == null ? '' : sku).trim();
  if (!clean) {
    db.prepare('DELETE FROM syringe_stock_sku WHERE strain_id = ? AND type = ? AND ml = ?').run(id, type, ml);
    incrementDataVersion(db);
    return;
  }
  const other = db
    .prepare(
      'SELECT strain_id, type FROM syringe_stock_sku WHERE sku = ? AND NOT (strain_id = ? AND type = ? AND ml = ?)'
    )
    .get(clean, id, type, ml);
  if (other) {
    // Zwei Zeilen auf einer SKU wuerden sich gegenseitig ueberschreiben, und der
    // Shop zeigte immer die Zahl der Zeile, die zuletzt gemeldet hat.
    let wo = 'einer anderen Art';
    if (other.strain_id === id) {
      const name = { SY: 'den Spritzen', PD: 'den Petrischalen', GS: 'der Körnerbrut' };
      if (other.type !== type) wo = name[other.type] + ' dieser Art';
      else wo = 'einer anderen Größe';
    }
    throw new Error('Die SKU ' + clean + ' gehört schon zu ' + wo);
  }
  // Eine neue SKU ist ein Artikel, dem noch nie etwas gemeldet wurde. Also
  // vergessen, was dem alten gemeldet wurde, sonst bekaeme der neue nichts.
  db.prepare(
    `INSERT INTO syringe_stock_sku(strain_id, type, ml, sku) VALUES(?, ?, ?, ?)
     ON CONFLICT(strain_id, type, ml) DO UPDATE SET
       sku = excluded.sku,
       pushed_count = CASE WHEN syringe_stock_sku.sku = excluded.sku THEN syringe_stock_sku.pushed_count END,
       pushed_at = CASE WHEN syringe_stock_sku.sku = excluded.sku THEN syringe_stock_sku.pushed_at END,
       billbee_stock = CASE WHEN syringe_stock_sku.sku = excluded.sku THEN syringe_stock_sku.billbee_stock END,
       last_error = NULL`
  ).run(id, type, ml, clean);
  incrementDataVersion(db);
}

// "Spritze 10 ml", "Petrischale", "Körnerbrut 1 kg": was ein Artikel ist, ohne
// die Art. Dieselben Worte wie _vbArtikel in app.js, hier fuer die Glocke.
function _saleArticleName(r) {
  if (r.type === 'PD') return 'Petrischale';
  if (r.type === 'GS') return 'Körnerbrut ' + r.kg + ' kg';
  return 'Spritze ' + r.ml + ' ml';
}

/**
 * Bestellungen, die das Labor gerade nicht decken kann, und die noch niemand
 * gemeldet hat: je Artikel, wenn mehr bestellt ist, als im Labor ist, und mehr
 * als beim letzten Melden. Merkt sich, was es gemeldet hat; ist die Bestellung
 * gedeckt (verschickt, storniert, oder es ist genug da), vergisst es das
 * wieder, und die naechste nicht gedeckte meldet sich neu.
 *
 * Nur das, kein "unter Soll": ein Soll zu unterschreiten ist Planung und steht
 * unter Nachproduzieren; eine Bestellung, die nicht rausgehen kann, wartet auf
 * jemanden. Gibt die neuen zurueck, mit Titel und Text fuer die Glocke.
 */
function saleAlerts(db, now = new Date()) {
  const rows = listSyringeStock(db, now).filter((r) => r.sku);
  const vorher = new Map(
    db
      .prepare('SELECT strain_id, type, ml, alert_ordered FROM syringe_stock_sku')
      .all()
      .map((x) => [x.strain_id + ':' + x.type + ':' + x.ml, x.alert_ordered])
  );
  const setze = db.prepare(
    'UPDATE syringe_stock_sku SET alert_ordered = ? WHERE strain_id = ? AND type = ? AND ml = ?'
  );
  const neu = [];
  for (const r of rows) {
    const { type, ml } = _stockSlot(r.slot);
    const alt = vorher.get(r.strainId + ':' + type + ':' + ml);
    // Eine Spritze ist gedeckt, solange eine groessere sie fuellen kann
    // (_spritzenVorrat); alles andere, wenn genug fertig im Labor ist.
    const offen = r.uncovered != null ? r.uncovered > 0 : r.ordered > r.count;
    const soll = offen ? r.ordered : null;
    if (offen && r.ordered > (alt || 0)) {
      const teile = [r.ordered + ' bestellt', r.count + ' im Labor'];
      if (r.growing) teile.push(r.growing + ' wachsen noch');
      neu.push({
        strainId: r.strainId,
        slot: r.slot,
        title: 'Bestellt, aber nicht da: ' + r.name + ' · ' + _saleArticleName(r),
        body: teile.join(', ') + '. Auf der Laborseite unter Nachproduzieren ansetzen.'
      });
    }
    if ((alt == null ? null : alt) !== soll) setze.run(soll, r.strainId, type, ml);
    // Gedeckt: die Meldung in der Glocke ist erledigt, bei allen.
    if (alt != null && soll == null) dismissNotificationsFor(db, 'sale_uncovered', 'sale', r.strainId + '/' + r.slot);
  }
  return neu;
}

// ── Gedruckt, aber nicht gespeichert ──
// Ein Etikett, dessen Kennung danach nicht in der App steht, klebt auf einem
// Glas oder Beutel, den die App nirgends zaehlt: kein Bestand, kein Billbee,
// nichts auf der Nachproduzieren-Liste. So fehlten Petrischalen wochenlang,
// bis jemand eine scannte. Darum merkt sich der Server jede gedruckte Kennung
// und fragt ein paar Minuten spaeter nach; fehlt sie, meldet die Glocke es am
// selben Tag.
//
// Die Kennung steht als erste Zeile auf jedem Kultur- und Beutel-Etikett, vor
// einer Herkunft ("<- PD-...") und vor allem anderen. Der Strichcode taugt
// nicht: er traegt meist eine Nummer aus der Registry, nicht die Kennung.
// Die Beutelnummer hat eine bis drei Stellen: Bloecke aus einem Substratansatz
// werden nur so breit gezaehlt, wie die Charge gross ist ("-7" bei acht).
const LABEL_ID_RE = /(?<![A-Z0-9-])[A-Z0-9]+(?:-[A-Z0-9]+)*-\d{6}-\d{2}(?:-\d{1,3})?(?![\dA-Z-])/;
function labelIdsFromZpl(zpl) {
  const ids = new Set();
  for (const label of String(zpl || '')
    .split('^XA')
    .slice(1)) {
    // Nur Textfelder; ein Strichcode oder QR-Code ist kein Text. Eine Kennung,
    // die am Bindestrich umbrochen wurde, steht wieder in einem Stueck da.
    const zeilen = label
      .split('^FS')
      .filter((f) => f.includes('^FD') && !/\^B[CQ]/.test(f))
      .map((f) => f.slice(f.indexOf('^FD') + 3));
    const m = zeilen.join('\n').replace(/-\n/g, '-').match(LABEL_ID_RE);
    if (m) ids.add(m[0]);
  }
  return [...ids];
}

/** Merkt sich die Kennungen eines gedruckten Auftrags. Gibt ihre Zahl zurueck. */
function recordPrintedLabels(db, zpl, now = new Date()) {
  const ids = labelIdsFromZpl(zpl);
  const merke = db.prepare(
    `INSERT INTO printed_labels(label_id, printed_at, checked) VALUES(?, ?, 0)
     ON CONFLICT(label_id) DO UPDATE SET printed_at = excluded.printed_at, checked = 0`
  );
  for (const id of ids) merke.run(id, now.toISOString());
  return ids.length;
}

// Die Druckseite oben: was in den letzten DRUCK_TAGE Tagen angelegt wurde und
// noch nie aus dem Drucker kam, und das zuletzt Angelegte zum Nachdrucken.
// "Später" im Etiketten-Fenster heisst damit nur: es steht hier, bis es
// gedruckt ist. Vorher hiess es: in der Chargenliste suchen, unter allen.
//
// Gedruckt ist, was in printed_labels steht (jeder Druck ueber printZPL, seit
// 28.10.2026). checked = 2 ist "hat schon ein Etikett", ohne Druck abgehakt
// (druckErledigt) — unsavedLabels prueft nur checked = 0.
const DRUCK_TAGE = 14;
const DRUCK_ZULETZT = 8;
function druckListe(db, now = new Date()) {
  const seit = new Date(now.getTime() - DRUCK_TAGE * 864e5).toISOString();
  const gedruckt = new Set(
    db
      .prepare('SELECT label_id FROM printed_labels')
      .all()
      .map((r) => String(r.label_id).toUpperCase())
  );
  const sorte = new Map(
    db
      .prepare('SELECT id, name FROM mushroom_strains')
      .all()
      .map((r) => [r.id, r.name])
  );
  const gruppen = [];
  // Kulturen: was zusammen angelegt wurde, hat denselben Zeitpunkt, dieselbe
  // Art und Herkunft — eine Zeile, wie im Etiketten-Fenster.
  const kulturen = new Map();
  const kRows = db
    .prepare(
      `SELECT id, type, species, strain_id, strain_text, parent_id, created, ml FROM cultures
        WHERE created >= ? AND status IN ('active', 'stored') ORDER BY created DESC, id`
    )
    .all(seit);
  for (const c of kRows) {
    const key = [c.type, c.created, c.parent_id || '', c.strain_id || '', c.ml || ''].join('|');
    let g = kulturen.get(key);
    if (!g) {
      g = {
        kind: 'culture',
        type: c.type,
        species: sorte.get(c.strain_id) || c.species || '',
        strainText: c.strain_text || '',
        ml: c.ml == null ? null : c.ml,
        parentId: c.parent_id || null,
        created: c.created,
        alle: []
      };
      kulturen.set(key, g);
      gruppen.push(g);
    }
    g.alle.push(c.id);
  }
  // Beutel je Charge. Nicht: Chargen aus der Zaehlung (die Beutel standen schon
  // mit Etikett im Regal) und Beutel, die schon wieder weg sind.
  const zonen = getBagZoneMap(db);
  const gescannt = db.prepare('SELECT 1 FROM scan_log WHERE bag = ? LIMIT 1');
  const beutel = db.prepare('SELECT bag_id FROM bags WHERE batch_id = ? ORDER BY bag_id');
  const bRows = db
    .prepare(
      `SELECT batch_id, batch_type, species, strain_id, strain_text, bag_kg, created FROM batches
        WHERE created >= ? AND batch_id NOT LIKE '%-ZAEHL-%' ORDER BY created DESC`
    )
    .all(seit);
  for (const b of bRows) {
    const ids = beutel
      .all(b.batch_id)
      .map((r) => r.bag_id)
      .filter((id) => zonen.has(id) || !gescannt.get(id));
    if (!ids.length) continue;
    gruppen.push({
      kind: 'bags',
      type: b.batch_type || 'block',
      batchId: b.batch_id,
      species: sorte.get(b.strain_id) || b.species || '',
      strainText: b.strain_text || '',
      bagKg: b.bag_kg == null ? null : b.bag_kg,
      created: b.created,
      alle: ids
    });
  }
  gruppen.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  for (const g of gruppen) g.offen = g.alle.filter((id) => !gedruckt.has(id.toUpperCase()));
  return { tage: DRUCK_TAGE, offen: gruppen.filter((g) => g.offen.length), zuletzt: gruppen.slice(0, DRUCK_ZULETZT) };
}

// "Hat schon ein Etikett": aus der Liste oben, ohne zu drucken. zurueck nimmt
// genau das wieder heraus — nie einen echten Druck (checked 0/1). Nur
// Kennungen, die es als Kultur oder Beutel gibt. Gibt die Zahl zurueck.
function druckErledigt(db, ids, zurueck = false, now = new Date()) {
  const liste = [
    ...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x.length <= 200))
  ].slice(0, 500);
  const da = (id) =>
    db.prepare('SELECT 1 FROM cultures WHERE id = ?').get(id) ||
    db.prepare('SELECT 1 FROM bags WHERE bag_id = ?').get(id);
  const rein = db.prepare(
    `INSERT INTO printed_labels(label_id, printed_at, checked) VALUES(?, ?, 2) ON CONFLICT(label_id) DO NOTHING`
  );
  const raus = db.prepare('DELETE FROM printed_labels WHERE label_id = ? AND checked = 2');
  let n = 0;
  for (const id of liste) {
    if (zurueck) n += Number(raus.run(id).changes);
    else if (da(id)) n += Number(rein.run(id, now.toISOString()).changes);
  }
  return n;
}

/**
 * Die gedruckten Kennungen, die `graceMs` nach dem Druck nicht in der App
 * stehen: keine Kultur, kein Beutel, keine Charge. Jede wird einmal geprueft;
 * wer sie danach aufnimmt, hoert nichts mehr. Nach 30 Tagen wird vergessen.
 */
function unsavedLabels(db, now = new Date(), graceMs = 5 * 60 * 1000) {
  const bis = new Date(now.getTime() - graceMs).toISOString();
  const offen = db
    .prepare('SELECT label_id, printed_at FROM printed_labels WHERE checked = 0 AND printed_at <= ?')
    .all(bis);
  const da = (id) =>
    db.prepare('SELECT 1 FROM cultures WHERE id = ? COLLATE NOCASE').get(id) ||
    db.prepare('SELECT 1 FROM bags WHERE bag_id = ? COLLATE NOCASE').get(id) ||
    db.prepare('SELECT 1 FROM batches WHERE batch_id = ? COLLATE NOCASE').get(id);
  const erledigt = db.prepare('UPDATE printed_labels SET checked = 1 WHERE label_id = ?');
  const fehlt = [];
  for (const r of offen) {
    if (!da(r.label_id)) fehlt.push({ id: r.label_id, printedAt: r.printed_at });
    erledigt.run(r.label_id);
  }
  db.prepare('DELETE FROM printed_labels WHERE printed_at < ?').run(new Date(now.getTime() - 30 * 864e5).toISOString());
  return fehlt;
}

// Koernerbrut im Regal je Art in kg, alle Beutelgroessen: was fertig ist und
// was noch waechst, ohne die in der Kontamination. Der Vorrat fuer die
// Bloecke, gegen min_spawn_kg; die
// Beutel, die ein Shop verkauft, zaehlt _grainSaleStock je Groesse.
// Beutel ohne Platz (SQL_OHNE_PLATZ) zaehlen mit: seit #887 steht neue
// Koernerbrut bis nach der Pruefung nirgends.
function _grainKgOnShelf(db, nowIso) {
  const imRegal = getStockBagZoneMap(db);
  const out = new Map();
  const rows = db
    .prepare(
      `SELECT b.bag_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg, ba.strain_id, ba.due, ${SQL_OHNE_PLATZ} AS ohne_platz
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id IS NOT NULL`
    )
    .all();
  for (const r of rows) {
    if (!imRegal.has(r.bag_id) && !r.ohne_platz) continue;
    const z = out.get(r.strain_id) || { ready: 0, growing: 0, readyAt: null };
    if (!r.due || r.due <= nowIso) z.ready += Number(r.kg);
    else {
      z.growing += Number(r.kg);
      if (!z.readyAt || r.due < z.readyAt) z.readyAt = r.due;
    }
    out.set(r.strain_id, z);
  }
  return out;
}

// ── Koernerbrut-Plan (v123) ──────────────────────────────────────
// Wie viel Koernerbrut eine Art pro Woche braucht, und wie viel davon jetzt
// angesetzt werden muss, damit sie reicht und nichts alt wird.
//
// Bedarf pro Woche = Bloecke pro Woche x Blockgewicht x Koernerbrut-% der Art
// (rec_bag_kg, rec_spawn_pct), plus was online verkauft wird. Bloecke pro Woche
// ist der Plan der Art (week_blocks), ohne Plan das, was in den letzten acht
// Wochen angelegt wurde; online sind die Bestellungen der letzten acht Wochen
// an den Koernerbrut-SKUs der Art. Mit jeder Woche Daten wird die Zahl genauer.
//
// Soll ist der Bedarf, bis frisch angesetzte Koernerbrut fertig ist (so lange
// brauchten die letzten Koernerbrut-Chargen der Art), plus eine Woche bis zum
// naechsten Ansetzen. Nie mehr, als bis zum Hoechstalter (grain_max_days)
// verbraucht wird. Was am Soll fehlt, setzt man an, wie bei jedem Fach.
//
// Alt wird, was bei diesem Bedarf, die aelteste Charge zuerst, sein
// Hoechstalter erreicht, bevor sie dran ist.
const KB_PLAN_WEEKS = 8;
const KB_MESS_WEEKS = 12;
const KB_LEAD_DAYS = 14; // fertig nach, solange eine Art keine Koernerbrut-Charge hat
const _kbR1 = (n) => Math.round(n * 10) / 10;

function _kbMedian(a) {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Tag fuer Tag: zuerst wird alt, was heute sein Hoechstalter erreicht; dann
// geht der Tagesbedarf aus dem, was fertig ist, die aelteste Charge zuerst.
function _kbAltwerden(lots, proTag, maxDays, nowMs) {
  if (!(maxDays > 0) || !lots.length) return { kg: 0, at: null };
  const rest = lots
    .map((l) => ({ kg: l.kg, ready: l.readyMs, ende: l.madeMs + maxDays * DAY_MS }))
    .sort((a, b) => a.ende - b.ende);
  const bis = Math.max(...rest.map((l) => l.ende));
  let alt = 0;
  let at = null;
  for (let tag = nowMs; ; tag += DAY_MS) {
    for (const l of rest) {
      if (l.kg > 0 && l.ende <= tag) {
        alt += l.kg;
        if (at === null || l.ende < at) at = l.ende;
        l.kg = 0;
      }
    }
    if (tag > bis) break;
    let bedarf = proTag;
    for (const l of rest) {
      if (bedarf <= 0) break;
      if (l.kg <= 0 || l.ready > tag) continue;
      const nimm = Math.min(l.kg, bedarf);
      l.kg -= nimm;
      bedarf -= nimm;
    }
  }
  return { kg: _kbR1(alt), at: at === null ? null : new Date(at).toISOString() };
}

/**
 * Der Koernerbrut-Plan je Art (Map strainId -> Plan). Die Zahlen sind auf ein
 * Zehntel gerundet, das Soll auf ein halbes Kilo nach oben.
 */
function grainPlan(db, now = new Date()) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const seit = new Date(nowMs - KB_PLAN_WEEKS * 7 * DAY_MS).toISOString();
  const seitMess = new Date(nowMs - KB_MESS_WEEKS * 7 * DAY_MS).toISOString();

  const bloecke = new Map();
  for (const r of db
    .prepare(
      `SELECT strain_id, SUM(qty) AS n FROM batches
        WHERE COALESCE(batch_type, '') <> 'grain' AND strain_id IS NOT NULL AND created >= ? AND created <= ?
        GROUP BY strain_id`
    )
    .all(seit, nowIso))
    bloecke.set(r.strain_id, Number(r.n) || 0);

  // Online: Bestellzeilen an den Koernerbrut-SKUs der Art, mal ihrer Beutelgroesse.
  const skus = new Map();
  for (const s of db
    .prepare(`SELECT strain_id, sku, ml FROM syringe_stock_sku WHERE type = 'GS' AND sku IS NOT NULL AND sku <> ''`)
    .all())
    skus.set(s.sku, s);
  const online = new Map();
  for (const r of db
    .prepare(
      `SELECT i.channel_sku AS sku, SUM(i.qty) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status <> 'cancelled' AND i.qty > 0 AND o.order_date >= ? AND o.order_date <= ?
        GROUP BY i.channel_sku`
    )
    .all(seit.slice(0, 19), nowIso.slice(0, 19))) {
    const s = skus.get(r.sku);
    if (s) online.set(s.strain_id, (online.get(s.strain_id) || 0) + Number(r.n) * Number(s.ml));
  }

  // Fertig nach: der Median der letzten drei Koernerbrut-Chargen der Art.
  const reif = new Map();
  for (const r of db
    .prepare(
      `SELECT strain_id, days FROM batches
        WHERE batch_type = 'grain' AND strain_id IS NOT NULL AND days > 0 ORDER BY created DESC`
    )
    .all()) {
    const a = reif.get(r.strain_id) || [];
    if (a.length < 3) a.push(Number(r.days));
    reif.set(r.strain_id, a);
  }

  // Was im Regal steht, je Charge: dieselben Beutel, die der kg-Vorrat zaehlt,
  // auch die noch ohne Platz.
  const imRegal = getStockBagZoneMap(db);
  const lose = new Map();
  for (const r of db
    .prepare(
      `SELECT b.bag_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg, ba.strain_id, ba.batch_id, ba.created, ba.due,
              ${SQL_OHNE_PLATZ} AS ohne_platz
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id IS NOT NULL`
    )
    .all()) {
    if (!imRegal.has(r.bag_id) && !r.ohne_platz) continue;
    let m = lose.get(r.strain_id);
    if (!m) lose.set(r.strain_id, (m = new Map()));
    const made = Date.parse(r.created);
    const l = m.get(r.batch_id) || { kg: 0, madeMs: made, readyMs: r.due ? Date.parse(r.due) : made };
    l.kg += Number(r.kg);
    m.set(r.batch_id, l);
  }

  // Gemessen: Koernerbrut, die beim Anlegen in eine Block-Charge gescannt wurde
  // (REMOVE "spawn:<Charge>"), gegen das Gewicht der Bloecke, zwoelf Wochen.
  const kbIn = new Map();
  for (const r of db
    .prepare(
      `SELECT s.reason, SUM(COALESCE(gb.bag_kg, g.bag_kg, 3)) AS kg
         FROM scan_log s JOIN bags gb ON gb.bag_id = s.bag JOIN batches g ON g.batch_id = gb.batch_id
        WHERE s.action = 'REMOVE' AND s.reason LIKE 'spawn:%' AND g.batch_type = 'grain'
        GROUP BY s.reason`
    )
    .all())
    kbIn.set(String(r.reason).slice(6), Number(r.kg));
  const mess = new Map();
  for (const r of db
    .prepare(
      `SELECT batch_id, strain_id, qty, bag_kg FROM batches
        WHERE COALESCE(batch_type, '') <> 'grain' AND strain_id IS NOT NULL AND created >= ? AND created <= ?`
    )
    .all(seitMess, nowIso)) {
    const g = kbIn.get(r.batch_id);
    if (!g || !(r.bag_kg > 0) || !(r.qty > 0)) continue;
    const m = mess.get(r.strain_id) || { g: 0, b: 0, n: 0 };
    m.g += g;
    m.b += r.qty * r.bag_kg;
    m.n++;
    mess.set(r.strain_id, m);
  }

  const out = new Map();
  for (const ms of db
    .prepare('SELECT id, rec_bag_kg, rec_spawn_pct, week_blocks, grain_max_days FROM mushroom_strains')
    .all()) {
    const ist = (bloecke.get(ms.id) || 0) / KB_PLAN_WEEKS;
    const plan = ms.week_blocks == null ? null : Number(ms.week_blocks);
    const proWoche = plan != null ? plan : ist;
    const blockKg = Number(ms.rec_bag_kg) || 0;
    const pct = Number(ms.rec_spawn_pct) || 0;
    const fuerBloecke = (proWoche * blockKg * pct) / 100;
    const onl = (online.get(ms.id) || 0) / KB_PLAN_WEEKS;
    const bedarf = fuerBloecke + onl;
    const r = reif.get(ms.id);
    const lead = r && r.length ? Math.round(_kbMedian(r)) : KB_LEAD_DAYS;
    const maxDays = ms.grain_max_days > 0 ? Number(ms.grain_max_days) : null;
    let soll = (bedarf * (lead + 7)) / 7;
    let capped = false;
    if (maxDays && soll > (bedarf * maxDays) / 7) {
      soll = (bedarf * maxDays) / 7;
      capped = true;
    }
    const lots = [...(lose.get(ms.id) || new Map()).values()];
    const alt = _kbAltwerden(lots, bedarf / 7, maxDays, nowMs);
    const m = mess.get(ms.id);
    out.set(ms.id, {
      weekBlocks: plan,
      blocksWeekActual: _kbR1(ist),
      blocksWeek: _kbR1(proWoche),
      blockKg,
      spawnPct: pct,
      blocksKgWeek: _kbR1(fuerBloecke),
      onlineKgWeek: _kbR1(onl),
      needKgWeek: _kbR1(bedarf),
      leadDays: lead,
      sollKg: Math.ceil(soll * 2 - 1e-9) / 2,
      capped,
      grainMaxDays: maxDays,
      oldKg: alt.kg,
      oldAt: alt.at,
      measuredPct: m && m.b > 0 ? _kbR1((100 * m.g) / m.b) : null,
      measuredBatches: m ? m.n : 0
    });
  }
  return out;
}

/**
 * Der Laborbestand je Art, alles an einer Stelle: Slants, Fluessigkultur,
 * Petrischalen, Spritzen je Groesse, der Koernerbrut-Vorrat in kg und die
 * Beutel, die ein Shop verkauft. Je Feld eine Zahl (have), was waechst, was
 * bestellt ist, ein Soll und was daraus fehlt (make, urgency wie saleNeed).
 *
 * Das Soll steht dort, wo es schon immer stand: Slants, Fluessigkultur,
 * Petrischale und der kg-Vorrat an der Sorte (min_mc, min_lc, min_pd,
 * min_spawn_kg), eine Spritzengroesse und ein Verkaufsbeutel an ihrer SKU.
 * Eine Art ausser Programm hat kein Soll; nur ihre offenen Bestellungen
 * zaehlen noch, denn die wartet jemand.
 *
 * Jede Art steht da; eine ausser Programm ohne Bestand, Bestellung und Shop
 * heisst ruht, und die Laborseite klappt sie ein. Gezaehlt wird ueberall
 * gleich: Kulturen aktiv und gelagert, Koernerbrut was im Regal steht. Eine
 * Kultur in der Forschung (research_at) ist kein Bestand: sie steht im Labor,
 * aber nicht fuer die Produktion oder den Verkauf bereit.
 */
function labStock(db, now = new Date()) {
  const nowIso = now.toISOString();
  const sale = listSyringeStock(db, now);
  const kg = _grainKgOnShelf(db, nowIso);
  const plan = grainPlan(db, now);
  const kulturen = new Map();
  for (const r of db
    .prepare(
      `SELECT ms.id AS strain_id, c.type, COUNT(*) AS n
         FROM cultures c JOIN mushroom_strains ms
           ON c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name)
        WHERE c.type IN ('MC', 'LC') AND c.status IN ('active', 'stored') AND c.research_at IS NULL
        GROUP BY ms.id, c.type`
    )
    .all())
    kulturen.set(r.strain_id + ':' + r.type, r.n);
  const strains = db
    .prepare(
      `SELECT id, name, kuerzel, im_programm, min_mc, min_lc, min_pd, min_spawn_kg
         FROM mushroom_strains ORDER BY name COLLATE NOCASE`
    )
    .all();
  const faecher = labFaecher(db, now);
  const out = [];
  for (const ms of strains) {
    const imProgramm = ms.im_programm !== 0;
    const feld = (key, have, soll, extra = {}) => {
      const growing = extra.growing || 0;
      const ordered = extra.ordered || 0;
      const need = saleNeed({ count: have, growing, ordered, soll: imProgramm ? soll : null });
      return { key, have, growing, ordered, soll: soll || null, ...need, ...extra };
    };
    const shop = (r) =>
      r && r.sku
        ? {
            sku: r.sku,
            report: r.report,
            pushedCount: r.pushedCount,
            pushedAt: r.pushedAt,
            billbeeStock: r.billbeeStock,
            lastError: r.lastError
          }
        : null;
    const mine = sale.filter((r) => r.strainId === ms.id);
    const pd = mine.find((r) => r.type === 'PD');
    const items = [
      feld('MC', kulturen.get(ms.id + ':MC') || 0, ms.min_mc),
      feld('LC', kulturen.get(ms.id + ':LC') || 0, ms.min_lc),
      feld('PD', pd ? pd.count : 0, ms.min_pd, { ordered: (pd && pd.ordered) || 0, shop: shop(pd) })
    ];
    for (const r of mine.filter((x) => x.type === 'SY' && (x.sku || x.count > 0 || x.opened > 0)))
      items.push(
        feld('SY' + r.ml, r.count, r.soll, {
          ml: r.ml,
          ordered: r.ordered || 0,
          shop: shop(r),
          opened: r.opened || 0,
          openedMl: r.openedMl || 0
        })
      );
    const g = kg.get(ms.id) || { ready: 0, growing: 0, readyAt: null };
    // Das Soll des kg-Vorrats rechnet der Koernerbrut-Plan, sobald die Art in
    // den letzten acht Wochen etwas verbraucht hat oder einen Plan hat; sonst
    // gilt der Mindestbestand von Hand (min_spawn_kg), wie bisher. Ein Plan von
    // 0 Bloecken ist auch ein Plan: dann soll nur da sein, was online geht, und
    // nicht der alte Mindestbestand.
    const p = plan.get(ms.id) || null;
    const auto = !!(p && (p.needKgWeek > 0 || p.weekBlocks != null));
    items.push(
      feld('GSKG', Math.round(g.ready * 10) / 10, auto ? p.sollKg : ms.min_spawn_kg, {
        growing: Math.round(g.growing * 10) / 10,
        readyAt: g.readyAt,
        auto,
        plan: p
      })
    );
    for (const r of mine.filter((x) => x.type === 'GS' && x.sku))
      items.push(
        feld('kb' + r.kg, r.count, r.soll, {
          kg: r.kg,
          growing: r.growing || 0,
          readyAt: r.readyAt,
          ordered: r.ordered || 0,
          shop: shop(r)
        })
      );
    // Ruhend: ausser Programm, und nichts da, nichts bestellt, kein Shop. Sie
    // steht trotzdem in der Liste, eingeklappt, sonst liesse sie sich auf der
    // Laborseite nie wieder einschalten.
    const hatWas = items.some((i) => i.have > 0 || i.growing > 0 || i.shop || i.ordered > 0);
    const ruht = !imProgramm && !hatWas;
    out.push({
      strainId: ms.id,
      name: ms.name,
      kuerzel: ms.kuerzel || '',
      imProgramm,
      ruht,
      items,
      fach: (faecher.get(ms.id) || {}).fach || [],
      // Das Sammeletikett der Spritzen (Slot 'SY'), mit ihrer Summe.
      sy: (faecher.get(ms.id) || {}).sy || null,
      // Das Koernerbrut-Etikett der Art (Slot 'KB'), mit allen Beuteln zusammen.
      kb: (faecher.get(ms.id) || {}).kb || null
    });
  }
  return out;
}

// ── Laborfach: eine Art in einem Gefaess ──────────────────────
// Ein Fach ist, was auf einem Etikett am Regal oder im Kuehlschrank steht:
// Shiitake-Petrischalen, Austernpilz-Spritzen 10 ml, Koernerbrut 3 kg. Gezaehlt
// wird es nicht eigens. Der Bestand sind die Schalen, Spritzen und Beutel selbst,
// derselbe, den Billbee bekommt und Nachproduzieren liest; das Fach gibt ihm ein
// Etikett zum Scannen und einen Alarm.
//
// Slot: 'LC' (FK-Glas), 'PD' (Petrischale), 'SY10' / 'SY20' / 'SY50' (Spritze je
// Groesse), 'KB<kg>' (Koernerbrut je Beutelgroesse; 'KB3', auch 'KB1.5').
// Dazu 'SY' allein: das Etikett fuer das Fach, in dem alle Spritzen einer Art
// liegen. Es zaehlt nichts und hat keinen Alarm; wer es scannt, waehlt im
// Blatt die Groesse. Koernerbrut liegt je Groesse woanders und hat deshalb
// kein solches Sammeletikett.
function _fachSlot(slot) {
  const s = String(slot == null ? '' : slot)
    .trim()
    .toUpperCase();
  if (s === 'LC' || s === 'PD') return { slot: s, kind: s, size: null };
  // Das Sammeletikett: alle Spritzen einer Art, und seit der Monatszaehlung
  // auch alle Beutel Koernerbrut einer Art (ein Etikett je Art statt je Groesse).
  if (s === 'SY' || s === 'KB') return { slot: s, kind: s, size: null, group: true };
  let m = s.match(/^SY(\d+)$/);
  if (m && SYRINGE_SIZES.includes(Number(m[1]))) return { slot: s, kind: 'SY', size: Number(m[1]) };
  m = s.match(/^KB(\d+(?:\.\d+)?)$/);
  if (m) {
    const kg = Math.round(Number(m[1]) * 10) / 10;
    if (kg > 0 && kg <= 50) return { slot: 'KB' + kg, kind: 'KB', size: kg };
  }
  throw new Error('Dieses Fach gibt es nicht: ' + slot);
}
const _kbSlot = (kg) => 'KB' + Math.round(Number(kg) * 10) / 10;
const _FACH_ORDER = { LC: 0, PD: 1, SY: 2, KB: 3 };
function _fachCmp(a, b) {
  const x = _fachSlot(a);
  const y = _fachSlot(b);
  return _FACH_ORDER[x.kind] - _FACH_ORDER[y.kind] || (x.size || 0) - (y.size || 0);
}

// Wie das Fach in Meldungen heisst, nach dem Namen der Art.
function labFachText(slot) {
  const f = _fachSlot(slot);
  if (f.kind === 'LC') return 'FK-Glas';
  if (f.kind === 'PD') return 'Petri';
  if (f.group) return f.kind === 'KB' ? 'Körnerbrut' : 'Spritzen';
  if (f.kind === 'SY') return 'Spritze ' + f.size + ' ml';
  return 'Körnerbrut ' + String(f.size).replace('.', ',') + ' kg';
}

// Was in jedem Fach ist, als "<Art>:<Slot>" → { have, growing, readyAt }. Gezaehlt
// wie ueberall: Kulturen aktiv und gelagert; Koernerbrut, was im Regal steht,
// fertig ab dem Faelligkeitstag der Charge (wie _grainSaleStock, aber jede
// Beutelgroesse, auch die fuer die eigenen Bloecke). Ein Fach ist eine Art und
// eine Groesse, kein Platz: ein Beutel ohne Platz gehoert in seins, wie in den
// kg-Vorrat (_grainKgOnShelf).
function _labFachCounts(db, nowIso) {
  const out = new Map();
  const st = SYRINGE_STOCK_STATUSES.map(() => '?').join(',');
  const kulturen = db
    .prepare(
      `SELECT ms.id AS strain_id, c.type, CASE WHEN c.type = 'SY' THEN COALESCE(c.ml, 10) ELSE 0 END AS ml,
              SUM(CASE WHEN c.rest_ml IS NULL THEN 1 ELSE 0 END) AS n,
              SUM(CASE WHEN c.rest_ml IS NULL THEN 0 ELSE 1 END) AS opened,
              COALESCE(SUM(c.rest_ml), 0) AS opened_ml
         FROM cultures c JOIN mushroom_strains ms
           ON c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name)
        WHERE c.type IN ('LC', 'PD', 'SY') AND c.status IN (${st}) AND c.research_at IS NULL
        GROUP BY ms.id, c.type, CASE WHEN c.type = 'SY' THEN COALESCE(c.ml, 10) ELSE 0 END`
    )
    .all(...SYRINGE_STOCK_STATUSES);
  for (const r of kulturen) {
    const slot = r.type === 'SY' ? 'SY' + r.ml : r.type;
    // Eine angebrochene Spritze ist keine fertige ihrer Groesse: sie steht
    // daneben, mit ihrem Rest (rest_ml).
    out.set(r.strain_id + ':' + slot, {
      have: r.n,
      growing: 0,
      readyAt: null,
      ...(r.opened ? { opened: r.opened, openedMl: r.opened_ml } : {})
    });
  }
  const imRegal = getStockBagZoneMap(db);
  const beutel = db
    .prepare(
      `SELECT b.bag_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg, ba.strain_id, ba.due, ${SQL_OHNE_PLATZ} AS ohne_platz
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id IS NOT NULL`
    )
    .all();
  for (const r of beutel) {
    if (!imRegal.has(r.bag_id) && !r.ohne_platz) continue;
    const key = r.strain_id + ':' + _kbSlot(r.kg);
    const z = out.get(key) || { have: 0, growing: 0, readyAt: null };
    if (!r.due || r.due <= nowIso) z.have++;
    else {
      z.growing++;
      if (!z.readyAt || r.due < z.readyAt) z.readyAt = r.due;
    }
    out.set(key, z);
  }
  return out;
}

// Welche Spritzen- und Beutelgroessen es je Art schon einmal gab, egal ob noch
// etwas da ist: "<Art>:<Slot>". Eine leere Groesse soll mit 0 dastehen, nicht
// aus der Zeile fallen; leer ist genau das, was man sehen muss.
function _labFachJemals(db) {
  const out = new Set();
  for (const r of db
    .prepare(
      `SELECT DISTINCT ms.id AS strain_id, COALESCE(c.ml, 10) AS ml
         FROM cultures c JOIN mushroom_strains ms
           ON c.strain_id = ms.id OR (c.strain_id IS NULL AND c.species = ms.name)
        WHERE c.type = 'SY'`
    )
    .all())
    out.add(r.strain_id + ':SY' + r.ml);
  for (const r of db
    .prepare(
      `SELECT DISTINCT ba.strain_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id IS NOT NULL`
    )
    .all())
    out.add(r.strain_id + ':' + _kbSlot(r.kg));
  return out;
}

function _fachCtx(db, now) {
  const skus = new Map();
  for (const s of db.prepare('SELECT * FROM syringe_stock_sku').all())
    skus.set(s.strain_id + ':' + s.type + ':' + s.ml, s);
  const barcodes = new Map(
    db
      .prepare("SELECT entity_id, barcode FROM barcodes WHERE entity_type = 'labfach'")
      .all()
      .map((r) => [String(r.entity_id), r.barcode])
  );
  return {
    counts: _labFachCounts(db, now.toISOString()),
    skus,
    barcodes,
    ordered: _openOrderedBySku(db),
    rows: db.prepare('SELECT * FROM lab_fach').all(),
    jemals: _labFachJemals(db)
  };
}

// Ein Fach, wie die App es zeigt. Das Soll ist sein Alarm, und es steht, wo es
// schon stand: an der Art fuer FK und Petri (min_lc, min_pd, dieselben Felder
// wie Nachproduzieren und die Pilzsorten-Seite), an der Shop-SKU fuer eine
// Spritzen- oder Beutelgroesse, die ein Shop verkauft; nur sonst am Fach selbst.
// Knapp (low) heisst dasselbe wie gelb oder rot in Nachproduzieren (saleNeed).
function _fachView(ctx, ms, slot, row) {
  const f = _fachSlot(slot);
  const imProgramm = ms.im_programm !== 0;
  const kopf = {
    id: row ? row.id : null,
    barcode: row ? ctx.barcodes.get(String(row.id)) || null : null,
    strainId: ms.id,
    name: ms.name,
    slot: f.slot,
    kind: f.kind,
    size: f.size
  };
  if (f.group) {
    // Das Sammelfach (alle Spritzen, alle Beutel Koernerbrut einer Art): nur das
    // Etikett und, zur Uebersicht, wie viele es zusammen sind. Alarm und Soll hat
    // jede Groesse selbst.
    let have = 0;
    let growing = 0;
    const pre = ms.id + ':' + f.kind;
    for (const [key, c] of ctx.counts) {
      if (!key.startsWith(pre) || !/\d/.test(key.slice(pre.length, pre.length + 1))) continue;
      have += c.have;
      growing += c.growing;
    }
    const leer = { readyAt: null, soll: null, ordered: 0, sku: '', low: false, urgency: null };
    return { ...kopf, group: true, have, growing, imProgramm, ...leer };
  }
  const c = ctx.counts.get(ms.id + ':' + f.slot) || { have: 0, growing: 0, readyAt: null };
  let sku = null;
  if (f.kind === 'SY') sku = ctx.skus.get(ms.id + ':SY:' + f.size);
  else if (f.kind === 'KB') sku = ctx.skus.get(ms.id + ':GS:' + f.size);
  else if (f.kind === 'PD') sku = ctx.skus.get(ms.id + ':PD:0');
  let soll;
  if (f.kind === 'LC') soll = ms.min_lc;
  else if (f.kind === 'PD') soll = ms.min_pd;
  // Eine Groesse, die erst spaeter eine Shop-SKU bekam: deren Soll ist dann noch
  // leer, und der Alarm, der am Fach stand, gilt weiter, bis jemand ihn neu setzt.
  else soll = (sku && sku.soll) || (row ? row.min_stock : null);
  soll = soll || null;
  const ordered = sku ? ctx.ordered.get(sku.sku) || 0 : 0;
  const need = saleNeed({ count: c.have, growing: c.growing, ordered, soll: imProgramm ? soll : null });
  return {
    ...kopf,
    have: c.have,
    growing: c.growing,
    readyAt: c.readyAt,
    opened: c.opened || 0,
    openedMl: c.openedMl || 0,
    soll,
    ordered,
    sku: sku ? sku.sku : '',
    imProgramm,
    low: need.make > 0,
    urgency: need.urgency
  };
}

const _FACH_STRAIN_COLS = 'id, name, im_programm, min_lc, min_pd';

// Die Faecher je Art (Map Art-id → Liste), fuer Labor → Bestand. FK und Petri
// hat jede Art. Eine Spritzen- oder Beutelgroesse steht da, sobald es sie gibt
// oder je gab: etwas darin, schon einmal etwas darin (dann mit 0), ein
// Etikett, eine Shop-SKU. Eine Art im Programm ohne jede
// Spritze bekommt die 10er, damit man dort anfangen kann; die anderen Groessen
// erreicht man im Blatt.
function labFaecher(db, now = new Date()) {
  const ctx = _fachCtx(db, now);
  const rowBy = new Map(ctx.rows.map((r) => [r.strain_id + ':' + r.slot, r]));
  const out = new Map();
  for (const ms of db.prepare(`SELECT ${_FACH_STRAIN_COLS} FROM mushroom_strains`).all()) {
    const slots = new Set(['LC', 'PD']);
    const pre = ms.id + ':';
    for (const key of [...ctx.counts.keys(), ...rowBy.keys(), ...ctx.jemals]) {
      if (key.startsWith(pre) && /^(SY|KB)\d/.test(key.slice(pre.length))) slots.add(key.slice(pre.length));
    }
    for (const [key, s] of ctx.skus) {
      if (!key.startsWith(pre)) continue;
      if (s.type === 'SY') slots.add('SY' + s.ml);
      else if (s.type === 'GS') slots.add(_kbSlot(s.ml));
    }
    if (![...slots].some((s) => s.startsWith('SY')) && ms.im_programm !== 0) slots.add('SY10');
    out.set(ms.id, {
      fach: [...slots].sort(_fachCmp).map((s) => _fachView(ctx, ms, s, rowBy.get(pre + s))),
      sy: _fachView(ctx, ms, 'SY', rowBy.get(pre + 'SY')),
      kb: _fachView(ctx, ms, 'KB', rowBy.get(pre + 'KB'))
    });
  }
  return out;
}

function getLabFach(db, id) {
  const row = db.prepare('SELECT * FROM lab_fach WHERE id = ?').get(Number(id));
  if (!row) return null;
  const ms = db.prepare(`SELECT ${_FACH_STRAIN_COLS} FROM mushroom_strains WHERE id = ?`).get(row.strain_id);
  if (!ms) return null;
  return _fachView(_fachCtx(db, new Date()), ms, row.slot, row);
}

// Das Fach einer Art holen, und anlegen, wenn es noch keins gibt: mit seiner
// Nummer aus der Barcode-Liste, fuers Etikett. Das passiert, wenn jemand das
// Blatt oeffnet; ein Etikett gibt es also fuer jedes Fach, das man sieht.
function ensureLabFach(db, strainId, slot, info = {}) {
  const f = _fachSlot(slot);
  const ms = db.prepare('SELECT id FROM mushroom_strains WHERE id = ?').get(Number(strainId));
  if (!ms) throw new Error('Diese Art gibt es nicht');
  let row = db.prepare('SELECT id FROM lab_fach WHERE strain_id = ? AND slot = ?').get(ms.id, f.slot);
  if (!row) {
    row = _blockTx(db, () => {
      const id = db
        .prepare('INSERT INTO lab_fach(strain_id, slot, created) VALUES(?, ?, ?)')
        .run(ms.id, f.slot, new Date().toISOString()).lastInsertRowid;
      assignBarcode(db, 'labfach', String(id));
      return { id };
    });
    incrementDataVersion(db);
    info.created = true;
  }
  return getLabFach(db, row.id);
}

// Den Alarm eines Fachs setzen: 0 schaltet ihn aus. Geschrieben wird dorthin,
// wo _fachView das Soll liest.
function setLabFachAlarm(db, id, soll) {
  const row = db.prepare('SELECT * FROM lab_fach WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Dieses Fach gibt es nicht');
  const n = soll == null || soll === '' ? 0 : Number(soll);
  if (!Number.isInteger(n) || n < 0 || n > 500) throw new Error('Der Alarm ist eine ganze Zahl von 0 bis 500');
  const f = _fachSlot(row.slot);
  if (f.group) throw new Error('Den Alarm hat jede Größe selbst');
  if (f.kind === 'LC') db.prepare('UPDATE mushroom_strains SET min_lc = ? WHERE id = ?').run(n, row.strain_id);
  else if (f.kind === 'PD') db.prepare('UPDATE mushroom_strains SET min_pd = ? WHERE id = ?').run(n, row.strain_id);
  else {
    const r = db
      .prepare('UPDATE syringe_stock_sku SET soll = ? WHERE strain_id = ? AND type = ? AND ml = ?')
      .run(n || null, row.strain_id, f.kind === 'SY' ? 'SY' : 'GS', f.size);
    // Mit SKU gilt deren Soll; das am Fach wird geleert, sonst kaeme ein
    // ausgeschalteter Alarm ueber den Rueckfall in _fachView wieder.
    db.prepare('UPDATE lab_fach SET min_stock = ? WHERE id = ?').run(r.changes ? null : n || null, row.id);
  }
  incrementDataVersion(db);
  return getLabFach(db, row.id);
}

// Welche Faecher gerade unter ihr Soll gefallen sind, wie shelfLowAlerts: jedes
// nur einmal, bis es wieder reicht; dann ist der Alarm wieder scharf und die
// Meldung in der Glocke erledigt. Nur Faecher mit Etikett: eine Art, die nie
// jemand angesehen hat, laeutet nicht.
function labFachLowAlerts(db, now = new Date()) {
  const ctx = _fachCtx(db, now);
  if (!ctx.rows.length) return [];
  const strains = new Map(
    db
      .prepare(`SELECT ${_FACH_STRAIN_COLS} FROM mushroom_strains`)
      .all()
      .map((m) => [m.id, m])
  );
  const out = [];
  _blockTx(db, () => {
    for (const r of ctx.rows) {
      const ms = strains.get(r.strain_id);
      if (!ms) continue;
      const v = _fachView(ctx, ms, r.slot, r);
      if (v.group) continue;
      if (v.low && !r.low_alerted) {
        db.prepare('UPDATE lab_fach SET low_alerted = 1 WHERE id = ?').run(r.id);
        out.push({ ...v, text: labFachText(v.slot) });
      } else if (!v.low && r.low_alerted) {
        db.prepare('UPDATE lab_fach SET low_alerted = 0 WHERE id = ?').run(r.id);
        dismissNotificationsFor(db, 'lab_low', 'labfach', String(r.id));
      }
    }
  });
  return out;
}

// ── Koernerbrut zaehlen ───────────────────────────────────────
// Einmal im Monat: je Art und Beutelgroesse, wie viele fertige Beutel wirklich
// im Regal stehen. Im Alltag kommt jeder Beutel von selbst in den Bestand, wenn
// seine Charge angelegt und das Etikett gedruckt wird; gezaehlt wird nur, um zu
// sehen, ob die Zahl noch stimmt.
//
// Weniger als die App meinte: die aeltesten fertigen Beutel gehen hinaus, als
// REMOVE mit dem Grund "count" (kein Verbrauch, keine Kontamination). Mehr: die
// App legt sie an, als eigene Charge "aus der Zaehlung", fertig ab sofort, im
// Spawn-Zelt. Die nimmt weder Korn vom Lager noch Weizen aus dem Regal.
// Zurueck kommt das Ergebnis mit dem, was eine Rueckgaengig-Taste braucht.

// Fertige Beutel einer Art und Groesse im Regal, die aeltesten zuerst. Dieselben,
// die das Fach zaehlt (_labFachCounts), also auch die ohne Platz: die Zaehlung
// steht mit dessen Zahl vorbelegt da, und wer sie bestaetigt, bucht nichts.
function _fertigeKoernerBeutel(db, strainId, kg, nowIso) {
  const imRegal = getStockBagZoneMap(db);
  return db
    .prepare(
      `SELECT b.bag_id, b.batch_id, COALESCE(b.bag_kg, ba.bag_kg, 3) AS kg, ba.due, ba.species, ba.strain,
              ${SQL_OHNE_PLATZ} AS ohne_platz
         FROM bags b JOIN batches ba ON ba.batch_id = b.batch_id
        WHERE ba.batch_type = 'grain' AND ba.strain_id = ?`
    )
    .all(Number(strainId))
    .filter(
      (r) => (imRegal.has(r.bag_id) || r.ohne_platz) && _kbSlot(r.kg) === _kbSlot(kg) && (!r.due || r.due <= nowIso)
    )
    .map((r) => ({ ...r, zone: imRegal.get(r.bag_id) || null }))
    .sort((a, b) => String(a.due || '').localeCompare(String(b.due || '')) || a.bag_id.localeCompare(b.bag_id));
}

// changes: [{ strainId, kg, count }] mit der gezaehlten Zahl fertiger Beutel.
function zaehleKoernerbrut(db, changes, userId, now = new Date()) {
  const nowIso = now.toISOString();
  const plan = [];
  for (const c of Array.isArray(changes) ? changes : []) {
    const ms = db.prepare('SELECT id, name, kuerzel FROM mushroom_strains WHERE id = ?').get(Number(c.strainId));
    if (!ms) throw new Error('Diese Art gibt es nicht');
    const kg = Math.round(Number(c.kg) * 10) / 10;
    if (!(kg > 0 && kg <= 50)) throw new Error('Die Beutelgröße ist eine Zahl in kg, größer als 0 und höchstens 50.');
    const count = Number(c.count);
    if (!Number.isInteger(count) || count < 0 || count > 500)
      throw new Error('Gezählt wird eine ganze Zahl von 0 bis 500.');
    const da = _fertigeKoernerBeutel(db, ms.id, kg, nowIso);
    if (count !== da.length) plan.push({ ms, kg, count, da });
  }
  const zone =
    db.prepare("SELECT id FROM zones WHERE role = 'spawn' ORDER BY id LIMIT 1").get() ||
    db.prepare("SELECT id FROM zones WHERE role = 'incubation' ORDER BY id LIMIT 1").get();
  const out = { removed: [], added: [], changes: [] };
  const tag = _ddmmyy(now);
  // Alles oder nichts: scheitert ein Teil (etwa ohne Zone fuer die Charge aus
  // der Zaehlung), bleibt auch das schon Gebuchte ungeschehen. Sonst stuende es
  // da, und die Rueckgaengig-Taste bekaeme seine Kennungen nie.
  db.exec('BEGIN');
  try {
    for (const p of plan) {
      const vorher = p.da.length;
      if (p.count < vorher) {
        const weg = p.da.slice(0, vorher - p.count);
        const ids = appendScanEntriesNoTxn(
          db,
          weg.map((b) => ({
            time: nowIso,
            action: 'REMOVE',
            batch: b.batch_id,
            bag: b.bag_id,
            from: b.zone,
            to: null,
            species: b.species,
            strain: b.strain,
            reason: 'count'
          })),
          userId
        );
        out.removed.push(...ids.filter(Boolean));
      } else {
        if (!zone) throw new Error('Es gibt keine Zone für Körnerbrut. Lege unter Admin → Zonen eine an.');
        const n = p.count - vorher;
        const kurz = (p.ms.kuerzel || 'XX').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'XX';
        let seq = 1;
        let batchId;
        do {
          batchId = 'G-' + kurz + '-ZAEHL-' + tag + '-' + String(seq++).padStart(2, '0');
        } while (db.prepare('SELECT 1 FROM batches WHERE batch_id = ?').get(batchId));
        const bags = Array.from({ length: n }, (_, i) => ({
          id: batchId + '-' + String(i + 1).padStart(2, '0'),
          bagKg: p.kg
        }));
        insertBatchNoTxn(
          db,
          {
            batchId,
            strainId: p.ms.id,
            qty: n,
            days: 1,
            substrate: {},
            bagKg: p.kg,
            batchType: 'grain',
            notes: 'Aus der Zählung',
            created: nowIso,
            due: nowIso,
            bags
          },
          null,
          userId
        );
        appendScanEntriesNoTxn(
          db,
          bags.map((b) => ({ time: nowIso, action: 'ADD', batch: batchId, bag: b.id, from: null, to: zone.id })),
          userId
        );
        out.added.push(batchId);
      }
      out.changes.push({ strainId: p.ms.id, name: p.ms.name, kg: p.kg, from: vorher, to: p.count });
    }
    if (plan.length) incrementDataVersion(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    // appendScanEntriesNoTxn hat den Beutel-Zonen-Speicher schon nachgefuehrt;
    // das ROLLBACK nimmt nur die Zeilen zurueck.
    invalidateBagZoneCache(db);
    throw e;
  }
  return out;
}

// Rueckgaengig: die Ausbuchungen der Zaehlung heraus, ihre Chargen weg. Nur, was
// wirklich von einer Zaehlung kommt: ein REMOVE mit "count", eine ZAEHL-Charge.
function zaehlungZurueck(db, { removed = [], added = [] } = {}, userId) {
  const ids = removed.map(Number).filter(Number.isInteger);
  if (ids.length) {
    db.prepare(
      `DELETE FROM scan_log WHERE reason = 'count' AND action = 'REMOVE' AND id IN (${ids.map(() => '?').join(',')})`
    ).run(...ids);
    invalidateBagZoneCache(db);
    incrementDataVersion(db);
  }
  for (const id of added) {
    if (!/-ZAEHL-/.test(String(id))) continue;
    const b = db.prepare("SELECT 1 FROM batches WHERE batch_id = ? AND notes = 'Aus der Zählung'").get(String(id));
    if (b) deleteBatchById(db, String(id), userId);
  }
  return { ok: true };
}
function _ddmmyy(d) {
  return (
    String(d.getDate()).padStart(2, '0') + String(d.getMonth() + 1).padStart(2, '0') + String(d.getFullYear()).slice(2)
  );
}

/**
 * Soll eines Artikels setzen; `slot` wie bei setSyringeSku. 0 oder leer heisst
 * kein Soll (auf Bestellung). Nur ein Artikel mit SKU hat eins: ohne SKU
 * verkauft ihn kein Shop, und ein Soll wuerde zu nichts fuehren.
 */
function setSaleTarget(db, strainId, slot, soll) {
  const { type, ml } = _stockSlot(slot);
  const n = soll == null || soll === '' ? 0 : Number(soll);
  if (!Number.isInteger(n) || n < 0 || n > 500) {
    throw new Error('Das Soll ist eine ganze Zahl von 0 bis 500');
  }
  if (type === 'PD') {
    // Eine Zahl je Feld: das Soll der Petrischale ist die Untergrenze der Sorte.
    const r = db.prepare('UPDATE mushroom_strains SET min_pd = ? WHERE id = ?').run(n, Number(strainId));
    if (!r.changes) throw new Error('Diese Art gibt es nicht');
    incrementDataVersion(db);
    return;
  }
  const r = db
    .prepare('UPDATE syringe_stock_sku SET soll = ? WHERE strain_id = ? AND type = ? AND ml = ?')
    .run(n || null, Number(strainId), type, ml);
  if (!r.changes) {
    throw new Error('Dieser Artikel hat keine SKU. Erst unter Admin → Kanäle → Billbee eine SKU eintragen.');
  }
  incrementDataVersion(db);
}

/**
 * Ergebnis eines Versuchs festhalten; `slot` wie bei setSyringeSku. Ohne
 * incrementDataVersion: das ist Buchhaltung des Abgleichs, keine
 * Laboraenderung, und sie soll nicht jeden offenen Bildschirm neu laden lassen.
 */
function recordSyringePush(db, strainId, slot, r) {
  const { type, ml } = _stockSlot(slot);
  const now = new Date().toISOString();
  if (r.error) {
    db.prepare(
      'UPDATE syringe_stock_sku SET last_error = ?, last_try = ? WHERE strain_id = ? AND type = ? AND ml = ?'
    ).run(r.error, now, strainId, type, ml);
    return;
  }
  db.prepare(
    `UPDATE syringe_stock_sku
        SET pushed_count = ?, pushed_at = ?, billbee_stock = ?, last_error = NULL, last_try = ?
      WHERE strain_id = ? AND type = ? AND ml = ?`
  ).run(r.count, now, r.billbeeStock != null ? r.billbeeStock : null, now, strainId, type, ml);
}

function getOrder(db, id) {
  const o = db
    .prepare(
      `SELECT id, channel, channel_order_id AS channelOrderId, status, order_date AS orderDate, ship_by AS shipBy,
              customer_id AS customerId, customer_name AS customerName, customer_email AS customerEmail,
              ship_country AS shipCountry, total_amount AS totalAmount, currency, imported, updated
       FROM orders WHERE id = ?`
    )
    .get(id);
  if (!o) return null;
  o.items = db
    .prepare(
      `SELECT oi.id, oi.channel_sku AS channelSku, oi.listing_id AS listingId, oi.title, oi.qty,
              oi.product_id AS productId, oi.unit_price AS unitPrice, p.name AS productName
       FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = ? ORDER BY oi.id`
    )
    .all(id);
  return o;
}

function setOrderStatus(db, id, status) {
  const allowed = ['new', 'in_production', 'ready', 'shipped', 'cancelled'];
  if (!allowed.includes(status)) throw new Error('setOrderStatus: invalid status');
  const info = db
    .prepare('UPDATE orders SET status = ?, updated = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
  incrementDataVersion(db);
  return info.changes;
}

// ── Reservation + production-demand engine ──
function reserveDemand(db, { batchId = null, allocations = [] } = {}) {
  const now = new Date().toISOString();
  // For a concrete batch the UNIQUE(order_item_id, batch_id) upsert works. But SQLite
  // treats NULLs as DISTINCT, so ON CONFLICT never fires when batch_id IS NULL — a
  // re-reserve against finished stock (no batch) would insert a duplicate 'reserved'
  // row and double-count demand. Handle the NULL-batch case with update-then-insert.
  const insBatch = db.prepare(
    `INSERT INTO order_allocations(order_item_id, batch_id, qty, status, created)
     VALUES(?,?,?,'reserved',?)
     ON CONFLICT(order_item_id, batch_id) DO UPDATE SET qty = excluded.qty`
  );
  const updNull = db.prepare(
    "UPDATE order_allocations SET qty = ? WHERE order_item_id = ? AND batch_id IS NULL AND status = 'reserved'"
  );
  const insNull = db.prepare(
    `INSERT INTO order_allocations(order_item_id, batch_id, qty, status, created) VALUES(?,NULL,?,'reserved',?)`
  );
  // upsertOrder rebuilds an order's lines with new ids on every poll, so ids read
  // before the last poll can be gone. Check them all before writing anything,
  // and write in one transaction: a stale id used to fail on the foreign key
  // after the lines before it were reserved, with the order status never set.
  const lineOf = db.prepare('SELECT order_id AS oid FROM order_items WHERE id = ?');
  const orderIds = new Set();
  const stale = [];
  for (const a of allocations) {
    const row = lineOf.get(Number(a && a.orderItemId));
    if (row) orderIds.add(row.oid);
    else stale.push(a && a.orderItemId);
  }
  if (stale.length) {
    const err = new Error(
      'Order lines changed since they were loaded (' + stale.join(', ') + '). Reload and reserve again.'
    );
    err.code = 'ORDER_LINES_CHANGED';
    throw err;
  }
  _blockTx(db, () => {
    for (const a of allocations) {
      if (batchId == null) {
        const r = updNull.run(a.qty || 0, a.orderItemId);
        if (r.changes === 0) insNull.run(a.orderItemId, a.qty || 0, now);
      } else {
        insBatch.run(a.orderItemId, batchId, a.qty || 0, now);
      }
    }
    for (const oid of orderIds) {
      db.prepare("UPDATE orders SET status = 'in_production', updated = ? WHERE id = ? AND status = 'new'").run(
        now,
        oid
      );
    }
    incrementDataVersion(db);
  });
}

function computeProductionDemand(db) {
  // MRP rollup per product:
  //   open demand → reserve from finished stock first → shortfall = produce.
  //   For the produce shortfall, explode the product's production spec into raw
  //   materials (grain/hardwood/wheatbran/gypsum/coir) via the same hydration
  //   math as the batch engine, and check the shared `inventory` ledger.
  const rows = db
    .prepare(
      `SELECT p.id AS productId, p.name, p.category, p.stock, p.lead_days AS leadDays,
              p.prod_type AS prodType, p.prod_bag_kg AS prodBagKg, p.prod_substrate AS prodSubstrate,
              p.prod_hardwood_pct AS prodHardwoodPct, p.prod_wheatbran_pct AS prodWheatbranPct,
              p.prod_coir_pct AS prodCoirPct, p.prod_gypsum AS prodGypsum, p.prod_rh_pct AS prodRhPct,
              p.prod_grain_kg AS prodGrainKg, p.prod_grain_rh_pct AS prodGrainRhPct,
              SUM(oi.qty) AS demand, MIN(o.ship_by) AS earliestShipBy,
              COALESCE((SELECT SUM(a.qty) FROM order_allocations a
                          JOIN order_items oi2 ON oi2.id = a.order_item_id
                          JOIN orders o2 ON o2.id = oi2.order_id
                         WHERE oi2.product_id = p.id AND a.status = 'reserved'
                           AND o2.status IN ('new','in_production')), 0) AS reserved
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN products p ON p.id = oi.product_id
       WHERE o.status IN ('new','in_production')
       GROUP BY p.id`
    )
    .all();

  const inv = db.prepare('SELECT * FROM inventory WHERE id = 1').get() || {};
  const stockByMat = {
    grain: inv.stock_grain || 0,
    hardwood: inv.stock_hardwood || 0,
    wheatbran: inv.stock_wheatbran || 0,
    gypsum: inv.stock_gypsum || 0,
    coir: inv.stock_coir || 0,
    corn: inv.stock_corn || 0,
    calcium: inv.stock_calcium || 0,
    soyhull: inv.stock_soyhull || 0
  };

  return rows
    .map((r) => {
      const producible = (r.prodType || 'buy') !== 'buy';
      const openDemand = Math.max(0, (r.demand || 0) - (r.reserved || 0));
      const fromStock = Math.min(openDemand, Math.max(0, r.stock || 0));
      const remaining = openDemand - fromStock;
      const toProduce = producible ? remaining : 0;
      const backorder = producible ? 0 : remaining; // bought-in & out of stock → must restock
      let startBy = null;
      if (toProduce > 0 && r.earliestShipBy) {
        // Date-only ship_by treated as UTC midnight so lead-time subtraction is timezone-safe.
        const base = String(r.earliestShipBy);
        const d = new Date(base.length === 10 ? base + 'T00:00:00Z' : base);
        if (!isNaN(d.getTime())) {
          d.setUTCDate(d.getUTCDate() - (r.leadDays || 0));
          startBy = d.toISOString().slice(0, 10);
        }
      }
      let components = [];
      if (toProduce > 0) {
        const per = computeProductMaterialNeed(r);
        components = Object.keys(per)
          .filter((mat) => per[mat] > 0)
          .map((mat) => {
            const need = per[mat] * toProduce;
            const have = stockByMat[mat] || 0;
            return { mat, unit: 'kg', need, have, short: Math.max(0, need - have) };
          });
      }
      return {
        productId: r.productId,
        product: r.name,
        category: r.category,
        prodType: r.prodType || 'buy',
        demand: r.demand || 0,
        reserved: r.reserved || 0,
        fromStock,
        toProduce,
        backorder,
        leadDays: r.leadDays || 0,
        startBy,
        components,
        componentsShort: components.some((c) => c.short > 0)
      };
    })
    .filter((r) => r.toProduce > 0 || r.fromStock > 0 || r.backorder > 0)
    .sort((a, b) => (a.startBy || '9999-99-99').localeCompare(b.startBy || '9999-99-99'));
}

// ── Blockbuch: gute Blöcke und Notizen je Block ──────────────
// Woraus ein Block gemacht ist: Charge, Substrat-Ansatz mit Soll- und Ist-
// Feuchte, und die Körnerbrut, die für die Charge verbraucht wurde, mit ihrer
// Feuchte. Dieselben Quellen wie biHerkunftHtml() im Client. null, wenn es die
// Charge nicht mehr gibt.
function blockLineage(db, batchId) {
  const b = db.prepare('SELECT * FROM batches WHERE batch_id = ?').get(batchId);
  if (!b) return null;
  let substrate = null;
  if (b.substrate_batch_id) {
    const s = db.prepare('SELECT * FROM substrate_batches WHERE id = ?').get(b.substrate_batch_id);
    if (s) {
      substrate = {
        subId: s.sub_id,
        recipe: s.recipe_label || '',
        hardwoodPct: s.hardwood_pct || 0,
        wheatbranPct: s.wheatbran_pct || 0,
        cornPct: s.corn_pct || 0,
        soyhullPct: s.soyhull_pct || 0,
        gypsumPct: s.gypsum_pct || 0,
        targetRh: s.rh_pct || s.moisture_pct || null,
        actualRh: s.actual_rh_pct == null ? null : s.actual_rh_pct
      };
    }
  } else if (b.sub_rh) {
    // Vor den Ansätzen trug die Charge ihr Substrat selbst.
    substrate = {
      subId: null,
      recipe: '',
      hardwoodPct: b.sub_hardwood || 0,
      wheatbranPct: b.sub_wheatbran || 0,
      cornPct: b.sub_corn || 0,
      soyhullPct: b.sub_soyhull || 0,
      gypsumPct: 0,
      targetRh: b.sub_rh,
      actualRh: null
    };
  }
  const grainBags = db
    .prepare("SELECT bag FROM scan_log WHERE action = 'REMOVE' AND reason = ? AND bag IS NOT NULL")
    .all('spawn:' + b.batch_id)
    .map((r) => r.bag);
  const grainByBatch = new Map();
  const bagStmt = db.prepare(
    `SELECT g.batch_id, g.grain_rh, g.source_id FROM bags x JOIN batches g ON g.batch_id = x.batch_id
      WHERE x.bag_id = ? COLLATE NOCASE`
  );
  for (const bag of grainBags) {
    const g = bagStmt.get(bag);
    const key = g ? g.batch_id : '?';
    if (!grainByBatch.has(key))
      grainByBatch.set(key, {
        batchId: g ? g.batch_id : null,
        rh: g ? g.grain_rh || null : null,
        culture: g ? g.source_id || null : null,
        bags: 0
      });
    grainByBatch.get(key).bags++;
  }
  return {
    batchId: b.batch_id,
    species: b.species,
    strain: (b.strain_text || '').trim() || b.strain || '',
    culture: b.source_id || null,
    made: b.created,
    substrate,
    grain: [...grainByBatch.values()]
  };
}

// node:sqlite hat kein transaction(); dasselbe BEGIN/COMMIT wie überall hier.
function _blockTx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function _blockBag(db, bagId) {
  return db
    .prepare('SELECT bag_id, batch_id FROM bags WHERE bag_id = ? COLLATE NOCASE')
    .get(String(bagId || '').trim());
}

// Legt die Zeile an, wenn es sie noch nicht gibt, und frischt die Herkunft auf.
function _ensureBlockNote(db, bag) {
  const lineage = JSON.stringify(blockLineage(db, bag.batch_id) || {});
  db.prepare(
    `INSERT INTO block_notes(bag_id, batch_id, lineage, created) VALUES(?,?,?,?)
     ON CONFLICT(bag_id) DO UPDATE SET batch_id = excluded.batch_id, lineage = excluded.lineage`
  ).run(bag.bag_id, bag.batch_id, lineage, new Date().toISOString());
}

// Eine Zeile, die weder gut noch kommentiert ist, sagt nichts mehr.
function _pruneBlockNote(db, bagId) {
  db.prepare(
    'DELETE FROM block_notes WHERE bag_id = ? AND good = 0 AND NOT EXISTS (SELECT 1 FROM block_comments c WHERE c.bag_id = block_notes.bag_id)'
  ).run(bagId);
}

// Gut an oder aus. false, wenn es den Beutel nicht gibt.
function setBlockGood(db, bagId, on, user) {
  const bag = _blockBag(db, bagId);
  if (!bag) return false;
  _blockTx(db, () => {
    _ensureBlockNote(db, bag);
    if (on)
      db.prepare('UPDATE block_notes SET good = 1, good_at = ?, good_by = ? WHERE bag_id = ?').run(
        new Date().toISOString(),
        user || null,
        bag.bag_id
      );
    else {
      db.prepare('UPDATE block_notes SET good = 0, good_at = NULL, good_by = NULL WHERE bag_id = ?').run(bag.bag_id);
      _pruneBlockNote(db, bag.bag_id);
    }
  });
  incrementDataVersion(db);
  return true;
}

// Neue Notiz zu einem Block. Gibt die id zurück, oder null ohne Beutel.
function addBlockComment(db, bagId, text, user, flush) {
  const bag = _blockBag(db, bagId);
  if (!bag) return null;
  const id = _blockTx(db, () => {
    _ensureBlockNote(db, bag);
    return db
      .prepare('INSERT INTO block_comments(bag_id, text, flush, created, created_by) VALUES(?,?,?,?,?)')
      .run(bag.bag_id, text, flush || null, new Date().toISOString(), user || null).lastInsertRowid;
  });
  incrementDataVersion(db);
  return Number(id);
}

function getBlockComment(db, id) {
  const c = db.prepare('SELECT id, bag_id, text, created_by FROM block_comments WHERE id = ?').get(id);
  return c ? { id: c.id, bagId: c.bag_id, text: c.text, by: c.created_by || null } : null;
}

function deleteBlockComment(db, id) {
  const row = db.prepare('SELECT bag_id FROM block_comments WHERE id = ?').get(id);
  if (!row) return false;
  _blockTx(db, () => {
    db.prepare('DELETE FROM block_comments WHERE id = ?').run(id);
    _pruneBlockNote(db, row.bag_id);
  });
  incrementDataVersion(db);
  return true;
}

// Klein genug für jede Synchronisierung: das Beutel-Fenster muss beim Scannen
// wissen, ob der Block gut ist und was zu ihm notiert wurde, ohne zu warten.
function listBlockNotes(db) {
  const comments = new Map();
  for (const c of db
    .prepare('SELECT id, bag_id, text, flush, created, created_by FROM block_comments ORDER BY created, id')
    .all()) {
    if (!comments.has(c.bag_id)) comments.set(c.bag_id, []);
    comments
      .get(c.bag_id)
      .push({ id: c.id, text: c.text, flush: c.flush || null, at: c.created, by: c.created_by || null });
  }
  return db
    .prepare('SELECT bag_id, batch_id, good, good_at, good_by FROM block_notes ORDER BY created')
    .all()
    .map((r) => ({
      bagId: r.bag_id,
      batchId: r.batch_id,
      good: r.good === 1,
      goodAt: r.good_at || null,
      goodBy: r.good_by || null,
      comments: comments.get(r.bag_id) || []
    }));
}

// Das ganze Blockbuch: jeder Eintrag mit Herkunft (heute gelesen, solange es die
// Charge gibt, sonst so wie beim Markieren) und dem, was der Block geerntet hat.
function getBlockBook(db) {
  const stored = new Map(
    db
      .prepare('SELECT bag_id, lineage FROM block_notes')
      .all()
      .map((r) => [r.bag_id, r.lineage])
  );
  const harvestStmt = db.prepare(
    'SELECT COALESCE(SUM(grams), 0) AS g, COUNT(*) AS n FROM harvests WHERE bag = ? COLLATE NOCASE'
  );
  return listBlockNotes(db).map((e) => {
    let lineage = blockLineage(db, e.batchId);
    let live = true;
    if (!lineage) {
      live = false;
      try {
        lineage = JSON.parse(stored.get(e.bagId) || '{}');
      } catch {
        lineage = {};
      }
    }
    const h = harvestStmt.get(e.bagId);
    return { ...e, lineage, live, harvestG: h.g, harvestCount: h.n };
  });
}

module.exports = {
  // Read by scripts/preflight.js for the tables a migration deletes from on purpose.
  MIGRATIONS,
  blockLineage,
  setBlockGood,
  addBlockComment,
  getBlockComment,
  deleteBlockComment,
  listBlockNotes,
  getBlockBook,
  ZONE_SEED_COLOR,
  ZONE_LEGACY_COLOR,
  // ── Order hub (Phase 0) ──
  listProducts,
  getProduct,
  upsertProduct,
  deleteProduct,
  mapListing,
  withSavepoint,
  resolveProductId,
  listUnmappedItems,
  listChannelMappings,
  upsertOrder,
  listOrders,
  listBoardOrders,
  orderMarksSince,
  clearOldBillbeeNames,
  setOrderMark,
  scanShippingLabel,
  undoShippingLabelScan,
  getChannelConfig,
  listChannelConfigs,
  orderHubInUse,
  shippingInUse,
  updateChannelConfig,
  setChannelSyncState,
  syringeStockSyncEnabled,
  shelfStockSyncEnabled,
  setShelfStockSyncEnabled,
  listShelfStock,
  recordShelfPush,
  setSyringeStockSyncEnabled,
  listSyringeStock,
  syncSyringeOrders,
  setSyringeSku,
  recordSyringePush,
  SYRINGE_SIZES,
  GRAIN_SALE_KG,
  saleNeed,
  setSaleTarget,
  saleAlerts,
  labelIdsFromZpl,
  recordPrintedLabels,
  alteEtikettenSichern,
  listAlteEtiketten,
  altesEtikettAufnehmen,
  druckListe,
  druckErledigt,
  unsavedLabels,
  labStock,
  grainPlan,
  getOrder,
  setOrderStatus,
  listCustomers,
  mergeCustomers,
  findCustomerByIdentity,
  eraseCustomer,
  reserveDemand,
  computeProductionDemand,
  computeProductMaterialNeed,
  openDb,
  readAll,
  writeAll,
  backupDb,
  checkDiskSpace,
  getDataVersion,
  getBagZoneMap,
  getStockBagZoneMap,
  invalidateBagZoneCache,
  zoneIdOfLocation,
  locationBase,
  shelfOfLocation,
  setRackShelves,
  brettCheckAb,
  brettWocheSpaeter,
  brettWochenAnfang,
  brettFristen,
  brettFragen,
  autoBookOuts,
  listAutoBookouts,
  resolveAutoBookouts,
  confirmStillThere,
  listStillThere,
  readCaldavConfig,
  updateTaskCaldavUid,
  updateBatchDue,
  updateTaskDueDate,
  createUser,
  caldavSlug,
  findCaldavSlugCollisions,
  getUserByUsername,
  getUserByUsernameCaseInsensitive,
  verifyPassword,
  hashPassword,
  passwordNeedsUpgrade,
  createSession,
  getSession,
  getUserTileOrder,
  setUserTileOrder,
  deleteSession,
  revokeUserCredentials,
  revokeAllCredentials,
  deleteExpiredSessions,
  cleanupExpiredSessions,
  cleanupOldNotifications,
  createNotification,
  createNotificationOnce,
  listNotifications,
  countUnreadNotifications,
  markNotificationsRead,
  dismissNotifications,
  dismissNotificationsFor,
  countUsers,
  listUsers,
  deleteUser,
  SESSION_TTL_MS,
  updateUserPassword,
  setUserCanShip,
  setUserCanRelease,
  setUserCanMix,
  mayMix,
  resetUserPassword,
  insertBatch,
  updateBatchField,
  renameBatch,
  renameCulture,
  addBagsToBatch,
  deleteBatchById,
  appendScanEntries,
  appendScanEntriesNoTxn,
  deleteLastScanEntries,
  getScanEntryById,
  deleteScanEntryById,
  clearScanLog,
  resetOperationalData,
  computeMixBatch,
  mixWithOverride,
  mixLabel,
  getMixRecipe,
  resolveMix,
  getResidualMoisture,
  waterPlan,
  learnedWaterFactor,
  setSubstrateWater,
  setResidualMoisture,
  createSubstrateBatch,
  listSubstrateBatches,
  getSubstrateBatch,
  setSubstrateMoisture,
  setSubstrateNotes,
  setSubstrateBurstBags,
  setSubstrateSteriMin,
  setSubstrateMixPh,
  writeOffSubstrateBatch,
  deleteSubstrateBatch,
  createBagBatchFromSubstrate,
  insertHarvest,
  insertCultures,
  updateCulture,
  getCultureById,
  deleteCulture,
  cultureHasOffspring,
  insertTask,
  updateTaskById,
  deleteTaskById,
  readTaskById,
  taskAssignees,
  canUserModifyTask,
  readTaskByCaldavUid,
  readBatchById,
  insertMember,
  deleteMember,
  updateCaldavCfg,
  getDuckdnsCfg,
  updateDuckdnsCfg,
  getHarvestFeedCfg,
  updateHarvestFeedCfg,
  updateHarvestFeedStatus,
  mayRelease,
  listHarvestReleases,
  listKnownSpecies,
  activeHarvestReleases,
  setHarvestRelease,
  addHarvestRelease,
  deleteHarvestRelease,
  storePickup,
  cancelPickups,
  unackedPickupIds,
  ackPickups,
  listPickups,
  countPickups,
  pickupGramsBySpecies,
  prunePickups,
  pickupCountsBySlot,
  updateDuckdnsStatus,
  getPrintBridgeCfg,
  updatePrintBridgeCfg,
  setPrintBridgeCertPin,
  createCaldavAppPassword,
  listCaldavAppPasswords,
  findCaldavAppPassword,
  touchCaldavAppPassword,
  deleteCaldavAppPassword,
  getShippingConfig,
  updateShippingConfig,
  updateOrderShipAddress,
  insertShipment,
  getBilledShipment,
  listShipments,
  updateShipmentStatus,
  getShipmentById,
  getOrderForShipping,
  applyInventoryDelta,
  setInventoryAbsolute,
  updateInventoryConfig,
  updateLabThresholds,
  updateRhythmStart,
  listExperiments,
  listResearchSamples,
  nextResearchSampleCode,
  insertResearchSample,
  updateResearchSample,
  removeResearchSample,
  restoreResearchSample,
  insertResearchHandoff,
  updateResearchHandoff,
  removeResearchHandoff,
  restoreResearchHandoff,
  listResearchSampleHistory,
  addExperimentPhoto,
  getExperimentPhotoByUuid,
  getExperimentPhotoById,
  fotoOriginal: _fotoOriginal,
  setExperimentPhotoOriginal,
  removeExperimentPhoto,
  purgeExperimentPhoto,
  restoreExperimentPhoto,
  insertExperiment,
  updateExperiment,
  insertExperimentRun,
  updateExperimentRun,
  removeExperimentRun,
  restoreExperimentRun,
  listExperimentHistory,
  experimentHistoryPage,
  labBook,
  listWorkPackages,
  insertWorkPackage,
  updateWorkPackage,
  listWorkPackageHistory,
  labChainStatus,
  labChainHead,
  lastLabTimestamp,
  listLabTimestamps,
  insertLabTimestamp,
  markBackupRestore,
  historyDiscarded,
  historyDiscardedById,
  lastHistoryId,
  listProjectNotes,
  insertProjectNote,
  updateProjectNote,
  deleteProjectNote,
  getProjectDocs,
  getProjectDocsStamp,
  setProjectDocs,
  listSuppliers,
  upsertSupplier,
  deleteSupplier,
  listPickupLocations,
  getPickupLocation,
  upsertPickupLocation,
  deactivatePickupLocation,
  insertCalendarEvent,
  updateCalendarEvent,
  getCalendarEventById,
  deleteCalendarEvent,
  addCalendarEventException,
  readCalendarEventByCaldavUid,
  setCalendarEventAssignees,
  getCalendarEventAssignees,
  getAllCalendarEventAssignees,
  insertZone,
  deleteZone,
  reorderZones,
  insertRack,
  deleteRack,
  zoneExists,
  renameZoneName,
  setZoneCapacity,
  setWeekRhythm,
  setWeekRhythmDay,
  WEEK_THEMES,
  ensureRhythmTasks,
  setRhythmTarget,
  recurringDueOn,
  recurringDueBetween,
  listRecurringTasks,
  saveRecurringTask,
  deleteRecurringTask,
  setRecurringDone,
  listRhythmTasks,
  zoneBagCount,
  rackBagCount,
  getMcpCfg,
  getMcpToken,
  touchMcpTokenUsed,
  updateMcpCfg,
  generateMcpToken,
  revokeMcpToken,
  // Camera dashboard (admin WIP)
  getCameraCalibration,
  updateCameraCalibration,
  listCameras,
  insertCamera,
  updateCamera,
  deleteCamera,
  getCameraDashboardStats,
  listOpenCameraFlags,
  resolveCameraFlag,
  listRecentCameraMeasurements,
  registerOAuthClient,
  getOAuthClient,
  createOAuthCode,
  getOAuthCode,
  markOAuthCodeUsed,
  createOAuthToken,
  getOAuthAccessToken,
  getOAuthRefreshToken,
  revokeOAuthTokensByRefresh,
  deleteExpiredOAuthData,
  listOAuthClients,
  deleteOAuthClient,
  verifyOAuthClientSecret,
  getAllBatches,
  getAllTasks,
  getAllHarvests,
  getAllCultures,
  getScanLog,
  getCalendarEvents,
  getInventory,
  getZonesWithRacks,
  listMushroomStrains,
  createMushroomStrain,
  updateMushroomStrain,
  deleteMushroomStrain,
  listStaemme,
  createStamm,
  updateStamm,
  deleteStamm,
  assignBarcode,
  nextBarcodeNumber,
  assignBarcodes,
  lookupBarcode,
  getAllBarcodes,
  listShelfItems,
  getShelfItem,
  createShelfItem,
  updateShelfItem,
  moveShelfStock,
  undoShelfMove,
  listShelfLog,
  setShelfSku,
  syncShelfOrders,
  syncShelfSpawn,
  floorShelfStock,
  shelfLowAlerts,
  ETIKETT_BILDER,
  labFachText,
  getLabFach,
  ensureLabFach,
  setLabFachAlarm,
  labFachLowAlerts,
  zaehleKoernerbrut,
  zaehlungZurueck,
  snapshotDailyKPIs,
  getKpiSnapshots,
  getContaminationReport,
  insertRecipe,
  updateRecipe,
  deleteRecipe,
  getAllRecipes,
  getRecipeById,
  createMixRecipe,
  renameMixRecipe,
  removeMixRecipe,
  traceLineageBack,
  traceLineageForward,
  getProductionPipeline,
  insertMaintenance,
  completeMaintenance,
  getMaintenanceDue,
  getMaintenanceHistory,
  listContaminationTypes,
  createContaminationReport,
  addContaminationPhoto,
  listContaminationReports,
  getContaminationReportById,
  getContaminationPhotoByUuid,
  deleteContaminationReport,
  resolveContaminationReport,
  unresolveContaminationReport,
  batchStockBags,
  batchOfBag,
  openBatchCheck,
  listBatchChecks,
  closeBatchCheck,
  closeEmptyBatchChecks,
  setContaminationReportScanLogId,
  // R-23
  isSafeError,
  isValidCaldavUid,
  listUsersPublic,
  canUserSeeTask,
  touchOAuthClient
};

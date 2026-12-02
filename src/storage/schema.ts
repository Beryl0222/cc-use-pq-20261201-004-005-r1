import type { DatabaseSync } from "node:sqlite";

const schema = `
CREATE TABLE taxonomies (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
) STRICT;
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk', 'tour', 'inbox')),
  batch TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  FOREIGN KEY (id, latest) REFERENCES revisions(item, number) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (
  item TEXT NOT NULL REFERENCES questions(id),
  number INTEGER NOT NULL CHECK (number > 0),
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  actor TEXT NOT NULL,
  text TEXT NOT NULL,
  note TEXT NOT NULL,
  parent INTEGER,
  carry INTEGER NOT NULL CHECK (carry IN (0, 1)),
  PRIMARY KEY (item, number),
  FOREIGN KEY (item, parent) REFERENCES revisions(item, number)
) STRICT;
CREATE INDEX revisions_by_taxonomy ON revisions(taxonomy, item, number);
CREATE TABLE votes (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
  actor TEXT NOT NULL,
  annotation TEXT NOT NULL,
  PRIMARY KEY (item, revision, seat),
  UNIQUE (item, revision, actor),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE decisions (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY (item, revision),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  fingerprint TEXT NOT NULL,
  manifest TEXT NOT NULL,
  actor TEXT NOT NULL,
  issued_at TEXT NOT NULL
) STRICT;
CREATE INDEX releases_by_taxonomy ON releases(taxonomy, id);
CREATE TABLE release_rows (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_rows_by_item ON release_rows(item, release);
CREATE TABLE release_members (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  partition TEXT CHECK (partition IN ('train','holdout')),
  status TEXT NOT NULL CHECK (status IN ('exported','represented','excluded')),
  represented_by TEXT,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_members_by_item ON release_members(item, release);
CREATE TABLE withdrawals (
  item TEXT PRIMARY KEY REFERENCES questions(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE requests (
  actor TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_key)
) STRICT;
CREATE TABLE audit_scopes (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE audit_caps (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  taxonomy TEXT,
  max_error_rate REAL NOT NULL CHECK (max_error_rate > 0 AND max_error_rate < 1),
  confidence REAL NOT NULL,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  UNIQUE (channel, taxonomy)
) STRICT;
CREATE TABLE audit_intakes (
  id TEXT PRIMARY KEY,
  source_ref TEXT,
  shift TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  batch TEXT NOT NULL,
  family TEXT NOT NULL,
  taxonomy TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  question_id TEXT NOT NULL,
  document TEXT NOT NULL,
  created_by TEXT NOT NULL,
  received_at TEXT NOT NULL
) STRICT;
CREATE INDEX audit_intakes_by_shift ON audit_intakes(shift, id);
CREATE INDEX audit_intakes_by_channel ON audit_intakes(channel, id);
CREATE INDEX audit_intakes_by_batch ON audit_intakes(batch, id);
CREATE INDEX audit_intakes_by_key ON audit_intakes(phrasing_key);
CREATE UNIQUE INDEX audit_intakes_source_ref ON audit_intakes(source_ref) WHERE source_ref IS NOT NULL;
CREATE TABLE audit_rounds (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  shift TEXT,
  document TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('dispatched','closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX audit_rounds_by_scope ON audit_rounds(scope_id, id);
CREATE TABLE audit_campaigns (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('dispatched','closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE audit_selections (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('sample','case')),
  round_id TEXT,
  campaign_id TEXT,
  scope_id TEXT,
  intake_id TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  range_id TEXT,
  stratum TEXT NOT NULL,
  draw_rank INTEGER NOT NULL,
  probability REAL NOT NULL,
  credential TEXT NOT NULL,
  matched_signals TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('drawn','completed','blocked','displaced','withdrawn','replaced')),
  disposition_reason TEXT,
  replaces TEXT,
  replaced_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (round_id, phrasing_key),
  UNIQUE (campaign_id, intake_id)
) STRICT;
CREATE INDEX audit_selections_by_round ON audit_selections(round_id, draw_rank);
CREATE INDEX audit_selections_by_campaign ON audit_selections(campaign_id);
CREATE INDEX audit_selections_by_intake ON audit_selections(intake_id);
CREATE TABLE audit_reviews (
  intake TEXT PRIMARY KEY REFERENCES audit_intakes(id),
  question TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('open','awaiting_second','disputed','settled','displaced')),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('correct','misclassified')),
  human_intent TEXT,
  label_document TEXT,
  hold_reason TEXT CHECK (hold_reason IS NULL OR hold_reason IN ('lost_contact','dropout','reassigned')),
  seat1_actor TEXT,
  seat2_actor TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  intake TEXT NOT NULL REFERENCES audit_intakes(id),
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX audit_events_by_intake ON audit_events(intake, at);
CREATE TABLE audit_corrections (
  id TEXT PRIMARY KEY,
  intake_id TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX audit_corrections_by_key ON audit_corrections(phrasing_key);
CREATE TABLE audit_backfills (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE audit_backfill_items (
  backfill TEXT NOT NULL REFERENCES audit_backfills(id),
  intake TEXT NOT NULL REFERENCES audit_intakes(id),
  question TEXT NOT NULL,
  revision INTEGER NOT NULL,
  label_fingerprint TEXT NOT NULL,
  PRIMARY KEY (backfill, intake)
) STRICT;
`;

const auditSchema = `
CREATE TABLE IF NOT EXISTS audit_scopes (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit_caps (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  taxonomy TEXT,
  max_error_rate REAL NOT NULL CHECK (max_error_rate > 0 AND max_error_rate < 1),
  confidence REAL NOT NULL,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  UNIQUE (channel, taxonomy)
) STRICT;
CREATE TABLE IF NOT EXISTS audit_intakes (
  id TEXT PRIMARY KEY,
  source_ref TEXT,
  shift TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  batch TEXT NOT NULL,
  family TEXT NOT NULL,
  taxonomy TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  question_id TEXT NOT NULL,
  document TEXT NOT NULL,
  created_by TEXT NOT NULL,
  received_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_intakes_by_shift ON audit_intakes(shift, id);
CREATE INDEX IF NOT EXISTS audit_intakes_by_channel ON audit_intakes(channel, id);
CREATE INDEX IF NOT EXISTS audit_intakes_by_batch ON audit_intakes(batch, id);
CREATE INDEX IF NOT EXISTS audit_intakes_by_key ON audit_intakes(phrasing_key);
CREATE UNIQUE INDEX IF NOT EXISTS audit_intakes_source_ref ON audit_intakes(source_ref) WHERE source_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS audit_rounds (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  shift TEXT,
  document TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('dispatched','closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_rounds_by_scope ON audit_rounds(scope_id, id);
CREATE TABLE IF NOT EXISTS audit_campaigns (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('dispatched','closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit_selections (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('sample','case')),
  round_id TEXT,
  campaign_id TEXT,
  scope_id TEXT,
  intake_id TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk','tour','inbox')),
  range_id TEXT,
  stratum TEXT NOT NULL,
  draw_rank INTEGER NOT NULL,
  probability REAL NOT NULL,
  credential TEXT NOT NULL,
  matched_signals TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('drawn','completed','blocked','displaced','withdrawn','replaced')),
  disposition_reason TEXT,
  replaces TEXT,
  replaced_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (round_id, phrasing_key),
  UNIQUE (campaign_id, intake_id)
) STRICT;
CREATE INDEX IF NOT EXISTS audit_selections_by_round ON audit_selections(round_id, draw_rank);
CREATE INDEX IF NOT EXISTS audit_selections_by_campaign ON audit_selections(campaign_id);
CREATE INDEX IF NOT EXISTS audit_selections_by_intake ON audit_selections(intake_id);
CREATE TABLE IF NOT EXISTS audit_reviews (
  intake TEXT PRIMARY KEY REFERENCES audit_intakes(id),
  question TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('open','awaiting_second','disputed','settled','displaced')),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('correct','misclassified')),
  human_intent TEXT,
  label_document TEXT,
  hold_reason TEXT CHECK (hold_reason IS NULL OR hold_reason IN ('lost_contact','dropout','reassigned')),
  seat1_actor TEXT,
  seat2_actor TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  intake TEXT NOT NULL REFERENCES audit_intakes(id),
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_events_by_intake ON audit_events(intake, at);
CREATE TABLE IF NOT EXISTS audit_corrections (
  id TEXT PRIMARY KEY,
  intake_id TEXT NOT NULL,
  phrasing_key TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_corrections_by_key ON audit_corrections(phrasing_key);
CREATE TABLE IF NOT EXISTS audit_backfills (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit_backfill_items (
  backfill TEXT NOT NULL REFERENCES audit_backfills(id),
  intake TEXT NOT NULL REFERENCES audit_intakes(id),
  question TEXT NOT NULL,
  revision INTEGER NOT NULL,
  label_fingerprint TEXT NOT NULL,
  PRIMARY KEY (backfill, intake)
) STRICT;
`;

export const SCHEMA_VERSION = 2;

export function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const initial = version();
  if (initial === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = version();
      if (current === 0) {
        db.exec(schema);
        db.exec("PRAGMA user_version = 2");
      } else if (current !== SCHEMA_VERSION) {
        throw new Error(`不支持的语料数据库版本 ${current}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial === 1) {
    // 05 版数据库升级：追加晚场复审表，保留既有语料与审校记录。
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(auditSchema);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial !== SCHEMA_VERSION) {
    throw new Error(`不支持的语料数据库版本 ${initial}`);
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
}

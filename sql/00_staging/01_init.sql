-- Phase 0 release schema. Each release is an immutable radar.duckdb built by `pnpm build`.

CREATE TABLE overview_items (
  id VARCHAR PRIMARY KEY,
  issuer_cik VARCHAR NOT NULL,
  ticker VARCHAR,
  issuer_name VARCHAR NOT NULL,
  pillar VARCHAR NOT NULL,
  headline VARCHAR NOT NULL,
  filed_at VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  withheld_reason VARCHAR,
  edgar_url VARCHAR
);

CREATE TABLE release_meta (
  release_id VARCHAR PRIMARY KEY,
  built_at VARCHAR NOT NULL,
  schema_version VARCHAR NOT NULL,
  active_ai_profile VARCHAR
);

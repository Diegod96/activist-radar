-- Phase 3 Form 4 officer purchase schema. Rows are written by `pnpm build` from the deterministic
-- cluster builder (src/ingest/form4/clusters.ts) into every immutable radar.duckdb.
-- All USD totals, officer counts and window membership are computed in TypeScript, never by an LLM.
-- JSON-array columns (`*_json`) hold canonical JSON text; the reader parses them back.

-- Every non-derivative Code P line, whatever its status (attributed, withheld, excluded, superseded).
CREATE TABLE form4_trades (
  trade_id VARCHAR PRIMARY KEY,
  accession VARCHAR NOT NULL,
  form_type VARCHAR NOT NULL,
  issuer_cik VARCHAR NOT NULL,
  issuer_name VARCHAR NOT NULL,
  ticker VARCHAR,
  filing_date VARCHAR NOT NULL,
  edgar_acceptance_time VARCHAR NOT NULL,
  timestamp_precision VARCHAR NOT NULL,
  trans_date VARCHAR NOT NULL,
  trans_code VARCHAR NOT NULL,
  shares DOUBLE NOT NULL,
  price_per_share DOUBLE,
  total_usd DOUBLE NOT NULL,
  plan_status VARCHAR NOT NULL,
  trade_status VARCHAR NOT NULL,
  status_reason VARCHAR NOT NULL,
  officer_cik VARCHAR,
  officer_name VARCHAR,
  officer_relationships_json VARCHAR NOT NULL,
  officer_title VARCHAR,
  is_joint_filing BOOLEAN NOT NULL,
  direct_or_indirect VARCHAR,
  nature_of_ownership VARCHAR,
  footnote_verified_open_market BOOLEAN NOT NULL,
  open_market_evidence VARCHAR,
  reconciliation_action VARCHAR NOT NULL,
  reconciliation_note VARCHAR,
  superseded_by_accession VARCHAR,
  edgar_url VARCHAR NOT NULL
);

-- Every Form 4/A line-level reconciliation outcome (add, correct, withheld_ambiguous_amendment).
CREATE TABLE form4_reconciliations (
  id VARCHAR PRIMARY KEY,
  amendment_accession VARCHAR NOT NULL,
  original_accession VARCHAR,
  issuer_cik VARCHAR NOT NULL,
  date_of_orig_sub VARCHAR,
  owner_set_key VARCHAR NOT NULL,
  amendment_line_id VARCHAR NOT NULL,
  target_line_id VARCHAR,
  action VARCHAR NOT NULL,
  evidence_text VARCHAR,
  reason VARCHAR NOT NULL
);

-- At most one cluster per (issuer, window): the latest verified window, else the latest withheld one.
CREATE TABLE form4_clusters (
  cluster_id VARCHAR PRIMARY KEY,
  issuer_cik VARCHAR NOT NULL,
  ticker VARCHAR,
  issuer_name VARCHAR NOT NULL,
  window_key VARCHAR NOT NULL,
  window_start_date VARCHAR NOT NULL,
  window_end_date VARCHAR NOT NULL,
  as_of_acceptance_time VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  distinct_officer_count INTEGER NOT NULL,
  total_purchase_count INTEGER NOT NULL,
  total_shares DOUBLE NOT NULL,
  total_usd DOUBLE NOT NULL,
  officer_titles_json VARCHAR NOT NULL,
  footnote_verified_open_market BOOLEAN NOT NULL,
  open_market_verified_count INTEGER NOT NULL,
  withheld_trade_count INTEGER NOT NULL,
  withheld_reasons_json VARCHAR NOT NULL,
  amendment_reconciled_count INTEGER NOT NULL,
  latest_filing_date VARCHAR NOT NULL,
  latest_acceptance_time VARCHAR NOT NULL,
  latest_edgar_url VARCHAR NOT NULL
);

-- Repeat purchases by one officer collapse to a single buyer row per cluster.
CREATE TABLE form4_cluster_officers (
  cluster_id VARCHAR NOT NULL,
  officer_order INTEGER NOT NULL,
  officer_cik VARCHAR NOT NULL,
  officer_name VARCHAR NOT NULL,
  officer_relationships_json VARCHAR NOT NULL,
  officer_title VARCHAR,
  trade_count INTEGER NOT NULL,
  total_shares DOUBLE NOT NULL,
  total_usd DOUBLE NOT NULL,
  avg_price_per_share DOUBLE,
  first_trans_date VARCHAR NOT NULL,
  last_trans_date VARCHAR NOT NULL,
  meets_buyer_threshold BOOLEAN NOT NULL,
  footnote_verified_open_market BOOLEAN NOT NULL,
  latest_edgar_url VARCHAR NOT NULL,
  PRIMARY KEY (cluster_id, officer_cik)
);

-- Every trade line inside a cluster's window (attributed, excluded, superseded and withheld).
CREATE TABLE form4_cluster_trades (
  cluster_id VARCHAR NOT NULL,
  trade_order INTEGER NOT NULL,
  trade_id VARCHAR NOT NULL,
  PRIMARY KEY (cluster_id, trade_id)
);

CREATE TABLE form4_cluster_reconciliations (
  cluster_id VARCHAR NOT NULL,
  rec_order INTEGER NOT NULL,
  reconciliation_id VARCHAR NOT NULL,
  PRIMARY KEY (cluster_id, reconciliation_id)
);

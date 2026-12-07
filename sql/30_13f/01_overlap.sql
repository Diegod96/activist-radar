-- Phase 4 Form 13F holdings, conviction and manager overlap schema. Rows are written by `pnpm build`
-- from the deterministic 13F pipeline (src/ingest/13f/index.ts → run13fPipeline) into every
-- immutable radar.duckdb. Weights, conviction scores, deltas and overlap are computed in
-- TypeScript, never by an LLM.
-- Hygiene: no raw CUSIP column exists anywhere; securities are keyed by `security_id`
-- (a mapped issuer id or `unresolved:<hash>`). Numbers are DOUBLE/INTEGER/BOOLEAN only, so the
-- reader never sees BIGINT/DECIMAL values. `*_json` columns hold canonical JSON text.

-- One row per seed manager-quarter (verified or withheld); Form13fManagerSummary.
CREATE TABLE form13f_managers (
  manager_cik VARCHAR NOT NULL,
  quarter_label VARCHAR NOT NULL,
  manager_name VARCHAR NOT NULL,
  period_of_report VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  coverage_status VARCHAR NOT NULL,
  sequence_status VARCHAR NOT NULL,
  reported_non_option_share_value DOUBLE,
  position_count_n INTEGER,
  mapped_position_count INTEGER NOT NULL,
  unmapped_weight_pct DOUBLE,
  latest_acceptance_time VARCHAR NOT NULL,
  latest_source_url VARCHAR NOT NULL,
  prior_quarter_label VARCHAR,
  prior_status VARCHAR,
  withheld_reason VARCHAR,
  PRIMARY KEY (manager_cik, quarter_label)
);

-- Every filing in a manager-quarter's amendment chain with both gate statuses; Form13fFilingAudit.
CREATE TABLE form13f_filings (
  manager_cik VARCHAR NOT NULL,
  quarter_label VARCHAR NOT NULL,
  accession_number VARCHAR NOT NULL,
  filing_order INTEGER NOT NULL,
  form_type VARCHAR NOT NULL,
  report_type VARCHAR NOT NULL,
  amendment_no INTEGER,
  amendment_type VARCHAR,
  is_confidential_omitted VARCHAR,
  edgar_acceptance_time VARCHAR NOT NULL,
  timestamp_precision VARCHAR NOT NULL,
  unit_status VARCHAR NOT NULL,
  unit_multiplier DOUBLE,
  denominator_status VARCHAR NOT NULL,
  table_entry_total INTEGER,
  table_value_total DOUBLE,
  row_count INTEGER NOT NULL,
  contributing BOOLEAN NOT NULL,
  source_url VARCHAR NOT NULL,
  PRIMARY KEY (manager_cik, quarter_label, accession_number)
);

-- Current positions (conviction-rank order) then exited rows; Form13fPosition. Weights, scores,
-- the pinned denominator and N always describe the full non-option share portfolio, so a
-- Common Stock Only view filters rows without recomputing them.
CREATE TABLE form13f_positions (
  manager_cik VARCHAR NOT NULL,
  quarter_label VARCHAR NOT NULL,
  position_key VARCHAR NOT NULL,
  position_order INTEGER NOT NULL,
  security_id VARCHAR NOT NULL,
  mapped BOOLEAN NOT NULL,
  issuer_cik VARCHAR,
  ticker VARCHAR,
  issuer_name VARCHAR NOT NULL,
  security_type VARCHAR NOT NULL,
  shares DOUBLE,
  normalized_value_usd DOUBLE,
  weight_pct DOUBLE,
  pinned_denominator_usd DOUBLE,
  pinned_position_count_n INTEGER,
  conviction_score_raw DOUBLE,
  conviction_rank INTEGER,
  delta_status VARCHAR NOT NULL,
  share_delta_pct DOUBLE,
  weight_delta_bps DOUBLE,
  split_factor_applied DOUBLE,
  comparison_prior_quarter VARCHAR,
  latest_source_url VARCHAR NOT NULL,
  PRIMARY KEY (manager_cik, quarter_label, position_key)
);

-- Pairwise overlap edges among verified managers, once over all mapped holdings
-- (common_stock_only = false) and once over common stock only (true); Form13fOverlapEdgeSummary.
CREATE TABLE form13f_overlap_edges (
  edge_id VARCHAR NOT NULL,
  common_stock_only BOOLEAN NOT NULL,
  edge_order INTEGER NOT NULL,
  period_of_report VARCHAR NOT NULL,
  quarter_label VARCHAR NOT NULL,
  manager_a_cik VARCHAR NOT NULL,
  manager_a_name VARCHAR NOT NULL,
  manager_b_cik VARCHAR NOT NULL,
  manager_b_name VARCHAR NOT NULL,
  overlap_pct DOUBLE NOT NULL,
  shared_holding_count INTEGER NOT NULL,
  shared_holdings_json VARCHAR NOT NULL,
  manager_a_denominator_usd DOUBLE NOT NULL,
  manager_b_denominator_usd DOUBLE NOT NULL,
  manager_a_position_count_n INTEGER NOT NULL,
  manager_b_position_count_n INTEGER NOT NULL,
  manager_a_source_url VARCHAR NOT NULL,
  manager_b_source_url VARCHAR NOT NULL,
  PRIMARY KEY (edge_id, common_stock_only)
);

-- ActivistRadar Postgres / Supabase schema.
-- All objects live in `activist_radar` and every reference is explicitly schema-qualified so
-- queries work safely over Supabase Supavisor Transaction Pooler (:6543) without SET search_path.
-- Hygiene: zero raw CUSIP columns exist anywhere; securities use `security_id`.
-- Numeric columns use INTEGER / DOUBLE PRECISION (no BIGINT / NUMERIC / DECIMAL).
-- ISO dates/timestamps are stored as TEXT so offset strings round-trip byte-for-byte.

CREATE SCHEMA IF NOT EXISTS activist_radar;

-- ---------------------------------------------------------------------------
-- Control tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activist_radar.release_reservations (
  release_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activist_radar.releases (
  release_id TEXT PRIMARY KEY,
  built_at TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  source_mode TEXT NOT NULL,
  active_ai_profile TEXT,
  manifest_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activist_radar.release_pointer (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  current_release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id),
  previous_release_id TEXT REFERENCES activist_radar.releases(release_id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activist_radar.refresh_status (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  release_id TEXT,
  error TEXT,
  warnings_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activist_radar.release_checkpoints (
  release_id TEXT PRIMARY KEY REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  checkpoint_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activist_radar.refresh_poison_filings (
  accession TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  failure_count INTEGER NOT NULL,
  last_error TEXT NOT NULL,
  first_failed_at TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  skipped_at TEXT
);

-- ---------------------------------------------------------------------------
-- Phase 0: Overview
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activist_radar.overview_items (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  ticker TEXT,
  issuer_name TEXT NOT NULL,
  pillar TEXT NOT NULL,
  headline TEXT NOT NULL,
  filed_at TEXT NOT NULL,
  status TEXT NOT NULL,
  withheld_reason TEXT,
  edgar_url TEXT,
  PRIMARY KEY (release_id, id)
);

-- ---------------------------------------------------------------------------
-- Phase 1 & 2: Schedule 13D campaigns and thesis extractions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activist_radar.campaigns_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  ticker TEXT,
  issuer_name TEXT NOT NULL,
  lead_reporting_group_key TEXT NOT NULL,
  lead_activist_name TEXT NOT NULL,
  latest_form_type TEXT NOT NULL,
  latest_amendment_no INTEGER NOT NULL,
  latest_filing_date TEXT NOT NULL,
  latest_acceptance_time TEXT NOT NULL,
  filing_count INTEGER NOT NULL,
  exhibit_count INTEGER NOT NULL,
  has_13g_switch BOOLEAN NOT NULL,
  pre_xml_legacy_base BOOLEAN NOT NULL,
  uncertainty_state TEXT NOT NULL,
  extraction_scope TEXT NOT NULL,
  exhibit_warnings_json JSONB NOT NULL,
  resolved_exhibits_digest TEXT NOT NULL,
  latest_edgar_url TEXT NOT NULL,
  extraction_status TEXT NOT NULL,
  catalyst_count INTEGER NOT NULL,
  PRIMARY KEY (release_id, campaign_key)
);

CREATE TABLE IF NOT EXISTS activist_radar.campaign_filings_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  accession TEXT NOT NULL,
  filing_order INTEGER NOT NULL,
  form_type TEXT NOT NULL,
  amendment_no INTEGER NOT NULL,
  filing_date TEXT NOT NULL,
  edgar_acceptance_time TEXT NOT NULL,
  previously_filed_flag BOOLEAN NOT NULL,
  item4_text TEXT NOT NULL,
  classification_branch TEXT NOT NULL,
  classification_reason TEXT NOT NULL,
  resolved_target_paragraph_id TEXT,
  uncertainty_state_after TEXT NOT NULL,
  extraction_scope_after TEXT NOT NULL,
  edgar_url TEXT NOT NULL,
  PRIMARY KEY (release_id, accession)
);

-- One row per reporting person per filing: share counts are never summed across a group.
CREATE TABLE IF NOT EXISTS activist_radar.campaign_reporting_persons_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  accession TEXT NOT NULL,
  row_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  cik TEXT,
  aggregate_amount_beneficially_owned DOUBLE PRECISION,
  percent_of_class DOUBLE PRECISION,
  sole_voting_power DOUBLE PRECISION,
  shared_voting_power DOUBLE PRECISION,
  sole_dispositive_power DOUBLE PRECISION,
  shared_dispositive_power DOUBLE PRECISION,
  type_of_reporting_person_json JSONB NOT NULL,
  PRIMARY KEY (release_id, accession, row_index)
);

CREATE TABLE IF NOT EXISTS activist_radar.campaign_exhibits_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  accession TEXT NOT NULL,
  exhibit_index INTEGER NOT NULL,
  sequence TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  description TEXT,
  edgar_url TEXT NOT NULL,
  kind TEXT NOT NULL,
  parse_quality TEXT NOT NULL,
  parse_state TEXT NOT NULL,
  total_pages INTEGER,
  unresolved_scanned_pages_json JSONB NOT NULL,
  complex_fallback_pages_json JSONB NOT NULL,
  block_count INTEGER NOT NULL,
  error_message TEXT,
  PRIMARY KEY (release_id, accession, exhibit_index)
);

-- Permanent paragraph history in replay order; `state` drives current evidence.
CREATE TABLE IF NOT EXISTS activist_radar.campaign_paragraphs_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  campaign_key TEXT NOT NULL,
  filing_accession TEXT NOT NULL,
  history_order INTEGER NOT NULL,
  exhibit_seq TEXT NOT NULL,
  page_num INTEGER NOT NULL,
  block_index INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  text TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  superseded_by_accession TEXT,
  parse_quality TEXT NOT NULL,
  edgar_url TEXT,
  PRIMARY KEY (release_id, id)
);

CREATE TABLE IF NOT EXISTS activist_radar.campaign_transitions_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  transition_order INTEGER NOT NULL,
  accession TEXT NOT NULL,
  form_type TEXT NOT NULL,
  amendment_no INTEGER NOT NULL,
  filing_date TEXT NOT NULL,
  edgar_acceptance_time TEXT NOT NULL,
  classification_branch TEXT NOT NULL,
  classification_reason TEXT NOT NULL,
  resolved_target_paragraph_id TEXT,
  uncertainty_state_before TEXT NOT NULL,
  uncertainty_state_after TEXT NOT NULL,
  extraction_scope_after TEXT NOT NULL,
  added_paragraph_ids_json JSONB NOT NULL,
  superseded_paragraph_ids_json JSONB NOT NULL,
  PRIMARY KEY (release_id, campaign_key, transition_order)
);

CREATE TABLE IF NOT EXISTS activist_radar.campaign_extractions_13d (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  campaign_key TEXT NOT NULL,
  status TEXT NOT NULL,
  cache_key TEXT,
  ai_profile TEXT,
  provider TEXT,
  model_id TEXT,
  extracted_at TEXT,
  catalysts_json JSONB NOT NULL,
  withheld_reason TEXT,
  PRIMARY KEY (release_id, campaign_key)
);

-- ---------------------------------------------------------------------------
-- Phase 3: Form 4 officer purchases and clusters
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activist_radar.form4_trades (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  trade_id TEXT NOT NULL,
  accession TEXT NOT NULL,
  form_type TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  ticker TEXT,
  filing_date TEXT NOT NULL,
  edgar_acceptance_time TEXT NOT NULL,
  timestamp_precision TEXT NOT NULL,
  trans_date TEXT NOT NULL,
  trans_code TEXT NOT NULL,
  shares DOUBLE PRECISION NOT NULL,
  price_per_share DOUBLE PRECISION,
  total_usd DOUBLE PRECISION NOT NULL,
  plan_status TEXT NOT NULL,
  trade_status TEXT NOT NULL,
  status_reason TEXT NOT NULL,
  officer_cik TEXT,
  officer_name TEXT,
  officer_relationships_json JSONB NOT NULL,
  officer_title TEXT,
  is_joint_filing BOOLEAN NOT NULL,
  direct_or_indirect TEXT,
  nature_of_ownership TEXT,
  footnote_verified_open_market BOOLEAN NOT NULL,
  open_market_evidence TEXT,
  reconciliation_action TEXT NOT NULL,
  reconciliation_note TEXT,
  superseded_by_accession TEXT,
  edgar_url TEXT NOT NULL,
  PRIMARY KEY (release_id, trade_id)
);

CREATE TABLE IF NOT EXISTS activist_radar.form4_reconciliations (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  amendment_accession TEXT NOT NULL,
  original_accession TEXT,
  issuer_cik TEXT NOT NULL,
  date_of_orig_sub TEXT,
  owner_set_key TEXT NOT NULL,
  amendment_line_id TEXT NOT NULL,
  target_line_id TEXT,
  action TEXT NOT NULL,
  evidence_text TEXT,
  reason TEXT NOT NULL,
  PRIMARY KEY (release_id, id)
);

CREATE TABLE IF NOT EXISTS activist_radar.form4_clusters (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  ticker TEXT,
  issuer_name TEXT NOT NULL,
  window_key TEXT NOT NULL,
  window_start_date TEXT NOT NULL,
  window_end_date TEXT NOT NULL,
  as_of_acceptance_time TEXT NOT NULL,
  status TEXT NOT NULL,
  distinct_officer_count INTEGER NOT NULL,
  total_purchase_count INTEGER NOT NULL,
  total_shares DOUBLE PRECISION NOT NULL,
  total_usd DOUBLE PRECISION NOT NULL,
  officer_titles_json JSONB NOT NULL,
  footnote_verified_open_market BOOLEAN NOT NULL,
  open_market_verified_count INTEGER NOT NULL,
  withheld_trade_count INTEGER NOT NULL,
  withheld_reasons_json JSONB NOT NULL,
  amendment_reconciled_count INTEGER NOT NULL,
  latest_filing_date TEXT NOT NULL,
  latest_acceptance_time TEXT NOT NULL,
  latest_edgar_url TEXT NOT NULL,
  PRIMARY KEY (release_id, cluster_id)
);

CREATE TABLE IF NOT EXISTS activist_radar.form4_cluster_officers (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  officer_order INTEGER NOT NULL,
  officer_cik TEXT NOT NULL,
  officer_name TEXT NOT NULL,
  officer_relationships_json JSONB NOT NULL,
  officer_title TEXT,
  trade_count INTEGER NOT NULL,
  total_shares DOUBLE PRECISION NOT NULL,
  total_usd DOUBLE PRECISION NOT NULL,
  avg_price_per_share DOUBLE PRECISION,
  first_trans_date TEXT NOT NULL,
  last_trans_date TEXT NOT NULL,
  meets_buyer_threshold BOOLEAN NOT NULL,
  footnote_verified_open_market BOOLEAN NOT NULL,
  latest_edgar_url TEXT NOT NULL,
  PRIMARY KEY (release_id, cluster_id, officer_cik)
);

CREATE TABLE IF NOT EXISTS activist_radar.form4_cluster_trades (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  trade_order INTEGER NOT NULL,
  trade_id TEXT NOT NULL,
  PRIMARY KEY (release_id, cluster_id, trade_id)
);

CREATE TABLE IF NOT EXISTS activist_radar.form4_cluster_reconciliations (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  rec_order INTEGER NOT NULL,
  reconciliation_id TEXT NOT NULL,
  PRIMARY KEY (release_id, cluster_id, reconciliation_id)
);

-- ---------------------------------------------------------------------------
-- Phase 4: Form 13F holdings, conviction and manager overlap
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activist_radar.form13f_managers (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  manager_cik TEXT NOT NULL,
  quarter_label TEXT NOT NULL,
  manager_name TEXT NOT NULL,
  period_of_report TEXT NOT NULL,
  status TEXT NOT NULL,
  coverage_status TEXT NOT NULL,
  sequence_status TEXT NOT NULL,
  reported_non_option_share_value DOUBLE PRECISION,
  position_count_n INTEGER,
  mapped_position_count INTEGER NOT NULL,
  unmapped_weight_pct DOUBLE PRECISION,
  latest_acceptance_time TEXT NOT NULL,
  latest_source_url TEXT NOT NULL,
  prior_quarter_label TEXT,
  prior_status TEXT,
  withheld_reason TEXT,
  PRIMARY KEY (release_id, manager_cik, quarter_label)
);

CREATE TABLE IF NOT EXISTS activist_radar.form13f_filings (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  manager_cik TEXT NOT NULL,
  quarter_label TEXT NOT NULL,
  accession_number TEXT NOT NULL,
  filing_order INTEGER NOT NULL,
  form_type TEXT NOT NULL,
  report_type TEXT NOT NULL,
  amendment_no INTEGER,
  amendment_type TEXT,
  is_confidential_omitted TEXT,
  edgar_acceptance_time TEXT NOT NULL,
  timestamp_precision TEXT NOT NULL,
  unit_status TEXT NOT NULL,
  unit_multiplier DOUBLE PRECISION,
  denominator_status TEXT NOT NULL,
  table_entry_total INTEGER,
  table_value_total DOUBLE PRECISION,
  row_count INTEGER NOT NULL,
  contributing BOOLEAN NOT NULL,
  source_url TEXT NOT NULL,
  PRIMARY KEY (release_id, manager_cik, quarter_label, accession_number)
);

CREATE TABLE IF NOT EXISTS activist_radar.form13f_positions (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  manager_cik TEXT NOT NULL,
  quarter_label TEXT NOT NULL,
  position_key TEXT NOT NULL,
  position_order INTEGER NOT NULL,
  security_id TEXT NOT NULL,
  mapped BOOLEAN NOT NULL,
  issuer_cik TEXT,
  ticker TEXT,
  issuer_name TEXT NOT NULL,
  security_type TEXT NOT NULL,
  shares DOUBLE PRECISION,
  normalized_value_usd DOUBLE PRECISION,
  weight_pct DOUBLE PRECISION,
  pinned_denominator_usd DOUBLE PRECISION,
  pinned_position_count_n INTEGER,
  conviction_score_raw DOUBLE PRECISION,
  conviction_rank INTEGER,
  delta_status TEXT NOT NULL,
  share_delta_pct DOUBLE PRECISION,
  weight_delta_bps DOUBLE PRECISION,
  split_factor_applied DOUBLE PRECISION,
  comparison_prior_quarter TEXT,
  latest_source_url TEXT NOT NULL,
  PRIMARY KEY (release_id, manager_cik, quarter_label, position_key)
);

CREATE TABLE IF NOT EXISTS activist_radar.form13f_overlap_edges (
  release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id) ON DELETE CASCADE,
  edge_id TEXT NOT NULL,
  common_stock_only BOOLEAN NOT NULL,
  edge_order INTEGER NOT NULL,
  period_of_report TEXT NOT NULL,
  quarter_label TEXT NOT NULL,
  manager_a_cik TEXT NOT NULL,
  manager_a_name TEXT NOT NULL,
  manager_b_cik TEXT NOT NULL,
  manager_b_name TEXT NOT NULL,
  overlap_pct DOUBLE PRECISION NOT NULL,
  shared_holding_count INTEGER NOT NULL,
  shared_holdings_json JSONB NOT NULL,
  manager_a_denominator_usd DOUBLE PRECISION NOT NULL,
  manager_b_denominator_usd DOUBLE PRECISION NOT NULL,
  manager_a_position_count_n INTEGER NOT NULL,
  manager_b_position_count_n INTEGER NOT NULL,
  manager_a_source_url TEXT NOT NULL,
  manager_b_source_url TEXT NOT NULL,
  PRIMARY KEY (release_id, edge_id, common_stock_only)
);

-- ---------------------------------------------------------------------------
-- Query indexes
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_overview_items_release_filed_id
  ON activist_radar.overview_items (release_id, filed_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_campaigns_13d_release_issuer
  ON activist_radar.campaigns_13d (release_id, issuer_cik);

CREATE INDEX IF NOT EXISTS idx_campaign_filings_13d_release_campaign
  ON activist_radar.campaign_filings_13d (release_id, campaign_key);

CREATE INDEX IF NOT EXISTS idx_campaign_reporting_persons_13d_release_campaign
  ON activist_radar.campaign_reporting_persons_13d (release_id, campaign_key);

CREATE INDEX IF NOT EXISTS idx_campaign_exhibits_13d_release_campaign
  ON activist_radar.campaign_exhibits_13d (release_id, campaign_key);

CREATE INDEX IF NOT EXISTS idx_campaign_paragraphs_13d_release_campaign
  ON activist_radar.campaign_paragraphs_13d (release_id, campaign_key);

CREATE INDEX IF NOT EXISTS idx_campaign_transitions_13d_release_campaign
  ON activist_radar.campaign_transitions_13d (release_id, campaign_key);

CREATE INDEX IF NOT EXISTS idx_form4_clusters_release_issuer
  ON activist_radar.form4_clusters (release_id, issuer_cik);

CREATE INDEX IF NOT EXISTS idx_form4_clusters_release_window
  ON activist_radar.form4_clusters (release_id, window_key);

CREATE INDEX IF NOT EXISTS idx_form13f_managers_release_quarter
  ON activist_radar.form13f_managers (release_id, quarter_label);

CREATE INDEX IF NOT EXISTS idx_form13f_overlap_edges_release_quarter
  ON activist_radar.form13f_overlap_edges (release_id, quarter_label);

CREATE INDEX IF NOT EXISTS idx_form13f_positions_release_issuer
  ON activist_radar.form13f_positions (release_id, issuer_cik);

CREATE INDEX IF NOT EXISTS idx_form13f_positions_release_quarter
  ON activist_radar.form13f_positions (release_id, quarter_label);

-- ---------------------------------------------------------------------------
-- Row Level Security & Supabase role lockdown
-- ---------------------------------------------------------------------------

ALTER TABLE activist_radar.release_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.release_pointer ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.refresh_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.release_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.refresh_poison_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.overview_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaigns_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_filings_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_reporting_persons_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_exhibits_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_paragraphs_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_transitions_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.campaign_extractions_13d ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_clusters ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_cluster_officers ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_cluster_trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form4_cluster_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form13f_managers ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form13f_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form13f_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.form13f_overlap_edges ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA activist_radar FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA activist_radar FROM authenticated';
  END IF;
END $$;

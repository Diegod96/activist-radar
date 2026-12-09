-- Phase 1 Schedule 13D campaign schema. Rows are written by `pnpm build` from the deterministic
-- amendment state machine (src/ingest/13d/state-machine.ts) into every immutable radar.duckdb.
-- JSON-array columns (`*_json`) hold canonical JSON text; the reader parses them back.

CREATE TABLE campaigns_13d (
  campaign_key VARCHAR PRIMARY KEY,
  issuer_cik VARCHAR NOT NULL,
  ticker VARCHAR,
  issuer_name VARCHAR NOT NULL,
  lead_reporting_group_key VARCHAR NOT NULL,
  lead_activist_name VARCHAR NOT NULL,
  latest_form_type VARCHAR NOT NULL,
  latest_amendment_no INTEGER NOT NULL,
  latest_filing_date VARCHAR NOT NULL,
  latest_acceptance_time VARCHAR NOT NULL,
  filing_count INTEGER NOT NULL,
  exhibit_count INTEGER NOT NULL,
  has_13g_switch BOOLEAN NOT NULL,
  pre_xml_legacy_base BOOLEAN NOT NULL,
  uncertainty_state VARCHAR NOT NULL,
  extraction_scope VARCHAR NOT NULL,
  exhibit_warnings_json VARCHAR NOT NULL,
  resolved_exhibits_digest VARCHAR NOT NULL,
  latest_edgar_url VARCHAR NOT NULL,
  extraction_status VARCHAR NOT NULL,
  catalyst_count INTEGER NOT NULL
);

CREATE TABLE campaign_filings_13d (
  campaign_key VARCHAR NOT NULL,
  accession VARCHAR PRIMARY KEY,
  filing_order INTEGER NOT NULL,
  form_type VARCHAR NOT NULL,
  amendment_no INTEGER NOT NULL,
  filing_date VARCHAR NOT NULL,
  edgar_acceptance_time VARCHAR NOT NULL,
  previously_filed_flag BOOLEAN NOT NULL,
  item4_text VARCHAR NOT NULL,
  classification_branch VARCHAR NOT NULL,
  classification_reason VARCHAR NOT NULL,
  resolved_target_paragraph_id VARCHAR,
  uncertainty_state_after VARCHAR NOT NULL,
  extraction_scope_after VARCHAR NOT NULL,
  edgar_url VARCHAR NOT NULL
);

-- One row per reporting person per filing: share counts are never summed across a group.
CREATE TABLE campaign_reporting_persons_13d (
  campaign_key VARCHAR NOT NULL,
  accession VARCHAR NOT NULL,
  row_index INTEGER NOT NULL,
  name VARCHAR NOT NULL,
  cik VARCHAR,
  aggregate_amount_beneficially_owned DOUBLE,
  percent_of_class DOUBLE,
  sole_voting_power DOUBLE,
  shared_voting_power DOUBLE,
  sole_dispositive_power DOUBLE,
  shared_dispositive_power DOUBLE,
  type_of_reporting_person_json VARCHAR NOT NULL,
  PRIMARY KEY (accession, row_index)
);

CREATE TABLE campaign_exhibits_13d (
  campaign_key VARCHAR NOT NULL,
  accession VARCHAR NOT NULL,
  exhibit_index INTEGER NOT NULL,
  sequence VARCHAR NOT NULL,
  doc_type VARCHAR NOT NULL,
  filename VARCHAR NOT NULL,
  description VARCHAR,
  edgar_url VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,
  parse_quality VARCHAR NOT NULL,
  parse_state VARCHAR NOT NULL,
  total_pages INTEGER,
  unresolved_scanned_pages_json VARCHAR NOT NULL,
  complex_fallback_pages_json VARCHAR NOT NULL,
  block_count INTEGER NOT NULL,
  error_message VARCHAR,
  PRIMARY KEY (accession, exhibit_index)
);

-- Permanent paragraph History in replay order; `state` drives current evidence.
CREATE TABLE campaign_paragraphs_13d (
  id VARCHAR PRIMARY KEY,
  campaign_key VARCHAR NOT NULL,
  filing_accession VARCHAR NOT NULL,
  history_order INTEGER NOT NULL,
  exhibit_seq VARCHAR NOT NULL,
  page_num INTEGER NOT NULL,
  block_index INTEGER NOT NULL,
  source_kind VARCHAR NOT NULL,
  text VARCHAR NOT NULL,
  text_sha256 VARCHAR NOT NULL,
  state VARCHAR NOT NULL,
  superseded_by_accession VARCHAR,
  parse_quality VARCHAR NOT NULL,
  edgar_url VARCHAR
);

CREATE TABLE campaign_transitions_13d (
  campaign_key VARCHAR NOT NULL,
  transition_order INTEGER NOT NULL,
  accession VARCHAR NOT NULL,
  form_type VARCHAR NOT NULL,
  amendment_no INTEGER NOT NULL,
  filing_date VARCHAR NOT NULL,
  edgar_acceptance_time VARCHAR NOT NULL,
  classification_branch VARCHAR NOT NULL,
  classification_reason VARCHAR NOT NULL,
  resolved_target_paragraph_id VARCHAR,
  uncertainty_state_before VARCHAR NOT NULL,
  uncertainty_state_after VARCHAR NOT NULL,
  extraction_scope_after VARCHAR NOT NULL,
  added_paragraph_ids_json VARCHAR NOT NULL,
  superseded_paragraph_ids_json VARCHAR NOT NULL,
  PRIMARY KEY (campaign_key, transition_order)
);

-- Phase 2: the active AI profile's thesis extraction per campaign, joined offline from
-- content-addressed sidecars (cache/extractions/<cache_key>.json). One row per campaign;
-- `pending_extraction` rows carry no catalysts. No LLM runs during `pnpm build`.
CREATE TABLE campaign_extractions_13d (
  campaign_key VARCHAR PRIMARY KEY,
  status VARCHAR NOT NULL,
  cache_key VARCHAR,
  ai_profile VARCHAR,
  provider VARCHAR,
  model_id VARCHAR,
  extracted_at VARCHAR,
  catalysts_json VARCHAR NOT NULL,
  withheld_reason VARCHAR
);

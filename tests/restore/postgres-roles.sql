-- FIXTURE ONLY. The least each identity needs, applied by postgres.ts to a disposable database. Nothing in src/ or
-- supabase/ runs this file, and no live database has these roles. See docs/permissions.md.
-- The schema owner runs it after the migrations. A table or function that is not named here stays closed to every role.

-- ---------------------------------------------------------------------------
-- Filing data: read by guests, written by the publisher
-- ---------------------------------------------------------------------------

-- The releases this session may read. The restore ID is a setting of the role and must equal the reader's own
-- ACTIVIST_RESTORE_ID. It raises instead of returning nothing, so a wrong or missing setting can never look like empty data.
CREATE FUNCTION activist_radar.guest_rows() RETURNS TEXT[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_ids TEXT[] := ARRAY(SELECT release_id FROM activist_radar.guest_releases(current_setting('activist_radar.restore_id', TRUE)));
BEGIN
  -- A grant on the whole table overrides the column grants below. Close every guest read until it is taken back.
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['cache_key', 'ai_profile', 'provider', 'model_id']) AS private(name)
    WHERE has_column_privilege('ar_guest', 'activist_radar.campaign_extractions_13d', name, 'SELECT')) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The guest role was given private extraction columns';
  END IF;
  IF cardinality(v_ids) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'No release may be read under the restore ID of this session';
  END IF;
  RETURN v_ids;
END $$;

-- Take back whatever was granted before, also for objects that this owner creates later, so that only the grants below count.
DO $$
DECLARE
  v_from CONSTANT TEXT := 'FROM PUBLIC, anon, authenticated, ar_guest, ar_refresh, ar_publisher, ar_writer, ar_restorer, ar_cleanup, ar_monitor, ar_dispatcher';
  v_kind TEXT;
BEGIN
  FOREACH v_kind IN ARRAY ARRAY['TABLES', 'FUNCTIONS'] LOOP
    EXECUTE format('REVOKE ALL ON ALL %s IN SCHEMA activist_radar %s', v_kind, v_from);
    EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON %s %s', v_kind, v_from);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA activist_radar REVOKE ALL ON %s %s', v_kind, v_from);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA activist_radar
  TO ar_guest, ar_refresh, ar_publisher, ar_writer, ar_restorer, ar_cleanup, ar_monitor, ar_dispatcher;

GRANT EXECUTE ON FUNCTION activist_radar.guest_rows(), activist_radar.guest_releases(TEXT) TO ar_guest;

DO $$
DECLARE
  v_table TEXT;
  -- The one release a publisher may write: the pending reserved candidate. It is null once that candidate is committed.
  v_candidate CONSTANT TEXT := $sql$release_id = (SELECT intent_text::JSONB #>> '{target,releaseId}' FROM activist_radar.publication_slot
    WHERE state = 'reserved' AND NOT abandoning AND intent_text::JSONB ->> 'operation' = 'publish')$sql$;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['overview_items',
    'campaigns_13d', 'campaign_filings_13d', 'campaign_reporting_persons_13d', 'campaign_exhibits_13d', 'campaign_paragraphs_13d',
    'campaign_transitions_13d', 'campaign_extractions_13d',
    'form4_trades', 'form4_reconciliations', 'form4_clusters', 'form4_cluster_officers', 'form4_cluster_trades', 'form4_cluster_reconciliations',
    'form13f_managers', 'form13f_filings', 'form13f_positions', 'form13f_overlap_edges'] LOOP
    -- The cache key, AI profile, provider and model of an extraction are private.
    EXECUTE format('GRANT SELECT %s ON activist_radar.%I TO ar_guest', CASE v_table WHEN 'campaign_extractions_13d'
      THEN '(release_id, campaign_key, status, extracted_at, catalysts_json, withheld_reason)' END, v_table);
    -- The subquery runs once per table and statement, and its result can still use the index on release_id.
    EXECUTE format('CREATE POLICY guest_read ON activist_radar.%I FOR SELECT TO ar_guest
      USING (release_id = ANY ((SELECT activist_radar.guest_rows())::TEXT[]))', v_table);
    EXECUTE format('GRANT SELECT, INSERT ON activist_radar.%I TO ar_publisher', v_table);
    EXECUTE format('CREATE POLICY publisher_read ON activist_radar.%I FOR SELECT TO ar_publisher USING (TRUE)', v_table);
    EXECUTE format('CREATE POLICY publisher_insert ON activist_radar.%I FOR INSERT TO ar_publisher WITH CHECK (%s)', v_table, v_candidate);
    -- No policy: the monitor checks that these columns exist, but sees no rows.
    EXECUTE format('GRANT SELECT ON activist_radar.%I TO ar_monitor', v_table);
  END LOOP;

  FOREACH v_table IN ARRAY ARRAY['release_reservations', 'releases', 'release_checkpoints'] LOOP
    EXECUTE format('GRANT SELECT, INSERT ON activist_radar.%I TO ar_publisher', v_table);
    EXECUTE format('CREATE POLICY publisher_read ON activist_radar.%I FOR SELECT TO ar_publisher USING (TRUE)', v_table);
    EXECUTE format('CREATE POLICY publisher_insert ON activist_radar.%I FOR INSERT TO ar_publisher WITH CHECK (%s)', v_table, v_candidate);
  END LOOP;
  -- The checkpoint is written with ON CONFLICT DO UPDATE.
  GRANT UPDATE ON activist_radar.release_checkpoints TO ar_publisher;
  EXECUTE format('CREATE POLICY publisher_update ON activist_radar.release_checkpoints FOR UPDATE TO ar_publisher USING (%s)', v_candidate);
END $$;

-- Only toward the target of a pending reservation, and never `release_pointer`, which only the owner moves before a baseline.
-- The rows stay visible, so a refused move is an error and not an update of zero rows. The trigger checks the rest.
GRANT SELECT ON activist_radar.release_pointer TO ar_publisher;
GRANT SELECT, INSERT, UPDATE ON activist_radar.committed_pointer TO ar_publisher;
CREATE POLICY publisher_move ON activist_radar.committed_pointer TO ar_publisher USING (TRUE)
  WITH CHECK (current_release_id = (SELECT intent_text::JSONB #>> '{target,releaseId}' FROM activist_radar.publication_slot
    WHERE state = 'reserved' AND NOT abandoning));
GRANT SELECT ON activist_radar.publication_slot TO ar_publisher;
CREATE POLICY publisher_read ON activist_radar.publication_slot FOR SELECT TO ar_publisher USING (TRUE);
-- `checkReservation` in src/db/builder.ts compares the slot with the ledger before anything is written.
GRANT SELECT (id, mode, frozen_reason) ON activist_radar.publication_control TO ar_publisher;
GRANT SELECT (sequence, intent_text, intent_sha256, state) ON activist_radar.publication_reservations TO ar_publisher;
GRANT EXECUTE ON FUNCTION activist_radar.sha256_text(TEXT), activist_radar.release_ref(TEXT), activist_radar.release_intact(TEXT), activist_radar.policy_revision() TO ar_publisher;
-- A rollback also checks whether guests can read a damaged target. It may only report that: denying and freezing belong to the writer.
GRANT SELECT (current_release_id, previous_release_id) ON activist_radar.served_pointer TO ar_publisher;
GRANT SELECT (release_id) ON activist_radar.release_allows TO ar_publisher;

-- ---------------------------------------------------------------------------
-- Refresh: reads committed state and proposes. Run status, poison counts, recheck progress and the weekly meter need scoped
-- routines that do not exist yet, so it can write none of them.
-- ---------------------------------------------------------------------------

GRANT SELECT ON activist_radar.releases, activist_radar.release_checkpoints, activist_radar.release_pointer, activist_radar.committed_pointer,
  activist_radar.release_reservations, activist_radar.publication_slot, activist_radar.refresh_poison_filings TO ar_refresh;
GRANT SELECT (id, mode, frozen_reason, restore_id) ON activist_radar.publication_control TO ar_refresh;
GRANT SELECT (current_release_id) ON activist_radar.served_pointer TO ar_refresh;
GRANT SELECT (release_id) ON activist_radar.release_denials TO ar_refresh;
GRANT EXECUTE ON FUNCTION activist_radar.publication_base(), activist_radar.policy_revision(), activist_radar.publication_propose(TEXT) TO ar_refresh;

-- ---------------------------------------------------------------------------
-- Writer and restore operator: change control state only through the protocol functions
-- ---------------------------------------------------------------------------

GRANT SELECT ON activist_radar.releases, activist_radar.release_checkpoints, activist_radar.publication_control, activist_radar.publication_slot,
  activist_radar.publication_reservations, activist_radar.publication_markers, activist_radar.release_denials TO ar_writer, ar_restorer;
GRANT EXECUTE ON FUNCTION
  activist_radar.publication_import_denials(TEXT), activist_radar.publication_export(), activist_radar.publication_preview(TEXT),
  activist_radar.publication_apply(TEXT), activist_radar.publication_withdraw(TEXT), activist_radar.policy_revision(),
  activist_radar.assert_pending_consistent(), activist_radar.assert_release_intact(JSONB), activist_radar.release_ref(TEXT),
  activist_radar.publication_close_reads(), activist_radar.publication_deny(TEXT, TEXT), activist_radar.publication_freeze(TEXT)
  TO ar_writer, ar_restorer;
GRANT SELECT ON activist_radar.served_pointer, activist_radar.release_allows TO ar_restorer;
GRANT EXECUTE ON FUNCTION activist_radar.publication_open_reads(TEXT) TO ar_restorer;

-- ---------------------------------------------------------------------------
-- Monitor
-- ---------------------------------------------------------------------------

GRANT SELECT ON activist_radar.refresh_status, activist_radar.releases, activist_radar.release_pointer, activist_radar.committed_pointer TO ar_monitor;
-- Whether guests can read a release at all.
GRANT SELECT ON activist_radar.unprotected_legacy_releases TO ar_monitor;
GRANT EXECUTE ON FUNCTION activist_radar.guest_releases(TEXT), activist_radar.legacy_slot_open(TEXT) TO ar_monitor;

-- Row policies for the control tables above. Column and table grants decide what each role sees of a row.
DO $$
DECLARE v_table TEXT; v_roles TEXT;
BEGIN
  FOR v_table, v_roles IN VALUES
    ('releases', 'ar_refresh, ar_writer, ar_restorer, ar_monitor'),
    ('release_checkpoints', 'ar_refresh, ar_writer, ar_restorer'),
    ('release_pointer', 'ar_refresh, ar_publisher, ar_monitor'),
    ('committed_pointer', 'ar_refresh, ar_monitor'),
    ('release_reservations', 'ar_refresh'),
    ('refresh_status', 'ar_monitor'),
    ('refresh_poison_filings', 'ar_refresh'),
    ('publication_control', 'ar_refresh, ar_publisher, ar_writer, ar_restorer'),
    ('publication_slot', 'ar_refresh, ar_writer, ar_restorer'),
    ('publication_reservations', 'ar_publisher, ar_writer, ar_restorer'),
    ('publication_markers', 'ar_writer, ar_restorer'),
    ('release_denials', 'ar_refresh, ar_writer, ar_restorer'),
    ('release_allows', 'ar_publisher, ar_restorer'),
    ('served_pointer', 'ar_refresh, ar_publisher, ar_restorer') LOOP
    EXECUTE format('CREATE POLICY control_read ON activist_radar.%I FOR SELECT TO %s USING (TRUE)', v_table, v_roles);
  END LOOP;
END $$;

-- ar_dispatcher and ar_cleanup get nothing else. No claim, acknowledge or locked pruning routine exists yet, so there is
-- nothing safe to grant.

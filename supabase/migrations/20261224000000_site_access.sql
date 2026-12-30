-- Who may read and write the site's data: `activist_radar_reader` serves it, `activist_radar_writer` refreshes and publishes it.
-- Neither owns anything. The hosted database already has exactly these rules, so this changes nothing there. An empty or
-- local database gets the same two roles without a login or password, so that tests run under the same rules.
-- Repeatable. The owner of the tables must run it, because default privileges belong to whoever creates a table.

DO $$
DECLARE v_other TEXT; v_role TEXT; v_table TEXT; v_policy TEXT;
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('activist_radar_reader', 'activist_radar_writer')) < 2 THEN
    -- Someone already reads the site under another name. New roles would leave them behind at the next migration.
    SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname) INTO v_other
    FROM pg_class c CROSS JOIN pg_roles r
    WHERE c.oid = 'activist_radar.releases'::REGCLASS AND NOT r.rolsuper AND r.rolname NOT LIKE 'pg\_%'
      AND r.rolname NOT IN ('activist_radar_reader', 'activist_radar_writer') AND NOT pg_has_role(r.oid, c.relowner, 'USAGE')
      AND has_schema_privilege(r.oid, c.relnamespace, 'USAGE') AND has_any_column_privilege(r.oid, c.oid, 'SELECT')
      AND (r.rolbypassrls OR EXISTS (SELECT 1 FROM pg_policy p CROSS JOIN unnest(p.polroles) g(oid)
        WHERE p.polrelid = c.oid AND p.polpermissive AND p.polcmd IN ('r', '*')
          AND CASE WHEN g.oid = 0 THEN TRUE ELSE pg_has_role(r.oid, g.oid, 'USAGE') END));
    IF v_other IS NOT NULL THEN
      RAISE EXCEPTION 'activist_radar_reader or activist_radar_writer is missing, but % can already read the releases. Move that login to these roles first.', v_other;
    END IF;
  END IF;

  FOREACH v_role IN ARRAY ARRAY['activist_radar_reader', 'activist_radar_writer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', v_role); END IF;
  END LOOP;

  GRANT USAGE ON SCHEMA activist_radar TO activist_radar_reader, activist_radar_writer;
  -- Every table and view that this owner adds later is granted too. Row security keeps a table closed until it has a policy.
  ALTER DEFAULT PRIVILEGES IN SCHEMA activist_radar GRANT SELECT ON TABLES TO activist_radar_reader;
  ALTER DEFAULT PRIVILEGES IN SCHEMA activist_radar GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO activist_radar_writer;

  FOREACH v_table IN ARRAY ARRAY['releases', 'release_pointer', 'release_reservations', 'refresh_status', 'release_checkpoints', 'refresh_poison_filings',
    'overview_items', 'campaigns_13d', 'campaign_filings_13d', 'campaign_reporting_persons_13d', 'campaign_exhibits_13d', 'campaign_paragraphs_13d',
    'campaign_transitions_13d', 'campaign_extractions_13d', 'form4_trades', 'form4_reconciliations', 'form4_clusters', 'form4_cluster_officers',
    'form4_cluster_trades', 'form4_cluster_reconciliations', 'form13f_managers', 'form13f_filings', 'form13f_positions', 'form13f_overlap_edges'] LOOP
    EXECUTE format('GRANT SELECT ON activist_radar.%I TO activist_radar_reader', v_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON activist_radar.%I TO activist_radar_writer', v_table);
    -- Refresh state is not part of the site, so the reader has no policy on it.
    v_policy := CASE v_table WHEN 'release_checkpoints' THEN 'refresh_checkpoint_writer' WHEN 'refresh_poison_filings' THEN 'refresh_poison_writer' END;
    IF v_policy IS NULL AND NOT EXISTS (SELECT 1 FROM pg_policies
      WHERE schemaname = 'activist_radar' AND tablename = v_table AND policyname = 'activist_radar_reader_select') THEN
      EXECUTE format('CREATE POLICY activist_radar_reader_select ON activist_radar.%I FOR SELECT TO activist_radar_reader USING (TRUE)', v_table);
    END IF;
    v_policy := coalesce(v_policy, 'activist_radar_writer_all');
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'activist_radar' AND tablename = v_table AND policyname = v_policy) THEN
      EXECUTE format('CREATE POLICY %I ON activist_radar.%I TO activist_radar_writer USING (TRUE) WITH CHECK (TRUE)', v_policy, v_table);
    END IF;
  END LOOP;
END $$;

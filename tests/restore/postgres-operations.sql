-- FIXTURE ONLY, and separate from the closed default in postgres-roles.sql. postgres-operations.test.ts applies it, as the
-- superuser, to a disposable database that already has those roles. No live database has this schema. See docs/permissions.md.
--
-- Refresh and cleanup get no table access. Each may run a few routines, which belong to a role without a login that can touch
-- only what those routines need. The caller's own session must hold the refresh and the build lock.
--
-- Error codes are those of the publication protocol: AR001 blocked, AR003 conflict, AR004 invalid.

BEGIN;
CREATE ROLE ar_refresh_routines NOLOGIN;
CREATE ROLE ar_cleanup_routines NOLOGIN;

SET ROLE ar_owner;
CREATE SCHEMA ar_operations;

-- The only documents and indexes a check may be charged for. A real accession number never starts with ten zeros.
CREATE TABLE ar_operations.targets (
  target TEXT PRIMARY KEY CHECK (target ~ CASE source WHEN 'index' THEN '^index/\d{4}-Q[1-4]$' ELSE '^0{10}-\d{2}-\d{6}$' END),
  source TEXT NOT NULL CHECK (source IN ('13d', 'form4', 'index')),
  -- The approved bytes. Refresh cannot read this, so it can only match it by having them.
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_outcome TEXT CHECK (last_outcome IN ('completed', 'failed', 'uncertain')),
  checked_at TIMESTAMPTZ,
  -- The run whose latest attempt completed, and the last run that counted a permanent failure since then.
  checked_generation INTEGER,
  failed_generation INTEGER
);

-- What each UTC week has cost, by its Monday. Documents have 540 seconds, and indexes and retries another 60. No charge
-- borrows from the other pool. Only an attempt that runs over can use up both.
CREATE TABLE ar_operations.weeks (
  week DATE PRIMARY KEY CHECK (extract(isodow FROM week) = 1),
  documents INTEGER NOT NULL DEFAULT 0 CHECK (documents BETWEEN 0 AND 180),
  -- Indexes and retries.
  reserve INTEGER NOT NULL DEFAULT 0 CHECK (reserve BETWEEN 0 AND 20),
  document_ms INTEGER NOT NULL DEFAULT 0 CHECK (document_ms BETWEEN 125 * documents AND 540000),
  reserve_ms INTEGER NOT NULL DEFAULT 0 CHECK (reserve_ms BETWEEN 125 * reserve AND 60000),
  uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain BETWEEN 0 AND documents + reserve)
);

CREATE FUNCTION ar_operations.guard_week() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR NEW.week <> OLD.week OR NEW.documents < OLD.documents OR NEW.reserve < OLD.reserve
    OR NEW.document_ms < OLD.document_ms OR NEW.reserve_ms < OLD.reserve_ms OR NEW.uncertain < OLD.uncertain THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'A weekly charge can only grow';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_week BEFORE UPDATE OR DELETE ON ar_operations.weeks FOR EACH ROW EXECUTE FUNCTION ar_operations.guard_week();
CREATE TRIGGER guard_week_truncate BEFORE TRUNCATE ON ar_operations.weeks FOR EACH STATEMENT EXECUTE FUNCTION ar_operations.guard_week();

-- Unlike a counter in a row, a sequence does not go back when a transaction does. So no two runs ever get the same number.
CREATE SEQUENCE ar_operations.generations AS INTEGER;

-- The one known job, and its one attempt without a result.
CREATE TABLE ar_operations.job (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  name TEXT NOT NULL,
  -- The restore gate under which the charges were last known to be complete.
  restore_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  -- The publication that guests saw when the run began. Every confirmation raises it, also one that returns to an older release.
  served_sequence INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  -- The backend of the current run. Null once it has finished. See is_mine.
  holder INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  receipt TEXT,
  target TEXT REFERENCES ar_operations.targets(target),
  charged_in XID8,
  CHECK (num_nulls(receipt, target, charged_in) IN (0, 3))
);

-- Releases that an operator listed for removal, bound to their exact content. No routine can add one or lift a hold.
CREATE TABLE ar_operations.disposable (
  release_id TEXT PRIMARY KEY,
  ref JSONB NOT NULL,
  -- Why it must stay for now, for example a retention or recovery hold.
  hold TEXT,
  pruned_at TIMESTAMPTZ
);
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Shared checks. They run as the owner of the routine that calls them.
-- ---------------------------------------------------------------------------

-- The only clock. Nobody can pass one in. Tests replace this function as the superuser.
CREATE FUNCTION ar_operations.server_now() RETURNS TIMESTAMPTZ
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$ SELECT clock_timestamp() $$;

CREATE FUNCTION ar_operations.week_of(p_at TIMESTAMPTZ) RETURNS DATE
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT date_trunc('week', p_at AT TIME ZONE 'UTC')::DATE $$;

-- The session must hold both locks itself: a lock in another session could be lost, or belong to another job. The commit
-- fences are those of src/db/lock.ts. They are taken by a commit that outlived its own lock session.
CREATE FUNCTION ar_operations.assert_job(p_login TEXT) RETURNS VOID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_lock TEXT;
BEGIN
  IF session_user <> p_login THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'permission denied: this routine belongs to another job';
  END IF;
  -- With an older snapshot it could miss a denial or hold that has already been committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This routine needs READ COMMITTED';
  END IF;
  FOREACH v_lock IN ARRAY ARRAY['activist_radar:refresh', 'activist_radar:build'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND mode = 'ExclusiveLock' AND pid = pg_backend_pid()
      AND objsubid = 1 AND ((classid::BIGINT << 32) | objid::BIGINT) = hashtext(v_lock)::BIGINT) THEN
      RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('This session does not hold the lock %s', v_lock);
    END IF;
    IF NOT pg_try_advisory_xact_lock(hashtext(v_lock || ':commit')) THEN
      RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('An earlier commit under %s is still running', v_lock);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Refresh: runs, charges, recheck progress, poison counts and status
-- ---------------------------------------------------------------------------

CREATE FUNCTION ar_operations.lock_job() RETURNS ar_operations.job
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE j ar_operations.job;
BEGIN
  PERFORM ar_operations.assert_job('ar_refresh');
  SELECT * INTO STRICT j FROM ar_operations.job FOR UPDATE;
  IF ar_operations.server_now() < j.updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The clock is behind the last recorded step';
  END IF;
  RETURN j;
END $$;

-- Whether this session began the current run. A later session can get the same PID, but only the one that drew this number from
-- the sequence has it as its current value. No login can draw one or set it.
CREATE FUNCTION ar_operations.is_mine(j ar_operations.job) RETURNS BOOLEAN
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN coalesce(j.holder = pg_backend_pid(), FALSE) AND currval('ar_operations.generations') = j.generation;
EXCEPTION WHEN object_not_in_prerequisite_state THEN
  RETURN FALSE;
END $$;

CREATE FUNCTION ar_operations.lock_run(p_generation INTEGER) RETURNS ar_operations.job
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE j ar_operations.job := ar_operations.lock_job();
BEGIN
  IF (j.generation = p_generation AND ar_operations.is_mine(j)) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This is not the current run of this session';
  END IF;
  RETURN j;
END $$;

-- Whether reads are open, nothing is frozen or pending, and since the run began no other publication was served and reads were
-- not restored under another ID. Each routine that calls this first runs assert_pending_consistent, which locks the control row
-- until the routine commits. So no proposal, confirmation, denial or freeze can come between this check and what it allows.
CREATE FUNCTION ar_operations.is_open(j ar_operations.job) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM activist_radar.publication_control c, activist_radar.served_pointer s
      WHERE c.mode = 'served' AND c.frozen_reason IS NULL AND c.restore_id = j.restore_id AND s.sequence = j.served_sequence)
    AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_slot)
$$;

-- Ends an open attempt without a result to trust. Its charge stays. If its own session ends it, the time past 30 seconds is
-- added in the week in which it ended: first to the attempt's own pool, and to the other one once that is spent.
CREATE FUNCTION ar_operations.settle_uncertain(j ar_operations.job) RETURNS VOID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now TIMESTAMPTZ := ar_operations.server_now();
  v_over INTEGER := 0;
  v_reserve BOOLEAN;
BEGIN
  IF j.receipt IS NULL THEN RETURN; END IF;
  IF ar_operations.is_mine(j) THEN
    v_over := ceil(least(greatest(extract(epoch FROM v_now - j.started_at) * 1000 - 30000, 0), 600000));
  END IF;
  IF v_over > 0 THEN
    SELECT source = 'index' OR coalesce(last_outcome IN ('failed', 'uncertain'), FALSE) INTO STRICT v_reserve FROM ar_operations.targets WHERE target = j.target;
    INSERT INTO ar_operations.weeks (week) VALUES (ar_operations.week_of(v_now)) ON CONFLICT DO NOTHING;
    UPDATE ar_operations.weeks SET
      document_ms = least(540000, document_ms + CASE WHEN v_reserve THEN greatest(0, reserve_ms + v_over - 60000) ELSE v_over END),
      reserve_ms = least(60000, reserve_ms + CASE WHEN v_reserve THEN v_over ELSE greatest(0, document_ms + v_over - 540000) END)
    WHERE week = ar_operations.week_of(v_now);
  END IF;
  UPDATE ar_operations.weeks SET uncertain = uncertain + 1 WHERE week = ar_operations.week_of(j.started_at);
  UPDATE ar_operations.targets SET last_outcome = 'uncertain' WHERE target = j.target;
END $$;

-- Starts a run of the known job and ends whatever an earlier one left open. After a restore, nobody knows what was sent
-- since the backup, so the rest of this week counts as spent.
CREATE FUNCTION ar_operations.run_begin(p_job TEXT) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  j ar_operations.job := ar_operations.lock_job();
  v_now TIMESTAMPTZ;
  v_restore_id TEXT;
  v_sequence INTEGER;
  v_generation INTEGER;
BEGIN
  IF p_job IS DISTINCT FROM j.name THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'Unknown job';
  END IF;
  PERFORM activist_radar.assert_pending_consistent();
  v_now := ar_operations.server_now();
  SELECT c.restore_id, s.sequence INTO v_restore_id, v_sequence FROM activist_radar.publication_control c, activist_radar.served_pointer s
  WHERE c.mode = 'served' AND c.frozen_reason IS NULL AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_slot);
  IF v_restore_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Protected reads are closed or frozen, or a publication is pending';
  END IF;
  PERFORM ar_operations.settle_uncertain(j);
  IF v_restore_id <> j.restore_id THEN
    INSERT INTO ar_operations.weeks AS w (week, documents, reserve, document_ms, reserve_ms, uncertain)
    VALUES (ar_operations.week_of(v_now), 180, 20, 540000, 60000, 200)
    ON CONFLICT (week) DO UPDATE SET documents = 180, reserve = 20, document_ms = 540000, reserve_ms = 60000,
      uncertain = w.uncertain + 200 - w.documents - w.reserve;
  END IF;
  v_generation := nextval('ar_operations.generations');
  UPDATE ar_operations.job SET generation = v_generation, updated_at = v_now, restore_id = v_restore_id,
    served_sequence = v_sequence, holder = pg_backend_pid(), receipt = NULL, target = NULL, charged_in = NULL;
  RETURN v_generation;
END $$;

-- Charges one attempt in full and returns its receipt. Commit before sending the request, and stop it after 30 seconds.
CREATE FUNCTION ar_operations.attempt_start(p_generation INTEGER, p_target TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  j ar_operations.job := ar_operations.lock_run(p_generation);
  t ar_operations.targets;
  v_now TIMESTAMPTZ;
  v_week DATE;
  v_reserve BOOLEAN;
  -- Random, so the receipt of an attempt that was rolled back never fits a later one.
  v_receipt TEXT := gen_random_uuid()::TEXT;
BEGIN
  PERFORM activist_radar.assert_pending_consistent();
  -- Only now, because the wait for that lock could have lasted into the next week.
  v_now := ar_operations.server_now();
  v_week := ar_operations.week_of(v_now);
  IF NOT ar_operations.is_open(j) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001',
      MESSAGE = 'Protected reads are closed or frozen, a publication is pending, or reads were restored or another publication was served during this run';
  END IF;
  IF j.receipt IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Finish the open attempt first';
  END IF;
  IF v_now < j.started_at + INTERVAL '125 milliseconds' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Attempts must be at least 125 ms apart';
  END IF;
  IF v_now + INTERVAL '30 seconds' > (v_week + 7)::TIMESTAMP AT TIME ZONE 'UTC' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This attempt could run into the next week';
  END IF;
  SELECT * INTO t FROM ar_operations.targets WHERE target = p_target;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'This target is not in the approved inventory';
  END IF;
  IF EXISTS (SELECT 1 FROM activist_radar.refresh_poison_filings WHERE accession = p_target AND skipped_at IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This filing is skipped after repeated failures';
  END IF;

  v_reserve := t.source = 'index' OR coalesce(t.last_outcome IN ('failed', 'uncertain'), FALSE);
  INSERT INTO ar_operations.weeks (week) VALUES (v_week) ON CONFLICT DO NOTHING;
  IF v_reserve THEN
    UPDATE ar_operations.weeks SET reserve = reserve + 1, reserve_ms = reserve_ms + 30000
    WHERE week = v_week AND reserve < 20 AND reserve_ms <= 60000 - 30000;
  ELSE
    UPDATE ar_operations.weeks SET documents = documents + 1, document_ms = document_ms + 30000
    WHERE week = v_week AND documents < 180 AND document_ms <= 540000 - 30000;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('The weekly budget for %s is spent', CASE WHEN v_reserve THEN 'indexes and retries' ELSE 'documents' END);
  END IF;
  UPDATE ar_operations.targets SET attempts = attempts + 1, checked_generation = NULL WHERE target = p_target;
  UPDATE ar_operations.job SET updated_at = v_now, started_at = v_now, receipt = v_receipt, target = p_target,
    charged_in = pg_current_xact_id();
  RETURN v_receipt;
END $$;

-- Records what the open attempt returned: the digest of the bytes, or null without any. Only the approved bytes, within the
-- 30 seconds, complete it. The charge never goes down. As in src/cli/refresh.ts, an outage or other bytes say nothing about the
-- filing, so it is retried for as long as that lasts. Only a failure that refresh declares permanent counts toward skipping it.
CREATE FUNCTION ar_operations.attempt_finish(p_receipt TEXT, p_sha256 TEXT, p_permanent BOOLEAN DEFAULT FALSE) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  j ar_operations.job := ar_operations.lock_job();
  t ar_operations.targets;
  v_now TIMESTAMPTZ;
  v_at TEXT;
  v_error CONSTANT TEXT := 'Refresh reported a permanent failure';
  v_outcome TEXT;
BEGIN
  IF p_permanent AND p_sha256 IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'A permanent failure has no bytes';
  END IF;
  IF (j.receipt = p_receipt AND ar_operations.is_mine(j)) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This is not the open attempt of this session';
  END IF;
  IF j.charged_in = pg_current_xact_id() THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Commit the charge before the request is sent';
  END IF;

  PERFORM activist_radar.assert_pending_consistent();
  SELECT * INTO STRICT t FROM ar_operations.targets WHERE target = j.target FOR UPDATE;
  -- Only now, because the wait for those locks could have lasted past the 30 seconds.
  v_now := ar_operations.server_now();
  v_at := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  IF v_now > j.started_at + INTERVAL '30 seconds' OR NOT ar_operations.is_open(j) THEN
    v_outcome := 'uncertain';
    PERFORM ar_operations.settle_uncertain(j);
  ELSIF p_sha256 = t.sha256 THEN
    v_outcome := 'completed';
    UPDATE ar_operations.targets SET last_outcome = v_outcome, checked_at = j.started_at, checked_generation = j.generation,
      failed_generation = NULL WHERE target = j.target;
    DELETE FROM activist_radar.refresh_poison_filings WHERE accession = j.target AND skipped_at IS NULL;
  ELSE
    v_outcome := 'failed';
    UPDATE ar_operations.targets SET last_outcome = v_outcome WHERE target = j.target;
    -- As in src/cli/refresh-state.ts: a filing is skipped after it failed permanently in three runs.
    IF p_permanent AND t.source <> 'index' AND t.failed_generation IS DISTINCT FROM j.generation THEN
      INSERT INTO activist_radar.refresh_poison_filings AS p (accession, source, failure_count, last_error, first_failed_at, last_failed_at)
      VALUES (j.target, t.source, 1, v_error, v_at, v_at)
      ON CONFLICT (accession) DO UPDATE SET failure_count = p.failure_count + 1, last_error = EXCLUDED.last_error,
        last_failed_at = EXCLUDED.last_failed_at,
        skipped_at = coalesce(p.skipped_at, CASE WHEN p.failure_count + 1 >= 3 THEN EXCLUDED.last_failed_at END);
      UPDATE ar_operations.targets SET failed_generation = j.generation WHERE target = j.target;
    END IF;
  END IF;
  UPDATE ar_operations.job SET updated_at = v_now, receipt = NULL, target = NULL, charged_in = NULL;
  RETURN v_outcome;
END $$;

CREATE FUNCTION ar_operations.end_run(j ar_operations.job, p_stage TEXT, p_release_id TEXT, p_error TEXT, p_warnings JSONB) RETURNS VOID
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_now TIMESTAMPTZ := ar_operations.server_now();
BEGIN
  INSERT INTO activist_radar.refresh_status AS s (id, status, stage, completed_at, release_id, error, warnings_json, updated_at)
  VALUES (TRUE, CASE WHEN p_error IS NULL THEN 'success' ELSE 'failed' END, p_stage,
    to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), p_release_id, p_error, p_warnings, now())
  ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, stage = EXCLUDED.stage, completed_at = EXCLUDED.completed_at,
    release_id = EXCLUDED.release_id, error = EXCLUDED.error, warnings_json = EXCLUDED.warnings_json, updated_at = EXCLUDED.updated_at;
  UPDATE ar_operations.job SET updated_at = v_now, holder = NULL, receipt = NULL, target = NULL, charged_in = NULL;
END $$;

-- Reports a healthy run without a change. The database decides: every target completed in this run, except skipped ones,
-- which become warnings, and the served release is the committed one, the same publication as when the run began, not denied,
-- with reads open and nothing pending or frozen. It does not check that a guest login or server is set up to read it.
CREATE FUNCTION ar_operations.run_succeed(p_generation INTEGER) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  j ar_operations.job := ar_operations.lock_run(p_generation);
  v_release_id TEXT;
  v_skipped JSONB;
BEGIN
  PERFORM activist_radar.assert_pending_consistent();
  SELECT s.current_release_id INTO v_release_id FROM activist_radar.served_pointer s
  JOIN activist_radar.committed_pointer p ON p.current_release_id = s.current_release_id
  WHERE ar_operations.is_open(j)
    AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id = s.current_release_id);
  SELECT jsonb_agg('Skipped after repeated failures: ' || accession ORDER BY accession) INTO v_skipped
  FROM activist_radar.refresh_poison_filings WHERE skipped_at IS NOT NULL;
  IF v_release_id IS NULL OR j.receipt IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM ar_operations.targets WHERE checked_generation = j.generation)
    OR EXISTS (SELECT 1 FROM ar_operations.targets t WHERE t.checked_generation IS DISTINCT FROM j.generation
      AND NOT EXISTS (SELECT 1 FROM activist_radar.refresh_poison_filings p WHERE p.accession = t.target AND p.skipped_at IS NOT NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The database has no evidence that this run succeeded';
  END IF;
  PERFORM ar_operations.end_run(j, 'complete', v_release_id, NULL, v_skipped);
END $$;

-- A run may always report that it failed, also while publication is closed or frozen.
CREATE FUNCTION ar_operations.run_fail(p_generation INTEGER, p_stage TEXT, p_error TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE j ar_operations.job := ar_operations.lock_run(p_generation);
BEGIN
  IF (p_stage IN ('config', 'lock', '13d', 'form4', '13f', 'extract', 'build', 'status', 'checkpoint')
    AND length(trim(p_error)) > 0 AND length(p_error) <= 500) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'A failure needs a known stage and an error of at most 500 characters';
  END IF;
  PERFORM ar_operations.settle_uncertain(j);
  PERFORM ar_operations.end_run(j, p_stage, NULL, p_error, NULL);
END $$;

-- ---------------------------------------------------------------------------
-- Cleanup
-- ---------------------------------------------------------------------------

-- Locks what release_ref reads, until the transaction ends. A row lock needs the right to update, so this belongs to the owner of
-- the tables, and cleanup itself can still change nothing. The release comes first: its lock also keeps a new checkpoint out.
CREATE FUNCTION ar_operations.lock_content(p_release_id TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'ar_cleanup' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'permission denied: this routine belongs to another job';
  END IF;
  PERFORM 1 FROM activist_radar.releases WHERE release_id = p_release_id FOR UPDATE;
  PERFORM 1 FROM activist_radar.release_checkpoints WHERE release_id = p_release_id FOR UPDATE;
END $$;

-- Removes one listed release with its rows and checkpoint, and returns false when it was already removed. Its ID, denials,
-- reservations, notices and journal stay. Age is never a reason.
CREATE FUNCTION ar_operations.release_prune(p_release_id TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d ar_operations.disposable;
  v_reason TEXT;
BEGIN
  PERFORM ar_operations.assert_job('ar_cleanup');
  -- Also locks the control row until this commits, as every denial, proposal and journaled step does.
  PERFORM activist_radar.assert_pending_consistent();
  SELECT * INTO d FROM ar_operations.disposable WHERE release_id = p_release_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'This release is not listed for removal';
  END IF;
  IF d.pruned_at IS NOT NULL THEN RETURN FALSE; END IF;
  -- Before the comparison below, so what it compares is what gets deleted. Locks go from control to listing to content.
  PERFORM ar_operations.lock_content(p_release_id);

  v_reason := CASE
    WHEN NOT EXISTS (SELECT 1 FROM activist_radar.publication_control WHERE mode = 'served' AND frozen_reason IS NULL AND restore_id IS NOT NULL)
      THEN 'protected reads are closed or frozen'
    WHEN EXISTS (SELECT 1 FROM activist_radar.publication_slot) THEN 'a publication is pending'
    -- So a restore, a denial or an abandoned publication stops cleanup until the next one is confirmed or rejected.
    WHEN (SELECT kind IN ('confirm', 'reject') AND NOT superseded FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1) IS NOT TRUE
      THEN 'the last journaled step is not a confirmation or a rejection'
    WHEN d.hold IS NOT NULL THEN 'it is on hold'
    WHEN EXISTS (SELECT 1 FROM activist_radar.protected_releases WHERE release_id = p_release_id) THEN 'it is current or previous'
    WHEN EXISTS (SELECT 1 FROM activist_radar.release_denials WHERE release_id = p_release_id) THEN 'it is denied'
    WHEN EXISTS (SELECT 1 FROM activist_radar.refresh_status WHERE release_id = p_release_id) THEN 'the last run refers to it'
    WHEN NOT EXISTS (SELECT 1 FROM activist_radar.release_allows WHERE release_id = p_release_id)
      AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_reservations WHERE state = 'rejected' AND intent_text::JSONB #>> '{target,releaseId}' = p_release_id)
      THEN 'it was never confirmed or rejected'
    WHEN activist_radar.release_ref(p_release_id) IS DISTINCT FROM d.ref THEN 'it is not the content that was listed'
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('Release %s must stay: %s', p_release_id, v_reason);
  END IF;
  DELETE FROM activist_radar.releases WHERE release_id = p_release_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = format('Release %s could not be removed', p_release_id);
  END IF;
  UPDATE ar_operations.disposable SET pruned_at = ar_operations.server_now() WHERE release_id = p_release_id;
  RETURN TRUE;
END $$;

-- ---------------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------------

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ar_operations FROM PUBLIC;

GRANT USAGE ON SCHEMA ar_operations TO ar_refresh, ar_cleanup, ar_refresh_routines, ar_cleanup_routines;
GRANT USAGE ON SCHEMA activist_radar TO ar_refresh_routines, ar_cleanup_routines;
GRANT EXECUTE ON FUNCTION ar_operations.run_begin(TEXT), ar_operations.attempt_start(INTEGER, TEXT), ar_operations.attempt_finish(TEXT, TEXT, BOOLEAN),
  ar_operations.run_succeed(INTEGER), ar_operations.run_fail(INTEGER, TEXT, TEXT) TO ar_refresh;
GRANT EXECUTE ON FUNCTION ar_operations.release_prune(TEXT) TO ar_cleanup;

GRANT EXECUTE ON FUNCTION ar_operations.lock_content(TEXT) TO ar_cleanup_routines;
GRANT EXECUTE ON FUNCTION ar_operations.server_now(), ar_operations.assert_job(TEXT) TO ar_refresh_routines, ar_cleanup_routines;
GRANT EXECUTE ON FUNCTION ar_operations.week_of(TIMESTAMPTZ), ar_operations.lock_job(), ar_operations.lock_run(INTEGER),
  ar_operations.is_mine(ar_operations.job), ar_operations.is_open(ar_operations.job), ar_operations.settle_uncertain(ar_operations.job),
  ar_operations.end_run(ar_operations.job, TEXT, TEXT, TEXT, JSONB) TO ar_refresh_routines;

GRANT SELECT ON ar_operations.job, ar_operations.targets, ar_operations.weeks TO ar_refresh_routines;
GRANT EXECUTE ON FUNCTION activist_radar.assert_pending_consistent() TO ar_refresh_routines;
GRANT USAGE ON SEQUENCE ar_operations.generations TO ar_refresh_routines;
GRANT INSERT ON ar_operations.weeks TO ar_refresh_routines;
GRANT UPDATE ON ar_operations.weeks TO ar_refresh_routines;
GRANT UPDATE (attempts, last_outcome, checked_at, checked_generation, failed_generation) ON ar_operations.targets TO ar_refresh_routines;
GRANT UPDATE (restore_id, generation, served_sequence, updated_at, holder, started_at, receipt, target, charged_in) ON ar_operations.job TO ar_refresh_routines;
GRANT SELECT (mode, frozen_reason, restore_id) ON activist_radar.publication_control TO ar_refresh_routines;
GRANT SELECT (id) ON activist_radar.publication_slot TO ar_refresh_routines;
GRANT SELECT (current_release_id, sequence) ON activist_radar.served_pointer TO ar_refresh_routines;
GRANT SELECT (current_release_id) ON activist_radar.committed_pointer TO ar_refresh_routines;
GRANT SELECT (release_id) ON activist_radar.release_denials TO ar_refresh_routines;
GRANT SELECT, INSERT, UPDATE ON activist_radar.refresh_status TO ar_refresh_routines;
GRANT SELECT, INSERT, UPDATE, DELETE ON activist_radar.refresh_poison_filings TO ar_refresh_routines;

GRANT SELECT, UPDATE (pruned_at) ON ar_operations.disposable TO ar_cleanup_routines;
GRANT EXECUTE ON FUNCTION activist_radar.assert_pending_consistent(), activist_radar.release_ref(TEXT) TO ar_cleanup_routines;
GRANT SELECT (mode, frozen_reason, restore_id) ON activist_radar.publication_control TO ar_cleanup_routines;
GRANT SELECT (generation, kind, superseded) ON activist_radar.publication_markers TO ar_cleanup_routines;
GRANT SELECT (state, intent_text) ON activist_radar.publication_reservations TO ar_cleanup_routines;
GRANT SELECT (release_id) ON activist_radar.release_denials, activist_radar.release_allows, activist_radar.refresh_status TO ar_cleanup_routines;
GRANT SELECT ON activist_radar.protected_releases TO ar_cleanup_routines;
GRANT SELECT (current_release_id, previous_release_id) ON activist_radar.release_pointer, activist_radar.committed_pointer, activist_radar.served_pointer TO ar_cleanup_routines;
GRANT SELECT (intent_text) ON activist_radar.publication_slot TO ar_cleanup_routines;
GRANT SELECT (release_id), DELETE ON activist_radar.releases TO ar_cleanup_routines;

DO $$
DECLARE v_table TEXT; v_roles TEXT;
BEGIN
  FOR v_table, v_roles IN VALUES
    ('publication_control', 'ar_refresh_routines, ar_cleanup_routines'),
    ('publication_slot', 'ar_refresh_routines, ar_cleanup_routines'),
    ('served_pointer', 'ar_refresh_routines, ar_cleanup_routines'),
    ('committed_pointer', 'ar_refresh_routines, ar_cleanup_routines'),
    ('release_pointer', 'ar_cleanup_routines'),
    ('release_denials', 'ar_refresh_routines, ar_cleanup_routines'),
    ('refresh_status', 'ar_cleanup_routines'),
    ('publication_markers', 'ar_cleanup_routines'),
    ('publication_reservations', 'ar_cleanup_routines'),
    ('release_allows', 'ar_cleanup_routines'),
    ('releases', 'ar_cleanup_routines') LOOP
    EXECUTE format('CREATE POLICY operations_read ON activist_radar.%I FOR SELECT TO %s USING (TRUE)', v_table, v_roles);
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['refresh_status', 'refresh_poison_filings'] LOOP
    EXECUTE format('CREATE POLICY operations_write ON activist_radar.%I TO ar_refresh_routines USING (TRUE)', v_table);
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['job', 'targets', 'weeks', 'disposable'] LOOP
    EXECUTE format('ALTER TABLE ar_operations.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('CREATE POLICY operations ON ar_operations.%I TO %s USING (TRUE)', v_table,
      CASE v_table WHEN 'disposable' THEN 'ar_cleanup_routines' ELSE 'ar_refresh_routines' END);
  END LOOP;
END $$;
-- The delete also has to pass these on its own, whatever the routine decided.
CREATE POLICY operations_delete ON activist_radar.releases FOR DELETE TO ar_cleanup_routines
  USING (release_id IN (SELECT release_id FROM ar_operations.disposable WHERE hold IS NULL AND pruned_at IS NULL)
    AND release_id NOT IN (SELECT release_id FROM activist_radar.protected_releases));

DO $$
DECLARE v_routine REGPROCEDURE;
BEGIN
  FOR v_routine IN SELECT oid FROM pg_proc WHERE pronamespace = 'ar_operations'::REGNAMESPACE AND prosecdef LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %s', v_routine,
      CASE v_routine WHEN 'ar_operations.release_prune(TEXT)'::REGPROCEDURE THEN 'ar_cleanup_routines'
        WHEN 'ar_operations.lock_content(TEXT)'::REGPROCEDURE THEN 'ar_owner' ELSE 'ar_refresh_routines' END);
  END LOOP;
END $$;
COMMIT;

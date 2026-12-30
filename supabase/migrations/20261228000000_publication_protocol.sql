-- Two-pointer publication: `committed_pointer` is the builder's committed pair, `served_pointer` is what guests see.
-- Until a baseline is admitted (`publication_control.mode = 'legacy'`) nothing changes for existing writers and readers: the
-- committed pair stays in `release_pointer`. Admission empties that table for good, so an app version from before this
-- migration, which knows no other pointer, can neither show a private or withdrawn release nor publish.
-- After that, guests also need an open restore gate. Only a transaction that claims the journaled reservation can move the
-- committed pair, and only a journaled confirmation can move the served pair.
-- Every statement is repeatable: the PGlite loader runs all migrations again when the schema marker changes.
--
-- Error codes: AR001 blocked, AR002 policy, AR003 conflict (caller freezes writes), AR004 invalid, AR005 unsafe release,
-- AR006 altered: a private candidate is not what was committed, so it can only be rejected.

-- Nothing below may run without the two roles it names: the site would lose its reader, or refresh its writer.
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('activist_radar_reader', 'activist_radar_writer')) < 2 THEN
    RAISE EXCEPTION 'activist_radar_reader or activist_radar_writer is missing. Apply 20261224000000_site_access.sql first.';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS activist_radar.publication_control (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  mode TEXT NOT NULL DEFAULT 'legacy' CHECK (mode IN ('legacy', 'served')),
  environment TEXT,
  -- Highest sequence ever reserved. It never goes down, so a burned sequence cannot come back.
  sequence_floor INTEGER NOT NULL DEFAULT 0 CHECK (sequence_floor >= 0),
  frozen_reason TEXT,
  -- The restore gate. Guests must present this ID, which `publication_open_reads` sets after a verified restore.
  restore_id TEXT,
  CHECK (mode = 'legacy' OR environment IS NOT NULL)
);
INSERT INTO activist_radar.publication_control (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

-- Keeps admission one-way. Without this, a deleted row would come back as 'legacy' the next time migrations run.
CREATE OR REPLACE FUNCTION activist_radar.guard_publication_control() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR NEW.sequence_floor < OLD.sequence_floor
    OR (OLD.mode = 'served' AND (NEW.mode <> 'served' OR NEW.environment IS DISTINCT FROM OLD.environment)) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Protected publication cannot be turned off or rewound';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER guard_publication_control
  BEFORE UPDATE OR DELETE ON activist_radar.publication_control
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_publication_control();
CREATE OR REPLACE TRIGGER guard_publication_control_truncate
  BEFORE TRUNCATE ON activist_radar.publication_control
  FOR EACH STATEMENT EXECUTE FUNCTION activist_radar.guard_publication_control();

-- The committed pair once a baseline is admitted. Empty before that.
CREATE TABLE IF NOT EXISTS activist_radar.committed_pointer (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  current_release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id),
  previous_release_id TEXT REFERENCES activist_radar.releases(release_id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The foreign keys also stop any pruner from deleting a release that guests can still read.
CREATE TABLE IF NOT EXISTS activist_radar.served_pointer (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  current_release_id TEXT NOT NULL REFERENCES activist_radar.releases(release_id),
  previous_release_id TEXT REFERENCES activist_radar.releases(release_id),
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  -- Journal generation that confirmed this pair.
  generation INTEGER NOT NULL CHECK (generation > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The one publication in progress. It outlives runners and lock sessions, and is never cleared by age.
CREATE TABLE IF NOT EXISTS activist_radar.publication_slot (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  intent_text TEXT NOT NULL,
  intent_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'reserved', 'committed')),
  sequence INTEGER,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  committed_at TIMESTAMPTZ,
  -- Set before the `abandon` marker is journaled. From then on this reservation can only be abandoned.
  abandoning BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK ((state = 'proposed') = (sequence IS NULL)),
  CHECK (state = 'reserved' OR NOT abandoning)
);
-- Every row of a published candidate as its own transaction committed it. Nothing else can be approved. See `release_rows_sha256`.
ALTER TABLE activist_radar.publication_slot ADD COLUMN IF NOT EXISTS rows_sha256 TEXT;

-- History below has no foreign key to `releases`, so pruning a release cannot erase it.
CREATE TABLE IF NOT EXISTS activist_radar.publication_reservations (
  sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
  intent_text TEXT NOT NULL,
  intent_sha256 TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'confirmed', 'rejected', 'abandoned'))
);

CREATE TABLE IF NOT EXISTS activist_radar.publication_outbox (
  sequence INTEGER PRIMARY KEY REFERENCES activist_radar.publication_reservations(sequence),
  operation TEXT NOT NULL CHECK (operation IN ('publish', 'rollback')),
  prior_release_id TEXT NOT NULL,
  new_release_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ineligible' CHECK (state IN ('ineligible', 'eligible', 'rejected')),
  ready_at TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((state = 'eligible') = (ready_at IS NOT NULL))
);

-- What was approved, and when. `rows_sha256` covers every row the release had then: see `release_rows_sha256`.
CREATE TABLE IF NOT EXISTS activist_radar.release_allows (
  release_id TEXT PRIMARY KEY,
  manifest_sha256 TEXT NOT NULL,
  checkpoint_sha256 TEXT,
  rows_sha256 TEXT NOT NULL,
  generation INTEGER NOT NULL
);

-- `generation` stays null until the denial is journaled. The denial itself takes effect at once.
CREATE TABLE IF NOT EXISTS activist_radar.release_denials (
  release_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL UNIQUE CHECK (revision > 0),
  reason TEXT NOT NULL,
  denied_at TEXT NOT NULL,
  generation INTEGER
);

-- Journal markers this database has applied, with the receipt each one returned.
CREATE TABLE IF NOT EXISTS activist_radar.publication_markers (
  generation INTEGER PRIMARY KEY CHECK (generation > 0),
  kind TEXT NOT NULL CHECK (kind IN ('baseline', 'policy', 'restore', 'reserve', 'confirm', 'reject', 'abandon')),
  sequence INTEGER,
  marker_text TEXT NOT NULL,
  marker_sha256 TEXT NOT NULL UNIQUE,
  receipt_text TEXT NOT NULL,
  -- A confirmation that a later denial overtook before it was applied. It served and released nothing.
  superseded BOOLEAN NOT NULL DEFAULT FALSE,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The reservations and the outbox need none of their own: the key on `sequence` already leads to their last rows.
CREATE INDEX IF NOT EXISTS idx_publication_markers_sequence_kind ON activist_radar.publication_markers (sequence, kind) WHERE sequence IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Digests
-- ---------------------------------------------------------------------------

-- Same text as `canonicalJson` in src/shared/hash.ts for strings, booleans, nulls and integers.
CREATE OR REPLACE FUNCTION activist_radar.canonical_json(value JSONB) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  RETURN CASE jsonb_typeof(value)
    WHEN 'object' THEN (
      SELECT '{' || coalesce(string_agg(
        to_json(key)::TEXT || ':' || CASE WHEN jsonb_typeof(item) IN ('object', 'array')
          THEN activist_radar.canonical_json(item) ELSE item::TEXT END,
        ',' ORDER BY key COLLATE "C"), '') || '}'
      FROM jsonb_each(value) AS entry(key, item))
    WHEN 'array' THEN (
      SELECT '[' || coalesce(string_agg(
        CASE WHEN jsonb_typeof(item) IN ('object', 'array')
          THEN activist_radar.canonical_json(item) ELSE item::TEXT END,
        ',' ORDER BY position), '') || ']'
      FROM jsonb_array_elements(value) WITH ORDINALITY AS entry(item, position))
    ELSE value::TEXT
  END;
END $$;

CREATE OR REPLACE FUNCTION activist_radar.sha256_text(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT encode(sha256(convert_to(value, 'UTF8')), 'hex') $$;

-- {releaseId, manifestSha256, checkpointSha256} as the database holds them now; null when the release is absent.
CREATE OR REPLACE FUNCTION activist_radar.release_ref(p_release_id TEXT) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'releaseId', r.release_id,
    'manifestSha256', activist_radar.sha256_text(activist_radar.canonical_json(r.manifest_json)),
    'checkpointSha256', activist_radar.sha256_text(activist_radar.canonical_json(k.checkpoint_json)))
  FROM activist_radar.releases r
  LEFT JOIN activist_radar.release_checkpoints k ON k.release_id = r.release_id
  WHERE r.release_id = p_release_id AND r.manifest_json ->> 'releaseId' = r.release_id
$$;

-- One digest over every row of a release, equal in every database that holds the same rows. Null when there are none.
-- The tables come from the schema: `releases` and whatever is deleted with it. Left out are times the database stamps itself
-- (TIMESTAMPTZ with a default) and columns that are null, so adding an empty column later keeps every approval valid.
-- Rows are sorted by their own hashes, because the order of a key depends on the collation of the database.
CREATE OR REPLACE FUNCTION activist_radar.release_rows_sha256(p_release_id TEXT) RETURNS TEXT
LANGUAGE plpgsql STABLE SET search_path = '' SET extra_float_digits = 1 AS $$
DECLARE
  t RECORD;
  v_table TEXT;
  v_all TEXT := '';
BEGIN
  FOR t IN
    SELECT c.oid::REGCLASS AS name, c.relname, (
      SELECT string_agg(format('coalesce(%L || to_json(%I)::TEXT, '''')', ',' || a.attname || '=', a.attname), ' || ' ORDER BY a.attname)
      FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND NOT (a.atttypid = 'TIMESTAMPTZ'::REGTYPE AND a.atthasdef)) AS row_text
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'activist_radar.releases'::REGCLASS OR c.oid IN (SELECT conrelid FROM pg_catalog.pg_constraint
      WHERE contype = 'f' AND confdeltype = 'c' AND confrelid = 'activist_radar.releases'::REGCLASS)
    ORDER BY c.relname
  LOOP
    EXECUTE format('SELECT encode(sha256(string_agg(h, '''' ORDER BY h)), ''hex'')
      FROM (SELECT sha256(convert_to(%s, ''UTF8'')) AS h FROM %s WHERE release_id = $1) r', t.row_text, t.name) INTO v_table USING p_release_id;
    v_all := v_all || coalesce(t.relname || ':' || v_table || ';', '');
  END LOOP;
  RETURN activist_radar.sha256_text(nullif(v_all, ''));
END $$;

CREATE OR REPLACE FUNCTION activist_radar.policy_revision() RETURNS INTEGER
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(max(revision), 0) FROM activist_radar.release_denials
$$;

-- Only one of the two tables ever has a row.
CREATE OR REPLACE FUNCTION activist_radar.committed_pair() RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('currentReleaseId', current_release_id, 'previousReleaseId', previous_release_id)
  FROM (SELECT current_release_id, previous_release_id FROM activist_radar.committed_pointer
    UNION ALL SELECT current_release_id, previous_release_id FROM activist_radar.release_pointer) p
$$;

CREATE OR REPLACE FUNCTION activist_radar.served_pair() RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('currentReleaseId', current_release_id, 'previousReleaseId', previous_release_id,
    'sequence', sequence, 'generation', generation)
  FROM activist_radar.served_pointer WHERE id
$$;

-- What an intent must have been based on. Null before a baseline is admitted. A withdrawn release that could not be rebuilt has
-- no manifest here, so it is named by its approval. Any other release without one is then found damaged.
CREATE OR REPLACE FUNCTION activist_radar.publication_base() RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'committed', activist_radar.committed_pair(),
    'served', activist_radar.served_pair(),
    'current', coalesce(activist_radar.release_ref(s.current_release_id), (SELECT jsonb_build_object('releaseId', a.release_id,
      'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256) FROM activist_radar.release_allows a WHERE a.release_id = s.current_release_id)))
  FROM activist_radar.served_pointer s WHERE s.id
$$;

-- The committed pair that an intent leads to.
CREATE OR REPLACE FUNCTION activist_radar.intent_pair(p_intent JSONB) RETURNS JSONB
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('currentReleaseId', p_intent #>> '{target,releaseId}', 'previousReleaseId',
    CASE WHEN p_intent ->> 'operation' = 'publish' THEN p_intent #>> '{base,committed,currentReleaseId}' END)
$$;

-- Canonical control state as of the last marker. It leaves out the open slot, denials not yet journaled, and
-- marker digests and receipts, which cannot be part of the digest that a marker itself carries. A settled reservation keeps
-- only the digest of its intent: the entry that reserved it has the text, and every later entry would repeat it.
CREATE OR REPLACE FUNCTION activist_radar.publication_export() RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT activist_radar.canonical_json(jsonb_build_object(
    'schemaVersion', 1,
    'mode', c.mode,
    'environment', c.environment,
    'sequenceFloor', c.sequence_floor,
    'generation', (SELECT coalesce(max(generation), 0) FROM activist_radar.publication_markers),
    'served', activist_radar.served_pair(),
    'superseded', (SELECT coalesce(jsonb_agg(generation ORDER BY generation), '[]') FROM activist_radar.publication_markers WHERE superseded),
    'allows', (SELECT coalesce(jsonb_agg(jsonb_build_object('releaseId', release_id, 'manifestSha256', manifest_sha256,
        'checkpointSha256', checkpoint_sha256, 'rowsSha256', rows_sha256, 'generation', generation) ORDER BY release_id COLLATE "C"), '[]')
      FROM activist_radar.release_allows),
    'denials', (SELECT coalesce(jsonb_agg(jsonb_build_object('releaseId', release_id, 'revision', revision, 'reason', reason,
        'deniedAt', denied_at, 'generation', generation) ORDER BY revision), '[]')
      FROM activist_radar.release_denials WHERE generation IS NOT NULL),
    'reservations', (SELECT coalesce(jsonb_agg(jsonb_build_object('sequence', sequence,
        'intent', CASE WHEN state = 'reserved' THEN intent_text END, 'intentSha256', intent_sha256, 'state', state) ORDER BY sequence), '[]')
      FROM activist_radar.publication_reservations),
    'outbox', (SELECT coalesce(jsonb_agg(jsonb_build_object('sequence', sequence, 'operation', operation,
        'priorReleaseId', prior_release_id, 'newReleaseId', new_release_id, 'state', state, 'readyAt', ready_at) ORDER BY sequence), '[]')
      FROM activist_radar.publication_outbox WHERE state <> 'ineligible')))
  FROM activist_radar.publication_control c WHERE c.id
$$;

-- ---------------------------------------------------------------------------
-- Policy and safety
-- ---------------------------------------------------------------------------

-- Needs no publication lock and works while frozen or pending: a denial preempts everything. There is no way back:
-- reinstating a denied release needs the reviewer decisions of a later milestone.
CREATE OR REPLACE FUNCTION activist_radar.publication_deny(p_release_id TEXT, p_reason TEXT) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_revision INTEGER;
BEGIN
  IF (length(p_release_id) > 0 AND length(trim(p_reason)) > 0) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'A denial needs a release ID and a reason';
  END IF;
  PERFORM 1 FROM activist_radar.publication_control WHERE id FOR UPDATE;
  SELECT revision INTO v_revision FROM activist_radar.release_denials WHERE release_id = p_release_id;
  IF v_revision IS NULL THEN
    INSERT INTO activist_radar.release_denials (release_id, revision, reason, denied_at)
    VALUES (p_release_id, activist_radar.policy_revision() + 1, p_reason,
      to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    RETURNING revision INTO v_revision;
  END IF;
  RETURN v_revision;
END $$;

-- Restores denials that a signed control export has and this database lost, before anything else trusts the database.
-- They count as not yet journaled until their own marker is replayed. Denials made here meanwhile move above them, and one
-- for the same release takes the signed revision, reason and time. A row that was already journaled is never rewritten: if it
-- differs, the export check that follows closes reads and freezes.
CREATE OR REPLACE FUNCTION activist_radar.publication_import_denials(p_export TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_denials JSONB := p_export::JSONB -> 'denials';
  v_offset INTEGER;
BEGIN
  PERFORM 1 FROM activist_radar.publication_control WHERE id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_denials) d WHERE NOT EXISTS (SELECT 1 FROM activist_radar.release_denials r
    WHERE r.release_id = d ->> 'releaseId' AND r.revision = (d ->> 'revision')::INTEGER
      AND r.reason = d ->> 'reason' AND r.denied_at = d ->> 'deniedAt')) THEN
    RETURN;
  END IF;
  SELECT greatest(activist_radar.policy_revision(), max((d ->> 'revision')::INTEGER)) INTO v_offset FROM jsonb_array_elements(v_denials) d;
  UPDATE activist_radar.release_denials SET revision = revision + v_offset WHERE generation IS NULL;
  DELETE FROM activist_radar.release_denials WHERE generation IS NULL
    AND release_id IN (SELECT d ->> 'releaseId' FROM jsonb_array_elements(v_denials) d);
  INSERT INTO activist_radar.release_denials (release_id, revision, reason, denied_at)
  SELECT d ->> 'releaseId', (d ->> 'revision')::INTEGER, d ->> 'reason', d ->> 'deniedAt' FROM jsonb_array_elements(v_denials) d
  ON CONFLICT (release_id) DO NOTHING;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The journaled denials contradict this database';
END $$;

-- Keeps the first reason. Clearing it is a manual decision after investigation.
CREATE OR REPLACE FUNCTION activist_radar.publication_freeze(p_reason TEXT) RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE activist_radar.publication_control SET frozen_reason = coalesce(frozen_reason, p_reason) WHERE id
$$;

-- Whether an approved release is still exactly what was approved: manifest, checkpoint and every row. Null without an approval.
CREATE OR REPLACE FUNCTION activist_radar.release_intact(p_release_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT activist_radar.release_ref(a.release_id) IS NOT DISTINCT FROM jsonb_build_object('releaseId', a.release_id,
      'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256)
    AND a.rows_sha256 IS NOT DISTINCT FROM activist_radar.release_rows_sha256(a.release_id)
  FROM activist_radar.release_allows a WHERE a.release_id = p_release_id
$$;

-- Raises unless the release still matches the digests in `p_ref` and, once approved, all of its approval.
CREATE OR REPLACE FUNCTION activist_radar.assert_release_intact(p_ref JSONB) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Like `release_intact`, but with the references read once.
  IF activist_radar.release_ref(p_ref ->> 'releaseId') IS DISTINCT FROM p_ref OR EXISTS (
    SELECT 1 FROM activist_radar.release_allows a WHERE a.release_id = p_ref ->> 'releaseId'
      AND (a.manifest_sha256 IS DISTINCT FROM p_ref ->> 'manifestSha256' OR a.checkpoint_sha256 IS DISTINCT FROM p_ref ->> 'checkpointSha256'
        OR a.rows_sha256 IS DISTINCT FROM activist_radar.release_rows_sha256(a.release_id))) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR005', DETAIL = p_ref ->> 'releaseId',
      MESSAGE = format('Release %s no longer matches its verified manifest, checkpoint and rows', p_ref ->> 'releaseId');
  END IF;
END $$;

-- The same for the release that a publication displaces. A denied one is never shown again, so its damage must not stop the
-- release that replaces it.
CREATE OR REPLACE FUNCTION activist_radar.assert_outgoing_intact(p_ref JSONB) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM activist_radar.release_denials WHERE release_id = p_ref ->> 'releaseId') THEN
    PERFORM activist_radar.assert_release_intact(p_ref);
  END IF;
END $$;

-- The export leaves out the slot, the committed pair and the ineligible outbox. This checks that they still agree with
-- the outstanding reservation, or that nothing is outstanding.
CREATE OR REPLACE FUNCTION activist_radar.assert_pending_consistent() RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c activist_radar.publication_control;
  s activist_radar.publication_slot;
  i JSONB;
  v_committed JSONB := activist_radar.committed_pair();
  v_served JSONB := activist_radar.served_pair();
  v_ok BOOLEAN;
BEGIN
  SELECT * INTO c FROM activist_radar.publication_control WHERE id FOR UPDATE;
  IF c.mode = 'legacy' THEN RETURN; END IF;
  SELECT * INTO s FROM activist_radar.publication_slot WHERE id;
  i := s.intent_text::JSONB;
  v_ok := c.sequence_floor = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_reservations)
    AND (SELECT count(*) FROM activist_radar.publication_reservations WHERE state = 'reserved') = CASE WHEN s.sequence IS NULL THEN 0 ELSE 1 END
    AND (SELECT count(*) FROM activist_radar.publication_outbox WHERE state = 'ineligible') = CASE WHEN s.state = 'committed' THEN 1 ELSE 0 END
    AND CASE WHEN s.sequence IS NULL THEN
      v_committed ->> 'currentReleaseId' = v_served ->> 'currentReleaseId'
      -- A baseline may leave out a prior release that could not be verified.
      AND coalesce(v_served ->> 'previousReleaseId' = v_committed ->> 'previousReleaseId', v_served ->> 'previousReleaseId' IS NULL)
    ELSE
      v_served = i #> '{base,served}'
      AND v_committed = CASE WHEN s.state = 'committed' THEN activist_radar.intent_pair(i) ELSE i #> '{base,committed}' END
      AND EXISTS (SELECT 1 FROM activist_radar.publication_reservations r WHERE r.sequence = s.sequence AND r.state = 'reserved'
        AND r.intent_text = s.intent_text AND r.intent_sha256 = s.intent_sha256)
      AND (s.state = 'reserved' OR EXISTS (SELECT 1 FROM activist_radar.publication_outbox o WHERE o.sequence = s.sequence AND o.state = 'ineligible'
        AND o.operation = i ->> 'operation' AND o.prior_release_id = i #>> '{base,committed,currentReleaseId}'
        AND o.new_release_id = i #>> '{target,releaseId}'))
    END;
  IF v_ok IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The pending publication, committed pair and ledger do not agree';
  END IF;
END $$;

-- An intent may proceed only under the policy it was proposed with, and never toward a denied release.
CREATE OR REPLACE FUNCTION activist_radar.assert_intent_permitted(p_intent JSONB, p_check_expiry BOOLEAN) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (p_intent ->> 'policyRevision')::INTEGER IS DISTINCT FROM activist_radar.policy_revision()
    OR EXISTS (SELECT 1 FROM activist_radar.release_denials WHERE release_id = p_intent #>> '{target,releaseId}') THEN
    RAISE EXCEPTION USING ERRCODE = 'AR002', MESSAGE = 'Release policy changed after this publication was proposed';
  END IF;
  IF p_check_expiry AND ((p_intent ->> 'expiresAt')::TIMESTAMPTZ > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The publication intent has expired';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Propose
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION activist_radar.publication_propose(p_intent TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  i JSONB := p_intent::JSONB;
  t JSONB := i -> 'target';
  c activist_radar.publication_control;
  v_base JSONB;
  v_sha TEXT := activist_radar.sha256_text(p_intent);
BEGIN
  SELECT * INTO c FROM activist_radar.publication_control WHERE id FOR UPDATE;
  IF c.mode IS DISTINCT FROM 'served' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'No verified baseline has been admitted';
  END IF;
  IF c.frozen_reason IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Publication writes are frozen: ' || c.frozen_reason;
  END IF;
  IF c.restore_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Protected reads are closed until a verified restore opens them';
  END IF;
  IF c.sequence_floor = 2147483647 THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'No publication sequences are left';
  END IF;
  IF EXISTS (SELECT 1 FROM activist_radar.publication_slot) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Another publication is pending';
  END IF;
  IF EXISTS (SELECT 1 FROM activist_radar.publication_reservations WHERE intent_sha256 = v_sha)
    OR EXISTS (SELECT 1 FROM activist_radar.publication_markers WHERE kind = 'abandon' AND marker_text::JSONB ->> 'intentSha256' = v_sha) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'This publication intent was already used';
  END IF;

  -- Rebuilding the whole intent from live state checks every base value and rejects unknown or missing fields.
  v_base := activist_radar.publication_base();
  IF activist_radar.canonical_json(i) IS DISTINCT FROM p_intent OR i IS DISTINCT FROM jsonb_build_object(
    'version', 1,
    'environment', c.environment,
    'workflowRun', i ->> 'workflowRun',
    'nonce', i ->> 'nonce',
    'expiresAt', i ->> 'expiresAt',
    'operation', i ->> 'operation',
    'target', jsonb_build_object('releaseId', t ->> 'releaseId', 'manifestSha256', t ->> 'manifestSha256',
      'checkpointSha256', t ->> 'checkpointSha256'),
    'base', v_base,
    'policyRevision', activist_radar.policy_revision())
    OR (i ->> 'nonce' ~ '^[0-9a-f]{32}$' AND length(i ->> 'workflowRun') > 0
      AND t ->> 'releaseId' ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' AND t ->> 'manifestSha256' ~ '^[0-9a-f]{64}$'
      AND coalesce(t ->> 'checkpointSha256', repeat('0', 64)) ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'The publication intent does not match the live committed, served or policy state';
  END IF;
  PERFORM activist_radar.assert_intent_permitted(i, TRUE);

  -- The outgoing release must still be the one that was verified when it was confirmed.
  PERFORM activist_radar.assert_outgoing_intact(jsonb_build_object('releaseId', a.release_id,
      'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256))
  FROM activist_radar.release_allows a WHERE a.release_id = v_base #>> '{current,releaseId}';

  IF i ->> 'operation' = 'publish' THEN
    IF EXISTS (SELECT 1 FROM activist_radar.releases WHERE release_id = t ->> 'releaseId')
      OR EXISTS (SELECT 1 FROM activist_radar.release_reservations WHERE release_id = t ->> 'releaseId') THEN
      RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'The candidate release ID was already used';
    END IF;
  ELSIF i ->> 'operation' = 'rollback' THEN
    IF (t ->> 'releaseId' = v_base #>> '{committed,previousReleaseId}'
      AND t ->> 'releaseId' = v_base #>> '{served,previousReleaseId}'
      AND EXISTS (SELECT 1 FROM activist_radar.release_allows a WHERE a.release_id = t ->> 'releaseId'
        AND a.manifest_sha256 = t ->> 'manifestSha256'
        AND a.checkpoint_sha256 IS NOT DISTINCT FROM t ->> 'checkpointSha256')) IS NOT TRUE THEN
      RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'Rollback may only target the verified prior release of both pairs';
    END IF;
    PERFORM activist_radar.assert_release_intact(t);
  ELSE
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'Unknown publication operation';
  END IF;

  INSERT INTO activist_radar.publication_slot (id, intent_text, intent_sha256, state) VALUES (TRUE, p_intent, v_sha, 'proposed');
  RETURN v_sha;
END $$;

-- ---------------------------------------------------------------------------
-- Candidate commit
-- ---------------------------------------------------------------------------

-- Runs inside the builder's or rollback's own transaction. Raising here aborts that whole commit.
CREATE OR REPLACE FUNCTION activist_radar.guard_release_pointer() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c activist_radar.publication_control;
  s activist_radar.publication_slot;
  i JSONB;
  v_new JSONB;
  v_old JSONB;
BEGIN
  SELECT * INTO c FROM activist_radar.publication_control WHERE id FOR UPDATE;
  -- A frozen legacy database disagrees with its journal, for example after losing its protected state.
  IF c.mode = 'legacy' AND c.frozen_reason IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO s FROM activist_radar.publication_slot WHERE id FOR UPDATE;
  IF TG_TABLE_NAME = 'release_pointer' OR TG_OP <> 'UPDATE' OR s.sequence IS NULL OR c.mode IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The committed release can only change through a reserved publication';
  END IF;
  i := s.intent_text::JSONB;
  v_old := jsonb_build_object('currentReleaseId', OLD.current_release_id, 'previousReleaseId', OLD.previous_release_id);
  v_new := jsonb_build_object('currentReleaseId', NEW.current_release_id, 'previousReleaseId', NEW.previous_release_id);

  -- `publication_step` marks the reservation rejected first, in the same transaction that restores the pair.
  IF s.state = 'committed' AND v_new = i #> '{base,committed}' AND EXISTS (
    SELECT 1 FROM activist_radar.publication_reservations WHERE sequence = s.sequence AND state = 'rejected') THEN
    RETURN NULL;
  END IF;

  IF c.frozen_reason IS NOT NULL OR s.state <> 'reserved' OR s.abandoning THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The publication reservation is frozen, already used or being abandoned';
  END IF;
  -- `claimReservation` sets this for one transaction. A stale job may write the same bytes, but it claims an older reservation.
  IF current_setting('activist_radar.publication_claim', TRUE) IS DISTINCT FROM s.intent_sha256 || ':' || s.sequence THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This transaction does not claim the pending reservation';
  END IF;
  PERFORM activist_radar.assert_intent_permitted(i, TRUE);
  IF activist_radar.sha256_text(s.intent_text) IS DISTINCT FROM s.intent_sha256
    OR v_old IS DISTINCT FROM i #> '{base,committed}'
    OR activist_radar.served_pair() IS DISTINCT FROM i #> '{base,served}'
    OR v_new IS DISTINCT FROM activist_radar.intent_pair(i)
    OR activist_radar.release_ref(NEW.current_release_id) IS DISTINCT FROM i -> 'target'
    OR NOT EXISTS (SELECT 1 FROM activist_radar.publication_reservations r WHERE r.sequence = s.sequence AND r.state = 'reserved'
      AND r.intent_text = s.intent_text AND r.intent_sha256 = s.intent_sha256) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The commit does not match the reserved publication intent';
  END IF;
  IF i ->> 'operation' = 'rollback' THEN PERFORM activist_radar.assert_release_intact(i -> 'target'); END IF;

  INSERT INTO activist_radar.publication_outbox (sequence, operation, prior_release_id, new_release_id)
  VALUES (s.sequence, i ->> 'operation', OLD.current_release_id, NEW.current_release_id);
  -- The pointer moves last, so every row and the checkpoint are in. A rollback was compared with its approval above.
  UPDATE activist_radar.publication_slot SET state = 'committed', committed_at = now(),
    rows_sha256 = CASE WHEN i ->> 'operation' = 'publish' THEN activist_radar.release_rows_sha256(NEW.current_release_id) END WHERE id;
  RETURN NULL;
END $$;

-- AFTER, because a BEFORE INSERT trigger also fires for `INSERT ... ON CONFLICT DO UPDATE` when no row is inserted.
CREATE OR REPLACE TRIGGER guard_release_pointer
  AFTER INSERT OR UPDATE OR DELETE ON activist_radar.release_pointer
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_release_pointer();
CREATE OR REPLACE TRIGGER guard_committed_pointer
  AFTER INSERT OR UPDATE OR DELETE ON activist_radar.committed_pointer
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_release_pointer();

-- ---------------------------------------------------------------------------
-- Journaled transitions
-- ---------------------------------------------------------------------------

-- Applies one marker's effect and returns its receipt. Only `publication_preview` and `publication_apply` call it.
CREATE OR REPLACE FUNCTION activist_radar.publication_step(p_marker TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  m JSONB := p_marker::JSONB;
  k TEXT := m ->> 'kind';
  v_generation INTEGER := (m ->> 'generation')::INTEGER;
  v_sequence INTEGER := (m ->> 'sequence')::INTEGER;
  c activist_radar.publication_control;
  head activist_radar.publication_markers;
  s activist_radar.publication_slot;
  i JSONB;
  v_ref JSONB;
  v_superseded BOOLEAN := FALSE;
  v_receipt TEXT;
BEGIN
  SELECT * INTO c FROM activist_radar.publication_control WHERE id FOR UPDATE;
  SELECT * INTO head FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1;
  IF activist_radar.canonical_json(m) IS DISTINCT FROM p_marker OR m ->> 'version' IS DISTINCT FROM '1'
    OR v_generation IS DISTINCT FROM coalesce(head.generation, 0) + 1
    OR m ->> 'previousSha256' IS DISTINCT FROM head.marker_sha256
    OR (c.mode = CASE WHEN k = 'baseline' THEN 'legacy' ELSE 'served' END) IS NOT TRUE
    OR (k <> 'baseline' AND m ->> 'environment' IS DISTINCT FROM c.environment) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The journal marker does not follow this database''s control state';
  END IF;
  IF c.frozen_reason IS NOT NULL AND k <> 'policy' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Publication writes are frozen: ' || c.frozen_reason;
  END IF;

  IF k IN ('reserve', 'confirm', 'reject', 'abandon') THEN
    SELECT * INTO s FROM activist_radar.publication_slot WHERE id FOR UPDATE;
    i := s.intent_text::JSONB;
    IF activist_radar.sha256_text(s.intent_text) IS DISTINCT FROM m ->> 'intentSha256'
      OR s.intent_sha256 IS DISTINCT FROM m ->> 'intentSha256'
      OR s.state IS DISTINCT FROM (CASE WHEN k = 'reserve' OR (k = 'abandon' AND v_sequence IS NULL) THEN 'proposed'
        WHEN k = 'abandon' THEN 'reserved' ELSE 'committed' END)
      OR (k <> 'reserve' AND s.sequence IS DISTINCT FROM v_sequence) THEN
      RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The journal marker does not match the pending publication';
    END IF;
  END IF;

  IF k = 'baseline' THEN
    v_ref := m -> 'baseline';
    IF v_ref #>> '{current,releaseId}' IS DISTINCT FROM activist_radar.committed_pair() ->> 'currentReleaseId'
      OR v_ref #>> '{previous,releaseId}' <> coalesce(activist_radar.committed_pair() ->> 'previousReleaseId', '') THEN
      RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'The baseline does not match the committed releases';
    END IF;
    INSERT INTO activist_radar.served_pointer (id, current_release_id, previous_release_id, sequence, generation)
    VALUES (TRUE, v_ref #>> '{current,releaseId}', v_ref #>> '{previous,releaseId}', 0, v_generation);
    FOR v_ref IN SELECT value FROM jsonb_each(m -> 'baseline') WHERE jsonb_typeof(value) = 'object' LOOP
      PERFORM activist_radar.assert_release_intact(v_ref);
      INSERT INTO activist_radar.release_allows (release_id, manifest_sha256, checkpoint_sha256, rows_sha256, generation)
      VALUES (v_ref ->> 'releaseId', v_ref ->> 'manifestSha256', v_ref ->> 'checkpointSha256',
        activist_radar.release_rows_sha256(v_ref ->> 'releaseId'), v_generation);
    END LOOP;
    INSERT INTO activist_radar.committed_pointer (id, current_release_id, previous_release_id)
    SELECT id, current_release_id, previous_release_id FROM activist_radar.release_pointer;
    DELETE FROM activist_radar.release_pointer;
    UPDATE activist_radar.publication_control SET mode = 'served', environment = m ->> 'environment' WHERE id;

  ELSIF k = 'restore' THEN
    -- The handoff. `publication_open_reads` accepts nothing else as the last marker.
    PERFORM activist_radar.publication_close_reads();

  ELSIF k = 'reserve' THEN
    IF (v_sequence > c.sequence_floor) IS NOT TRUE THEN
      RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'A reserved sequence must be above every earlier one';
    END IF;
    INSERT INTO activist_radar.publication_reservations (sequence, intent_text, intent_sha256, state)
    VALUES (v_sequence, s.intent_text, s.intent_sha256, 'reserved');
    UPDATE activist_radar.publication_slot SET state = 'reserved', sequence = v_sequence WHERE id;
    UPDATE activist_radar.publication_control SET sequence_floor = v_sequence WHERE id;

  ELSIF k = 'abandon' THEN
    -- A proposal has no sequence to burn. Its marker still takes a generation, so a late `reserve` for it finds that taken.
    UPDATE activist_radar.publication_reservations SET state = 'abandoned' WHERE sequence = v_sequence;
    DELETE FROM activist_radar.publication_slot;

  ELSIF k = 'confirm' AND (m ->> 'policyRevision')::INTEGER IS DISTINCT FROM activist_radar.policy_revision() THEN
    -- A denial landed after the preview. The marker cannot be taken back, so record it without serving or releasing
    -- anything. The candidate stays pending, and can only be rejected.
    v_superseded := TRUE;

  ELSIF k IN ('confirm', 'reject') THEN
    -- Re-read everything the commit claimed, independently of any job output.
    IF activist_radar.served_pair() IS DISTINCT FROM i #> '{base,served}'
      OR activist_radar.committed_pair() IS DISTINCT FROM activist_radar.intent_pair(i)
      OR NOT EXISTS (SELECT 1 FROM activist_radar.publication_outbox WHERE sequence = v_sequence AND state = 'ineligible'
        AND operation = i ->> 'operation' AND prior_release_id = i #>> '{base,committed,currentReleaseId}'
        AND new_release_id = i #>> '{target,releaseId}') THEN
      RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The committed state does not match the pending publication';
    END IF;
    IF k = 'confirm' THEN
      v_ref := i -> 'target';
      IF activist_radar.release_ref(v_ref ->> 'releaseId') IS DISTINCT FROM v_ref THEN
        RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The committed candidate does not match its reserved digests';
      END IF;
      IF i ->> 'operation' = 'publish' THEN PERFORM activist_radar.assert_outgoing_intact(i #> '{base,current}');
      ELSE PERFORM activist_radar.assert_release_intact(v_ref); END IF;
      UPDATE activist_radar.served_pointer SET current_release_id = v_ref ->> 'releaseId',
        previous_release_id = CASE WHEN i ->> 'operation' = 'publish' THEN i #>> '{base,committed,currentReleaseId}' END,
        sequence = v_sequence, generation = v_generation, updated_at = now() WHERE id;
      -- A rollback keeps the digests of the first approval.
      UPDATE activist_radar.release_allows SET generation = v_generation WHERE release_id = v_ref ->> 'releaseId';
      IF NOT FOUND THEN
        IF activist_radar.release_rows_sha256(v_ref ->> 'releaseId') IS DISTINCT FROM s.rows_sha256 THEN
          RAISE EXCEPTION USING ERRCODE = 'AR006', MESSAGE = format('The rows of release %s are not the rows that were committed', v_ref ->> 'releaseId');
        END IF;
        INSERT INTO activist_radar.release_allows (release_id, manifest_sha256, checkpoint_sha256, rows_sha256, generation)
        VALUES (v_ref ->> 'releaseId', v_ref ->> 'manifestSha256', v_ref ->> 'checkpointSha256', s.rows_sha256, v_generation);
      END IF;
      UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = m ->> 'at' WHERE sequence = v_sequence;
      UPDATE activist_radar.publication_reservations SET state = 'confirmed' WHERE sequence = v_sequence;
    ELSE
      PERFORM activist_radar.assert_outgoing_intact(i #> '{base,current}');
      -- First, so the pointer trigger can tell this restore from an unreserved write.
      UPDATE activist_radar.publication_reservations SET state = 'rejected' WHERE sequence = v_sequence;
      UPDATE activist_radar.publication_outbox SET state = 'rejected' WHERE sequence = v_sequence;
      UPDATE activist_radar.committed_pointer SET current_release_id = i #>> '{base,committed,currentReleaseId}',
        previous_release_id = i #>> '{base,committed,previousReleaseId}', updated_at = now() WHERE id;
    END IF;
    DELETE FROM activist_radar.publication_slot;

  ELSIF k IS DISTINCT FROM 'policy' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'Unknown journal marker';
  END IF;

  IF k IN ('baseline', 'policy') THEN
    -- A denial that lands after the marker was written has a higher revision and waits for the next one.
    UPDATE activist_radar.release_denials SET generation = v_generation
    WHERE generation IS NULL AND revision <= (m ->> 'policyRevision')::INTEGER;
  END IF;

  v_receipt := activist_radar.canonical_json(jsonb_build_object(
    'generation', v_generation, 'kind', k, 'at', m ->> 'at', 'sequence', v_sequence, 'intentSha256', m ->> 'intentSha256',
    'markerSha256', activist_radar.sha256_text(p_marker), 'superseded', v_superseded,
    'committed', activist_radar.committed_pair(), 'served', activist_radar.served_pair()));
  INSERT INTO activist_radar.publication_markers (generation, kind, sequence, marker_text, marker_sha256, receipt_text, superseded)
  VALUES (v_generation, k, v_sequence, p_marker, activist_radar.sha256_text(p_marker), v_receipt, v_superseded);
  RETURN v_receipt;
END $$;

-- Authorizes a draft marker and returns the control export it would lead to, leaving nothing behind. Policy is checked
-- here, before the journal write that cannot be undone. A denial that lands later still wins: it supersedes the marker.
CREATE OR REPLACE FUNCTION activist_radar.publication_preview(p_draft TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  m JSONB := p_draft::JSONB;
  v_export TEXT;
BEGIN
  PERFORM 1 FROM activist_radar.publication_control WHERE id FOR UPDATE;
  IF m ->> 'kind' IN ('reserve', 'confirm') THEN
    PERFORM activist_radar.assert_intent_permitted(intent_text::JSONB, m ->> 'kind' = 'reserve') FROM activist_radar.publication_slot;
  ELSIF m ->> 'kind' = 'baseline' AND EXISTS (SELECT 1 FROM activist_radar.release_denials
    WHERE release_id IN (m #>> '{baseline,current,releaseId}', m #>> '{baseline,previous,releaseId}')) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR002', MESSAGE = 'A denied release cannot be part of the baseline';
  END IF;
  BEGIN
    PERFORM activist_radar.publication_step(p_draft);
    v_export := activist_radar.publication_export();
    -- Not AR000: a code ending in 000 would match, and swallow, every other AR error.
    RAISE EXCEPTION USING ERRCODE = 'AR999';
  EXCEPTION WHEN SQLSTATE 'AR999' THEN
    NULL; -- The step is rolled back. The variable is not.
  END;
  RETURN v_export;
END $$;

-- Applies a journaled marker exactly once. Replaying the same marker returns the original receipt.
CREATE OR REPLACE FUNCTION activist_radar.publication_apply(p_marker TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_receipt TEXT;
BEGIN
  PERFORM 1 FROM activist_radar.publication_control WHERE id FOR UPDATE;
  SELECT receipt_text INTO v_receipt FROM activist_radar.publication_markers
  WHERE marker_sha256 = activist_radar.sha256_text(p_marker);
  IF FOUND THEN RETURN v_receipt; END IF;
  v_receipt := activist_radar.publication_step(p_marker);
  -- A superseded marker did not have the effect it announced. The policy marker that follows journals the real state.
  IF v_receipt::JSONB -> 'superseded' = 'false'
    AND activist_radar.sha256_text(activist_radar.publication_export()) IS DISTINCT FROM p_marker::JSONB ->> 'controlExportSha256' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The control export does not match the journal marker';
  END IF;
  RETURN v_receipt;
END $$;

-- Stops a reservation from committing before its `abandon` marker is journaled, which must hold even if the acknowledgement of
-- that marker is lost. A proposal cannot commit anyway.
CREATE OR REPLACE FUNCTION activist_radar.publication_withdraw(p_intent_sha256 TEXT) RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE activist_radar.publication_slot SET abandoning = TRUE WHERE state = 'reserved' AND intent_sha256 = p_intent_sha256
$$;

-- Writes the state of the last journal entry into an unused database, for `rebuildFromJournal`, which has verified the journal,
-- taken over its denials and built the rows of the served pair. `p_history` has for each entry its marker, the served pair it led
-- to and, for a reservation, its intent. Reads stay closed: only the restore that follows opens them.
-- Two things were never journaled. A candidate that was committed and not confirmed is only reserved here, so it can only be
-- cancelled. And the receipts of old entries name the served pair as the committed one.
CREATE OR REPLACE FUNCTION activist_radar.publication_rebuild(p_export TEXT, p_history TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  e JSONB := p_export::JSONB;
  c activist_radar.publication_control;
  s JSONB := e -> 'served';
  v_open JSONB;
  v_base JSONB;
  v_damaged TEXT;
BEGIN
  SELECT * INTO c FROM activist_radar.publication_control WHERE id FOR UPDATE;
  IF (c.mode = 'legacy' AND c.frozen_reason IS NULL AND c.sequence_floor = 0) IS NOT TRUE
    OR EXISTS (SELECT 1 FROM activist_radar.publication_markers) OR EXISTS (SELECT 1 FROM activist_radar.publication_reservations)
    OR EXISTS (SELECT 1 FROM activist_radar.publication_slot) OR EXISTS (SELECT 1 FROM activist_radar.release_allows)
    OR EXISTS (SELECT 1 FROM activist_radar.release_pointer) OR EXISTS (SELECT 1 FROM activist_radar.committed_pointer)
    OR EXISTS (SELECT 1 FROM activist_radar.served_pointer) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Only a database without any release can be rebuilt';
  END IF;

  INSERT INTO activist_radar.publication_markers (generation, kind, sequence, marker_text, marker_sha256, receipt_text, superseded, applied_at)
  SELECT (m ->> 'generation')::INTEGER, m ->> 'kind', (m ->> 'sequence')::INTEGER, h ->> 'marker', activist_radar.sha256_text(h ->> 'marker'),
    activist_radar.canonical_json(jsonb_build_object('generation', m -> 'generation', 'kind', m -> 'kind', 'at', m -> 'at', 'sequence', m -> 'sequence',
      'intentSha256', m -> 'intentSha256', 'markerSha256', activist_radar.sha256_text(h ->> 'marker'), 'superseded', e -> 'superseded' @> (m -> 'generation'),
      'committed', (h -> 'served') - 'sequence' - 'generation', 'served', h -> 'served')),
    e -> 'superseded' @> (m -> 'generation'), (m ->> 'at')::TIMESTAMPTZ
  FROM jsonb_array_elements(p_history::JSONB) h CROSS JOIN LATERAL (SELECT (h ->> 'marker')::JSONB AS m) parsed;
  UPDATE activist_radar.release_denials r SET generation = (d ->> 'generation')::INTEGER
  FROM jsonb_array_elements(e -> 'denials') d WHERE r.release_id = d ->> 'releaseId';
  INSERT INTO activist_radar.release_allows (release_id, manifest_sha256, checkpoint_sha256, rows_sha256, generation)
  SELECT a ->> 'releaseId', a ->> 'manifestSha256', a ->> 'checkpointSha256', a ->> 'rowsSha256', (a ->> 'generation')::INTEGER
  FROM jsonb_array_elements(e -> 'allows') a;
  INSERT INTO activist_radar.publication_reservations (sequence, intent_text, intent_sha256, state)
  SELECT (r ->> 'sequence')::INTEGER, h.intent, r ->> 'intentSha256', r ->> 'state'
  FROM jsonb_array_elements(e -> 'reservations') r
  LEFT JOIN (SELECT x ->> 'intent' AS intent FROM jsonb_array_elements(p_history::JSONB) x) h ON activist_radar.sha256_text(h.intent) = r ->> 'intentSha256';
  INSERT INTO activist_radar.publication_outbox (sequence, operation, prior_release_id, new_release_id, state, ready_at)
  SELECT (o ->> 'sequence')::INTEGER, o ->> 'operation', o ->> 'priorReleaseId', o ->> 'newReleaseId', o ->> 'state', o ->> 'readyAt'
  FROM jsonb_array_elements(e -> 'outbox') o;
  -- What was committed once is never committed again. A reservation that ended before that did not use its release.
  INSERT INTO activist_radar.release_reservations (release_id)
  SELECT release_id FROM activist_radar.release_allows UNION SELECT new_release_id FROM activist_radar.publication_outbox
  ON CONFLICT DO NOTHING;
  INSERT INTO activist_radar.publication_slot (id, intent_text, intent_sha256, state, sequence)
  SELECT TRUE, intent_text, intent_sha256, 'reserved', sequence FROM activist_radar.publication_reservations WHERE state = 'reserved';
  SELECT intent_text::JSONB INTO v_open FROM activist_radar.publication_slot;
  v_base := coalesce(v_open #> '{base,committed}', s);

  -- The pointers need a row for every release they name. One without content stands for a withdrawn release that could not be
  -- built, or for the release that the baseline left out. Guests can read neither.
  INSERT INTO activist_radar.releases (release_id, built_at, schema_version, source_mode, manifest_json)
  SELECT DISTINCT x, (p_history::JSONB -> -1 ->> 'marker')::JSONB ->> 'at', '', 'unknown', '{}'::JSONB FROM unnest(ARRAY[s ->> 'currentReleaseId', s ->> 'previousReleaseId', v_base ->> 'previousReleaseId']) x
  WHERE x IS NOT NULL ON CONFLICT DO NOTHING;
  -- While the mode still allows it without a reservation.
  INSERT INTO activist_radar.committed_pointer (id, current_release_id, previous_release_id)
  VALUES (TRUE, v_base ->> 'currentReleaseId', v_base ->> 'previousReleaseId');
  INSERT INTO activist_radar.served_pointer (id, current_release_id, previous_release_id, sequence, generation)
  VALUES (TRUE, s ->> 'currentReleaseId', s ->> 'previousReleaseId', (s ->> 'sequence')::INTEGER, (s ->> 'generation')::INTEGER);
  UPDATE activist_radar.publication_control SET mode = 'served', environment = e ->> 'environment', sequence_floor = (e ->> 'sequenceFloor')::INTEGER,
    restore_id = NULL WHERE id;

  SELECT x INTO v_damaged FROM unnest(ARRAY[s ->> 'currentReleaseId', s ->> 'previousReleaseId']) x
  WHERE x IS NOT NULL AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials WHERE release_id = x) AND activist_radar.release_intact(x) IS NOT TRUE;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = format('Release %s was not rebuilt as it was approved', v_damaged);
  END IF;
  IF activist_radar.publication_export() IS DISTINCT FROM p_export THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'The rebuilt control state is not the one in the journal';
  END IF;
  PERFORM activist_radar.assert_pending_consistent();
END $$;

-- ---------------------------------------------------------------------------
-- Projections
-- ---------------------------------------------------------------------------

-- The restore gate. Closing it hides every release from guests at once.
CREATE OR REPLACE FUNCTION activist_radar.publication_close_reads() RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE activist_radar.publication_control SET restore_id = NULL WHERE id
$$;

-- Only `restoreProtectedReads` calls this, after the journal, denials and served objects are verified and the handoff to
-- this database is the journal's last marker.
CREATE OR REPLACE FUNCTION activist_radar.publication_open_reads(p_restore_id TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM activist_radar.assert_pending_consistent();
  UPDATE activist_radar.publication_control SET restore_id = p_restore_id
  WHERE id AND mode = 'served' AND frozen_reason IS NULL AND length(p_restore_id) > 0
    AND 'restore' = (SELECT kind FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'Protected reads cannot open without an admitted, unfrozen baseline and a journaled handoff';
  END IF;
END $$;

-- The only releases a guest may read in protected mode, with only the fields a guest may see. Join it in the same
-- statement as the data. No row means no safe release, so callers answer 503 and never fall back to another source.
-- `p_restore_id` comes from the reader's own configuration. A restored copy still holds the old ID, so giving readers a
-- new one keeps that copy closed until it passes the gate. A denied current release closes both rows.
--
-- The served pair must also be what its own records say, or both rows close: the marker that confirmed it, and past the
-- baseline that marker's reservation and outbox row, with nothing confirmed after it. A previous release whose approval is
-- missing or changed closes only its own row. Not checked here: older history, the signed journal, and whether the release's
-- rows still match the approved digests. Records changed together, their digests included, can still agree.
CREATE OR REPLACE FUNCTION activist_radar.guest_releases(p_restore_id TEXT)
RETURNS TABLE (slot TEXT, release_id TEXT, built_at TEXT, source_mode TEXT, filing_coverage JSONB, served_sequence INTEGER)
LANGUAGE plpgsql STABLE ROWS 2 SECURITY DEFINER SET search_path = '' SET enable_seqscan = off AS $$
#variable_conflict use_column
DECLARE
  c activist_radar.publication_control;
  s activist_radar.served_pointer;
  k activist_radar.publication_markers;
  v activist_radar.publication_reservations;
  o activist_radar.publication_outbox;
  v_marker JSONB;
  v_intent JSONB;
  v_current JSONB;
  v_previous JSONB;
BEGIN
  -- One row at a time by its key, so a read costs the same however long the ledger is. STABLE: all see one snapshot. A
  -- connection keeps the plans it made while the ledger was short, which would then read all of it: hence `enable_seqscan`.
  SELECT * INTO c FROM activist_radar.publication_control x WHERE x.id AND x.mode = 'served' AND x.restore_id = p_restore_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO s FROM activist_radar.served_pointer x WHERE x.id;
  SELECT * INTO k FROM activist_radar.publication_markers x WHERE x.generation = s.generation AND NOT x.superseded;
  -- Text is only known to be JSON when it matches its digest.
  IF (k.marker_sha256 = activist_radar.sha256_text(k.marker_text)) IS NOT TRUE THEN RETURN; END IF;
  v_marker := k.marker_text::JSONB;
  IF s.sequence = 0 THEN
    IF (v_marker ->> 'kind' = 'baseline') IS NOT TRUE THEN RETURN; END IF;
    v_current := v_marker #> '{baseline,current}';
    v_previous := v_marker #> '{baseline,previous}';
  ELSE
    SELECT * INTO v FROM activist_radar.publication_reservations x WHERE x.sequence = s.sequence AND x.state = 'confirmed';
    SELECT * INTO o FROM activist_radar.publication_outbox x WHERE x.sequence = s.sequence AND x.state = 'eligible';
    IF (v.intent_sha256 = activist_radar.sha256_text(v.intent_text)) IS NOT TRUE THEN RETURN; END IF;
    v_intent := v.intent_text::JSONB;
    IF (v_marker ->> 'kind' = 'confirm' AND v_marker -> 'sequence' = to_jsonb(s.sequence) AND v_marker ->> 'intentSha256' = v.intent_sha256
      AND o.new_release_id = s.current_release_id AND o.operation = v_intent ->> 'operation'
      AND o.prior_release_id = v_intent #>> '{base,committed,currentReleaseId}') IS NOT TRUE THEN RETURN; END IF;
    v_current := v_intent -> 'target';
    v_previous := CASE WHEN o.operation = 'publish' THEN v_intent #> '{base,current}' END;
  END IF;
  IF (v_marker ->> 'environment' = c.environment) IS NOT TRUE OR s.previous_release_id IS DISTINCT FROM v_previous ->> 'releaseId'
    OR EXISTS (SELECT 1 FROM activist_radar.publication_reservations l WHERE l.sequence > s.sequence AND l.state = 'confirmed')
    OR EXISTS (SELECT 1 FROM activist_radar.publication_outbox l WHERE l.sequence > s.sequence AND l.state = 'eligible') THEN RETURN; END IF;
  RETURN QUERY
    SELECT x.slot, r.release_id, r.built_at, coalesce(r.manifest_json ->> 'sourceMode', 'unknown'),
      nullif(r.manifest_json -> 'filingCoverage', 'null'::JSONB), s.sequence
    FROM activist_radar.release_allows current_allow
    CROSS JOIN (VALUES ('current', s.current_release_id, v_current), ('previous', s.previous_release_id, v_previous)) AS x(slot, release_id, ref)
    JOIN activist_radar.release_allows a ON a.release_id = x.release_id
      AND x.ref = jsonb_build_object('releaseId', a.release_id, 'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256)
    JOIN activist_radar.releases r ON r.release_id = x.release_id
    WHERE current_allow.release_id = s.current_release_id AND current_allow.generation = s.generation
      AND v_current = jsonb_build_object('releaseId', current_allow.release_id,
        'manifestSha256', current_allow.manifest_sha256, 'checkpointSha256', current_allow.checkpoint_sha256)
      AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id IN (s.current_release_id, x.release_id));
END $$;

-- Decides the view below without giving its reader any control table: whether this slot of the unprotected pair may be shown.
-- Whoever may read the pair and is told no knows only that it is closed, not why.
CREATE OR REPLACE FUNCTION activist_radar.legacy_slot_open(p_slot TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM activist_radar.publication_control WHERE id AND mode = 'legacy' AND frozen_reason IS NULL)
    AND NOT EXISTS (SELECT 1 FROM activist_radar.release_pointer p JOIN activist_radar.release_denials d
      ON d.release_id = p.current_release_id OR (p_slot = 'previous' AND d.release_id = p.previous_release_id))
$$;

-- NOT PROTECTED: the builder's committed pair, unverified, for databases that never admitted a baseline. Readers choose
-- this path in their configuration, never because `guest_releases` came back empty. It is empty for good after admission.
-- The caller needs its own access to the two tables, which is what reading the site took before this migration.
CREATE OR REPLACE VIEW activist_radar.unprotected_legacy_releases WITH (security_invoker = TRUE) AS
SELECT x.slot, r.release_id, r.built_at, coalesce(r.manifest_json ->> 'sourceMode', 'unknown') AS source_mode,
  nullif(r.manifest_json -> 'filingCoverage', 'null'::JSONB) AS filing_coverage, NULL::INTEGER AS served_sequence
FROM activist_radar.release_pointer p
CROSS JOIN LATERAL (VALUES ('current', p.current_release_id), ('previous', p.previous_release_id)) AS x(slot, release_id)
JOIN activist_radar.releases r ON r.release_id = x.release_id
WHERE activist_radar.legacy_slot_open(x.slot);

-- Releases whose rows, manifests, checkpoints and inputs no cleanup may touch.
CREATE OR REPLACE VIEW activist_radar.protected_releases AS
SELECT DISTINCT release_id FROM (
  SELECT unnest(ARRAY[current_release_id, previous_release_id]) FROM activist_radar.release_pointer
  UNION ALL
  SELECT unnest(ARRAY[current_release_id, previous_release_id]) FROM activist_radar.committed_pointer
  UNION ALL
  SELECT unnest(ARRAY[current_release_id, previous_release_id]) FROM activist_radar.served_pointer
  UNION ALL
  SELECT unnest(ARRAY[intent_text::JSONB #>> '{target,releaseId}', intent_text::JSONB #>> '{base,committed,currentReleaseId}',
    intent_text::JSONB #>> '{base,committed,previousReleaseId}']) FROM activist_radar.publication_slot
) AS referenced(release_id)
WHERE release_id IS NOT NULL;

-- A rejection must be able to restore the whole prior pair, and a served release must stay the one that was verified. So
-- retained releases, checkpoints and rows can be neither changed nor deleted, except by the builder of the reserved
-- candidate, and a used release ID stays used.
CREATE OR REPLACE FUNCTION activist_radar.guard_retained_release() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id TEXT := CASE TG_OP WHEN 'INSERT' THEN NEW.release_id ELSE OLD.release_id END;
BEGIN
  IF EXISTS (SELECT 1 FROM activist_radar.publication_control WHERE mode = 'served')
    AND (TG_TABLE_NAME = 'release_reservations' OR EXISTS (SELECT 1 FROM activist_radar.protected_releases WHERE release_id = v_id))
    AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_slot WHERE state = 'reserved'
      AND intent_text::JSONB ->> 'operation' = 'publish' AND intent_text::JSONB #>> '{target,releaseId}' = v_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('Release %s is retained and cannot change', v_id);
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE OR REPLACE TRIGGER guard_retained_release
  BEFORE UPDATE OR DELETE ON activist_radar.releases
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_retained_release();
CREATE OR REPLACE TRIGGER guard_retained_checkpoint
  BEFORE INSERT OR UPDATE OR DELETE ON activist_radar.release_checkpoints
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_retained_release();
CREATE OR REPLACE TRIGGER guard_used_release_id
  BEFORE UPDATE OR DELETE ON activist_radar.release_reservations
  FOR EACH ROW EXECUTE FUNCTION activist_radar.guard_retained_release();

-- The same for the filing rows. Once per statement, because a release has many of them.
CREATE OR REPLACE FUNCTION activist_radar.guard_retained_rows() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM activist_radar.publication_control WHERE mode = 'served') THEN RETURN NULL; END IF;
  SELECT p.release_id INTO v_id FROM activist_radar.protected_releases p
  WHERE p.release_id IN (SELECT release_id FROM changed)
    AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_slot WHERE state = 'reserved'
      AND intent_text::JSONB ->> 'operation' = 'publish' AND intent_text::JSONB #>> '{target,releaseId}' = p.release_id);
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = format('Release %s is retained and cannot change', v_id);
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE v_table REGCLASS; v_name TEXT; v_when TEXT;
BEGIN
  FOR v_table IN SELECT conrelid::REGCLASS FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c'
    AND confrelid = 'activist_radar.releases'::REGCLASS AND conrelid <> 'activist_radar.release_checkpoints'::REGCLASS LOOP
    FOR v_name, v_when IN VALUES ('insert', 'INSERT ON %s REFERENCING NEW'), ('delete', 'DELETE ON %s REFERENCING OLD'),
      ('update_from', 'UPDATE ON %s REFERENCING OLD'), ('update_to', 'UPDATE ON %s REFERENCING NEW') LOOP
      EXECUTE format('CREATE OR REPLACE TRIGGER guard_retained_%s AFTER ' || v_when || ' TABLE AS changed
        FOR EACH STATEMENT EXECUTE FUNCTION activist_radar.guard_retained_rows()', v_name, v_table);
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Lockdown. Each live role gets its own narrow grants with the later permissions work.
-- ---------------------------------------------------------------------------

ALTER TABLE activist_radar.publication_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.committed_pointer ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.served_pointer ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.publication_slot ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.publication_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.publication_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.release_allows ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.release_denials ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.publication_markers ENABLE ROW LEVEL SECURITY;

-- The site's own two roles go on as before. Default privileges give them grants on every table and view above, but only the
-- one policy below, so those show and change nothing.
-- The reader: the unprotected view before a baseline, and the protected projection once it has the restore ID.
GRANT SELECT ON activist_radar.unprotected_legacy_releases TO activist_radar_reader;
GRANT EXECUTE ON FUNCTION activist_radar.legacy_slot_open(TEXT), activist_radar.guest_releases(TEXT) TO activist_radar_reader;
-- The writer: whether the unprotected flow still applies, which the builder and refresh check first. The row is gone once
-- writes freeze or a baseline is admitted. After that, the writer needs more rights than any migration gives it.
GRANT SELECT ON activist_radar.publication_control TO activist_radar_writer;
-- Its own check after a refresh asks the view that guests read, not only the pointer.
GRANT SELECT ON activist_radar.unprotected_legacy_releases TO activist_radar_writer;
GRANT EXECUTE ON FUNCTION activist_radar.legacy_slot_open(TEXT) TO activist_radar_writer;
DROP POLICY IF EXISTS activist_radar_writer_unprotected ON activist_radar.publication_control;
CREATE POLICY activist_radar_writer_unprotected ON activist_radar.publication_control FOR SELECT TO activist_radar_writer
  USING (mode = 'legacy' AND frozen_reason IS NULL);

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA activist_radar FROM PUBLIC;
DO $$
DECLARE v_role TEXT;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA activist_radar FROM %I', v_role);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA activist_radar FROM %I', v_role);
  END LOOP;
END $$;

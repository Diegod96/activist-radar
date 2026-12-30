-- FIXTURE ONLY, and separate from the closed default in postgres-roles.sql. postgres-dispatch.test.ts applies it, as the
-- superuser, to a disposable database that already has those roles. No live database has this schema. See docs/permissions.md.
--
-- The dispatcher gets no table access. It may run two routines, which belong to a role without a login. They follow
-- src/notices/dispatcher.ts: only the release that guests read now is ever handed out, older ones are settled unsent, and
-- only the receiver's receipt settles one that was sent. Unlike there, the database keeps the time, and a receipt counts only
-- while its own claim is still good.
--
-- Error codes are those of the publication protocol: AR001 blocked, AR003 conflict, AR004 invalid.

BEGIN;
CREATE ROLE ar_dispatch_routines NOLOGIN;

SET ROLE ar_owner;
CREATE SCHEMA ar_dispatch;

-- One row turns dispatch on, and only the owner can write it. Nothing up to `watermark` is ever announced.
CREATE TABLE ar_dispatch.control (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  watermark INTEGER NOT NULL CHECK (watermark >= 0),
  -- The one open claim, and what it was made for.
  token UUID,
  lease_until TIMESTAMPTZ,
  environment TEXT,
  restore_id TEXT,
  sequence INTEGER,
  CHECK (num_nonnulls(token, lease_until, environment, restore_id, sequence) IN (0, 5))
);

CREATE TABLE ar_dispatch.deliveries (
  sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
  release_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'superseded', 'withheld')),
  attempts INTEGER NOT NULL DEFAULT 0,
  -- The claim that settled it, and the receipt it came with.
  token UUID UNIQUE,
  receipt JSONB,
  CHECK (num_nonnulls(token, receipt) = CASE state WHEN 'delivered' THEN 2 ELSE 0 END)
);

-- The only clock. No routine takes a time from its caller.
CREATE FUNCTION ar_dispatch.server_now() RETURNS TIMESTAMPTZ
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$ SELECT clock_timestamp() $$;

-- Both routines start here. Every change to what guests may read locks the control row first, so from here until the caller
-- commits there can be none. This one function stays with the schema owner, because a row lock needs the right to update.
CREATE FUNCTION ar_dispatch.enter() RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'ar_dispatcher' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'permission denied: this routine belongs to the dispatcher';
  END IF;
  -- With an older snapshot it could miss a denial that has already been committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This routine needs READ COMMITTED';
  END IF;
  PERFORM 1 FROM activist_radar.publication_control WHERE id FOR SHARE;
END $$;

-- What guests read now, whether it still has to be announced, and any reason to announce nothing. It follows `readServed` in
-- src/notices/dispatcher.ts, and the previous release needs its own proof too: the last notice and an approval.
-- `guest_releases` is what the guests' own server reads: it needs open reads under this restore ID, no denial, and the marker,
-- reservation, notice and approval of exactly this confirmation.
CREATE FUNCTION ar_dispatch.served(p_environment TEXT, p_restore_id TEXT, p_watermark INTEGER,
  OUT sequence INTEGER, OUT release_id TEXT, OUT due BOOLEAN, OUT held TEXT)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.sequence, s.current_release_id, x.due, CASE
    WHEN c.environment IS DISTINCT FROM p_environment THEN 'wrong-environment'
    WHEN c.frozen_reason IS NOT NULL THEN 'publication-frozen'
    -- The last confirmed notice must be this pair. A publication keeps the release it replaced, a rollback keeps none. For the
    -- baseline there is no notice.
    WHEN (SELECT jsonb_build_array(o.sequence, o.new_release_id, CASE WHEN o.operation = 'publish' THEN o.prior_release_id END) FROM activist_radar.publication_outbox o
        WHERE o.state = 'eligible' ORDER BY o.sequence DESC LIMIT 1)
      IS DISTINCT FROM CASE WHEN s.sequence > 0 THEN jsonb_build_array(s.sequence, s.current_release_id, s.previous_release_id) END THEN 'ledger-mismatch'
    -- Both releases need an approval with their exact digests.
    WHEN x.due AND EXISTS (SELECT 1 FROM unnest(ARRAY[s.current_release_id, s.previous_release_id]) r(id)
      LEFT JOIN activist_radar.release_allows a ON a.release_id = r.id
      WHERE r.id IS NOT NULL
        AND activist_radar.release_ref(r.id) IS DISTINCT FROM jsonb_build_object(
          'releaseId', a.release_id, 'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256)) THEN 'release-damaged'
    -- Last, because it also closes for damage that has a more exact reason above.
    WHEN NOT EXISTS (SELECT 1 FROM activist_radar.guest_releases(p_restore_id) g
      WHERE g.slot = 'current' AND g.release_id = s.current_release_id AND g.served_sequence = s.sequence) THEN 'reads-closed'
  END
  FROM activist_radar.publication_control c
  LEFT JOIN activist_radar.served_pointer s ON s.id
  CROSS JOIN LATERAL (SELECT s.sequence > p_watermark AND NOT EXISTS (SELECT 1 FROM ar_dispatch.deliveries d
    WHERE d.sequence = s.sequence AND d.state <> 'pending') AS due) x
  WHERE c.id
$$;

-- Returns {"status": "send", "token", "sequence", "releaseId"}, or a status that sends nothing: `off` before the cutover, `busy`
-- while another claim is open, `held` with a reason while it is not safe, `idle` when nothing is left.
-- A claim lasts 30 seconds. To try again, pass its token: everything is checked again, and the answer has a new token that
-- replaces it. Commit before sending, because the claim holds up a denial until then.
CREATE FUNCTION ar_dispatch.notice_claim(p_environment TEXT, p_restore_id TEXT, p_token UUID DEFAULT NULL) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  c ar_dispatch.control;
  s RECORD;
  v_token UUID := gen_random_uuid();
BEGIN
  PERFORM ar_dispatch.enter();
  SELECT * INTO c FROM ar_dispatch.control FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'off'); END IF;
  -- The time is read only now, because the wait for those locks could have outlasted a claim.
  IF c.lease_until > ar_dispatch.server_now() AND c.token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'busy'); END IF;

  SELECT * INTO STRICT s FROM ar_dispatch.served(p_environment, p_restore_id, c.watermark);
  IF s.held IS NOT NULL OR NOT s.due THEN
    UPDATE ar_dispatch.control SET token = NULL, lease_until = NULL, environment = NULL, restore_id = NULL, sequence = NULL
    WHERE token IS NOT NULL;
    RETURN jsonb_strip_nulls(jsonb_build_object('status', CASE WHEN s.held IS NULL THEN 'idle' ELSE 'held' END, 'reason', s.held));
  END IF;

  -- Each earlier claim settled everything before it, so only the last known row can still be pending. Start there.
  INSERT INTO ar_dispatch.deliveries AS d (sequence, release_id, state)
  SELECT o.sequence, o.new_release_id, CASE WHEN EXISTS (SELECT 1 FROM activist_radar.release_allows a WHERE a.release_id = o.new_release_id)
    AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials x WHERE x.release_id = o.new_release_id) THEN 'superseded' ELSE 'withheld' END
  FROM activist_radar.publication_outbox o
  WHERE o.state = 'eligible' AND o.sequence > c.watermark AND o.sequence < s.sequence
    AND o.sequence >= (SELECT coalesce(max(k.sequence), 0) FROM ar_dispatch.deliveries k)
  ON CONFLICT (sequence) DO UPDATE SET state = EXCLUDED.state WHERE d.state = 'pending';
  INSERT INTO ar_dispatch.deliveries AS d (sequence, release_id, state, attempts) VALUES (s.sequence, s.release_id, 'pending', 1)
  ON CONFLICT (sequence) DO UPDATE SET attempts = d.attempts + 1 WHERE d.release_id = EXCLUDED.release_id AND d.state = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The delivery state does not match the notice'; END IF;
  -- Read the time again, because the work above may have been slow.
  UPDATE ar_dispatch.control SET token = v_token, lease_until = ar_dispatch.server_now() + INTERVAL '30 seconds',
    environment = p_environment, restore_id = p_restore_id, sequence = s.sequence;
  RETURN jsonb_build_object('status', 'send', 'token', v_token, 'sequence', s.sequence, 'releaseId', s.release_id);
END $$;

-- Settles the claimed notice with the receiver's receipt and returns true. Repeating the same call returns false and changes
-- nothing. Anything else raises and leaves the notice pending, for another claim.
CREATE FUNCTION ar_dispatch.notice_acknowledge(p_token UUID, p_receipt JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  c ar_dispatch.control;
  s RECORD;
  v_receipt JSONB;
BEGIN
  PERFORM ar_dispatch.enter();
  SELECT * INTO c FROM ar_dispatch.control FOR UPDATE;
  SELECT receipt INTO v_receipt FROM ar_dispatch.deliveries WHERE token = p_token;
  IF FOUND THEN
    IF v_receipt = p_receipt THEN RETURN FALSE; END IF;
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'This claim was settled with another receipt';
  END IF;
  IF (c.token = p_token AND c.lease_until > ar_dispatch.server_now()) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This is not the open claim';
  END IF;
  -- As at the claim. A denial, rollback, confirmation, freeze, restore or later cutover may have come since.
  SELECT * INTO STRICT s FROM ar_dispatch.served(c.environment, c.restore_id, c.watermark);
  IF s.held IS NOT NULL OR s.sequence <> c.sequence OR s.due IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The claimed notice may no longer be announced: '
      || coalesce(s.held, CASE WHEN s.sequence <> c.sequence THEN 'superseded' ELSE 'not due' END);
  END IF;
  IF p_receipt IS DISTINCT FROM jsonb_build_object('sequence', s.sequence, 'releaseId', s.release_id, 'outcome', p_receipt -> 'outcome')
    OR (p_receipt ->> 'outcome' IN ('advanced', 'duplicate', 'older', 'conflict')) IS NOT TRUE THEN
    RAISE EXCEPTION USING ERRCODE = 'AR004', MESSAGE = 'The receipt does not match the claimed notice';
  END IF;
  IF p_receipt ->> 'outcome' IN ('older', 'conflict') THEN
    RAISE EXCEPTION USING ERRCODE = 'AR003', MESSAGE = 'The receiver did not accept the notice: ' || (p_receipt ->> 'outcome');
  END IF;
  UPDATE ar_dispatch.deliveries SET state = 'delivered', token = p_token, receipt = p_receipt
  WHERE sequence = s.sequence AND release_id = s.release_id AND state = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'The delivery state does not match the notice'; END IF;
  -- That write may have waited until the claim ended. Raising undoes it.
  IF c.lease_until <= ar_dispatch.server_now() THEN RAISE EXCEPTION USING ERRCODE = 'AR001', MESSAGE = 'This is not the open claim'; END IF;
  UPDATE ar_dispatch.control SET token = NULL, lease_until = NULL, environment = NULL, restore_id = NULL, sequence = NULL;
  RETURN TRUE;
END $$;

-- ---------------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------------

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ar_dispatch FROM PUBLIC;

GRANT USAGE ON SCHEMA ar_dispatch TO ar_dispatcher, ar_dispatch_routines;
GRANT EXECUTE ON FUNCTION ar_dispatch.notice_claim(TEXT, TEXT, UUID), ar_dispatch.notice_acknowledge(UUID, JSONB) TO ar_dispatcher;

GRANT EXECUTE ON FUNCTION ar_dispatch.enter(), ar_dispatch.server_now(), ar_dispatch.served(TEXT, TEXT, INTEGER) TO ar_dispatch_routines;
GRANT SELECT, UPDATE (token, lease_until, environment, restore_id, sequence) ON ar_dispatch.control TO ar_dispatch_routines;
GRANT SELECT, INSERT, UPDATE (state, attempts, token, receipt) ON ar_dispatch.deliveries TO ar_dispatch_routines;
GRANT USAGE ON SCHEMA activist_radar TO ar_dispatch_routines;
GRANT EXECUTE ON FUNCTION activist_radar.guest_releases(TEXT), activist_radar.release_ref(TEXT) TO ar_dispatch_routines;
GRANT SELECT (id, environment, frozen_reason) ON activist_radar.publication_control TO ar_dispatch_routines;
GRANT SELECT (id, current_release_id, previous_release_id, sequence) ON activist_radar.served_pointer TO ar_dispatch_routines;
GRANT SELECT (sequence, operation, prior_release_id, new_release_id, state) ON activist_radar.publication_outbox TO ar_dispatch_routines;
GRANT SELECT (release_id, manifest_sha256, checkpoint_sha256) ON activist_radar.release_allows TO ar_dispatch_routines;
GRANT SELECT (release_id) ON activist_radar.release_denials TO ar_dispatch_routines;

CREATE POLICY dispatch_read ON activist_radar.publication_control FOR SELECT TO ar_dispatch_routines USING (TRUE);
CREATE POLICY dispatch_read ON activist_radar.served_pointer FOR SELECT TO ar_dispatch_routines USING (TRUE);
CREATE POLICY dispatch_read ON activist_radar.release_allows FOR SELECT TO ar_dispatch_routines USING (TRUE);
CREATE POLICY dispatch_read ON activist_radar.release_denials FOR SELECT TO ar_dispatch_routines USING (TRUE);
-- A notice that is not confirmed does not exist for these routines, whatever they ask.
CREATE POLICY dispatch_read ON activist_radar.publication_outbox FOR SELECT TO ar_dispatch_routines USING (state = 'eligible');
ALTER TABLE ar_dispatch.control ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_dispatch.deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY dispatch ON ar_dispatch.control TO ar_dispatch_routines USING (TRUE);
CREATE POLICY dispatch ON ar_dispatch.deliveries TO ar_dispatch_routines USING (TRUE);

RESET ROLE;
ALTER FUNCTION ar_dispatch.notice_claim(TEXT, TEXT, UUID) OWNER TO ar_dispatch_routines;
ALTER FUNCTION ar_dispatch.notice_acknowledge(UUID, JSONB) OWNER TO ar_dispatch_routines;
COMMIT;

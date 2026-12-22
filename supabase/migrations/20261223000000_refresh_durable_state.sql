-- Durable refresh state: checkpoints commit in the same transaction as the release pointer, and
-- per-filing failure counts survive failed runs and ephemeral runners.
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

ALTER TABLE activist_radar.release_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE activist_radar.refresh_poison_filings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON activist_radar.release_checkpoints, activist_radar.refresh_poison_filings FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON activist_radar.release_checkpoints, activist_radar.refresh_poison_filings FROM authenticated';
  END IF;
END $$;

-- Persist non-fatal refresh warnings (e.g. deferred 13F archive outages) alongside refresh status.
ALTER TABLE activist_radar.refresh_status
  ADD COLUMN IF NOT EXISTS warnings_json JSONB;

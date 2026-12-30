-- Permissions only. Takes back whatever PUBLIC was given in this schema, and makes the release views follow row security.
-- Grants nothing, and leaves every grant to a named role and all default privileges as they are.
-- Every login has the rights of PUBLIC, and row security does not limit TRUNCATE.
--
-- Repeatable. CREATE OR REPLACE VIEW in the protocol migration resets the option of `protected_releases`, so this must always run after it. A
-- later migration that adds tables or functions, or replaces these views, must do the same for them.

-- Nothing below may run without the two roles it names: the site would lose its reader, or refresh its writer.
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('activist_radar_reader', 'activist_radar_writer')) < 2 THEN
    RAISE EXCEPTION 'activist_radar_reader or activist_radar_writer is missing. Apply 20261224000000_site_access.sql first.';
  END IF;
END $$;

REVOKE ALL ON SCHEMA activist_radar FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA activist_radar FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA activist_radar FROM PUBLIC;

-- The caller now needs its own access to the tables behind a view. The owner and the protocol functions, which run as the
-- owner, still see every row.
ALTER VIEW activist_radar.protected_releases SET (security_invoker = TRUE);
ALTER VIEW activist_radar.unprotected_legacy_releases SET (security_invoker = TRUE);

-- Roles that mirror a production database user on a local or CI Postgres.
-- Apply as a superuser, connected to the scratch database.
-- Re-runnable.
--
-- A production deployment usually migrates and serves as one role that is not
-- a superuser. On RDS that is the master user: NOSUPERUSER, CREATEROLE,
-- CREATEDB, no BYPASSRLS, a member of rds_superuser, and, as the role that
-- runs the migrations, the owner of the database and of every schema and table
-- they create (docs/DEBUGGING.md has the query that shows your own role's attributes).
-- Local and CI databases migrate as the
-- `postgres` superuser, which is why 0084's `SET "app.org_bypass"` function
-- clause (42501 without superuser or GRANT SET ON PARAMETER) passed every
-- check and failed only in production (#565).
--
-- query_owner stands in for that role: run migrations and the app's DB suites
-- as it. query_rds_superuser stands in for rds_superuser with the predefined
-- roles RDS grants it on Postgres 16 (rds_password and rds_replication are
-- RDS-only and grant nothing a migration uses).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'query_rds_superuser') THEN
    CREATE ROLE query_rds_superuser NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'query_owner') THEN
    CREATE ROLE query_owner LOGIN PASSWORD 'query_owner';
  END IF;
END $$;

-- Re-asserted on every run, so an older or hand-edited role can't drift into
-- superuser or RLS bypass and hide the failures this exists to catch.
ALTER ROLE query_owner NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS NOREPLICATION INHERIT;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['pg_checkpoint', 'pg_monitor', 'pg_signal_backend', 'pg_use_reserved_connections'] LOOP
    -- pg_checkpoint is Postgres 15+, pg_use_reserved_connections 16+.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT %I TO query_rds_superuser', r);
    END IF;
  END LOOP;
END $$;

GRANT query_rds_superuser TO query_owner;

-- On RDS the master user owns the database it was created with.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO query_owner', current_database());
END $$;

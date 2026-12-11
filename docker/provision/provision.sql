-- Idempotent provisioning for the Capture service. Safe to run any number of times.
-- Run by the db-provision compose service as the bootstrap admin (the Postgres superuser).
-- Passwords are read from the container environment, never written in this file.

-- Keep passwords out of the server log: a failing ALTER ROLE ... PASSWORD must not log its statement.
-- Session-level settings; changing them needs superuser (the bootstrap admin is one).
SET log_min_error_statement = 'panic';
SET log_statement = 'none';
-- Abort if the settings did not take effect (the message names no value).
DO $$
BEGIN
  IF current_setting('log_min_error_statement') <> 'panic'
     OR current_setting('log_statement') <> 'none' THEN
    RAISE EXCEPTION 'statement logging safeguards were not applied';
  END IF;
END
$$;

\getenv migrator_pw CAPTURE_MIGRATOR_PASSWORD
\getenv runtime_pw CAPTURE_RUNTIME_PASSWORD

-- Roles: created only if missing, password re-applied on every run.
SELECT format('CREATE ROLE capture_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capture_migrator') \gexec
SELECT format('CREATE ROLE capture_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capture_runtime') \gexec

SELECT format('ALTER ROLE capture_migrator WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'migrator_pw') \gexec
SELECT format('ALTER ROLE capture_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'runtime_pw') \gexec

-- Databases: created only if missing, owned by capture_migrator.
SELECT 'CREATE DATABASE capture_db OWNER capture_migrator'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'capture_db') \gexec
SELECT 'CREATE DATABASE capture_test_db OWNER capture_migrator'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'capture_test_db') \gexec

ALTER DATABASE capture_db OWNER TO capture_migrator;
ALTER DATABASE capture_test_db OWNER TO capture_migrator;

REVOKE ALL ON DATABASE capture_db FROM PUBLIC;
REVOKE ALL ON DATABASE capture_test_db FROM PUBLIC;
GRANT CONNECT ON DATABASE capture_db TO capture_migrator, capture_runtime;
GRANT CONNECT ON DATABASE capture_test_db TO capture_migrator, capture_runtime;

-- Per-database schema privileges.
\connect capture_db
-- New session: re-apply the logging safeguards (no passwords are used below, kept for safety).
SET log_min_error_statement = 'panic';
SET log_statement = 'none';
ALTER SCHEMA public OWNER TO capture_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO capture_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO capture_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO capture_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capture_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO capture_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capture_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO capture_runtime;

\connect capture_test_db
SET log_min_error_statement = 'panic';
SET log_statement = 'none';
ALTER SCHEMA public OWNER TO capture_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO capture_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO capture_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO capture_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capture_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO capture_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE capture_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO capture_runtime;

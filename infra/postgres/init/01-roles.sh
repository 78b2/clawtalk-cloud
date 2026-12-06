#!/usr/bin/env bash
# Creates the two AZID TALK database roles and databases (spec 19 §5.1, ADR-0003).
# Runs once, on an empty data volume, from /docker-entrypoint-initdb.d (re-init with `docker compose down -v`).
#
# - azid_owner: owns the schema and runs migrations. Not a superuser (superusers bypass RLS even with FORCE).
#   CREATEDB is only for the Prisma shadow database in dev.
# - azid_app: the runtime role. NOSUPERUSER, NOBYPASSRLS, NOINHERIT, no memberships, owns nothing.
# - azid_lookup (Sprint 3, spec 21 D15): NOLOGIN, NOBYPASSRLS. Owns only the two pre-auth SECURITY DEFINER
#   functions (auth_login_lookup, tenant_id_by_slug) and reads through `lookup_read` policies TO azid_lookup.
#   azid_owner is a member WITH INHERIT FALSE, SET TRUE: SET lets the migration run
#   `ALTER FUNCTION ... OWNER TO azid_lookup`; INHERIT FALSE keeps the `lookup_read` policies (which match
#   every role that inherits azid_lookup) from applying to the owner, so the owner still sees 0 rows with no
#   tenant context. Existing volumes get the same role from `pnpm db:roles` (scripts/db-roles-upgrade.mjs).
#
# Passwords come from the environment and reach SQL only as psql variables (:'owner_pw'), never interpolated
# into the SQL text by the shell.
set -Eeo pipefail

: "${AZID_OWNER_PASSWORD:?AZID_OWNER_PASSWORD is required}"
: "${AZID_APP_PASSWORD:?AZID_APP_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" \
  --dbname postgres \
  --set owner_pw="${AZID_OWNER_PASSWORD}" \
  --set app_pw="${AZID_APP_PASSWORD}" <<'SQL'
CREATE ROLE azid_owner LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOCREATEROLE NOBYPASSRLS CREATEDB;
CREATE ROLE azid_app   LOGIN PASSWORD :'app_pw'   NOSUPERUSER NOCREATEROLE NOBYPASSRLS NOCREATEDB NOINHERIT;
CREATE ROLE azid_lookup NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS NOCREATEDB NOINHERIT;
GRANT azid_lookup TO azid_owner WITH INHERIT FALSE, SET TRUE;

CREATE DATABASE azidtalk      OWNER azid_owner;
CREATE DATABASE azidtalk_test OWNER azid_owner;

REVOKE CONNECT ON DATABASE azidtalk, azidtalk_test FROM PUBLIC;
GRANT  CONNECT ON DATABASE azidtalk, azidtalk_test TO azid_owner, azid_app;

-- The app roles have no business in the maintenance databases either (superusers still connect).
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
SQL

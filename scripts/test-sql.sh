#!/usr/bin/env bash
# Applies supabase/migrations to a throwaway Postgres + pgvector and runs test/sql/*.sql.
# Uses $DATABASE_URL when set (CI service container); otherwise starts a temporary
# local cluster with initdb (needs PostgreSQL 16 binaries and the pgvector package).
set -euo pipefail
cd "$(dirname "$0")/.."

cleanup() { :; }
if [[ -z "${DATABASE_URL:-}" ]]; then
  PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
  [[ -x "$PGBIN/initdb" ]] || { echo "No DATABASE_URL and no local PostgreSQL found" >&2; exit 1; }
  TMP="$(mktemp -d)"
  RUN_AS=()
  if [[ "$(id -u)" == "0" ]]; then chown postgres "$TMP"; RUN_AS=(runuser -u postgres --); fi
  "${RUN_AS[@]}" "$PGBIN/initdb" -D "$TMP/data" -U postgres -A trust >/dev/null
  "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$TMP/data" -o "-k $TMP -p 54329 -c listen_addresses=''" -l "$TMP/log" -w start >/dev/null
  cleanup() { "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$TMP/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"; }
  DATABASE_URL="postgresql://postgres@/postgres?host=$TMP&port=54329"
fi
trap cleanup EXIT

for f in supabase/migrations/*.sql; do
  psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 -f "$f" >/dev/null
done
for f in test/sql/*.sql; do
  psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 -f "$f"
done

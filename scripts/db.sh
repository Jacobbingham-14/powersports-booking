#!/usr/bin/env bash
# ============================================================
# Local database lifecycle for development and CI.
#
#   scripts/db.sh reset   drop, recreate, apply shim + every migration
#   scripts/db.sh seed    apply supabase/seed/seed.sql on top
#   scripts/db.sh psql    interactive shell
#
# CI runs `reset` against a service container; developers run it
# against a throwaway cluster. Either way the SAME files in
# supabase/migrations/ are applied in filename order, which is the
# whole point: nothing about this database exists only in a
# dashboard.
# ============================================================
set -euo pipefail

export LC_ALL=${LC_ALL:-C}

PGHOST=${PGHOST:-127.0.0.1}
PGPORT=${PGPORT:-55432}
PGUSER=${PGUSER:-postgres}
PGDATABASE=${PGDATABASE:-powersports}
export PGHOST PGPORT PGUSER

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PSQL="${PSQL_BIN:-psql}"

run() { "$PSQL" -v ON_ERROR_STOP=1 -q -X -d "$PGDATABASE" "$@"; }

case "${1:-reset}" in
  reset)
    "$PSQL" -X -q -d postgres -v ON_ERROR_STOP=1 \
      -c "drop database if exists $PGDATABASE with (force);" \
      -c "create database $PGDATABASE;"
    run -f "$ROOT/supabase/local/00_platform_shim.sql"
    for f in "$ROOT"/supabase/migrations/*.sql; do
      echo "  → $(basename "$f")"
      run -f "$f"
    done
    echo "database ready: $PGDATABASE"
    ;;
  seed)
    run -f "$ROOT/supabase/seed/seed.sql"
    echo "seeded"
    ;;
  psql)
    shift
    "$PSQL" -X -d "$PGDATABASE" "$@"
    ;;
  *)
    echo "usage: scripts/db.sh {reset|seed|psql}" >&2
    exit 2
    ;;
esac

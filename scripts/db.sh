#!/usr/bin/env bash
# ============================================================
# Database lifecycle.
#
#   scripts/db.sh reset          drop, recreate, apply shim + every migration
#   scripts/db.sh seed           apply supabase/seed/seed.sql on top
#   scripts/db.sh push           apply migrations to a REMOTE project
#   scripts/db.sh seed-remote    seed a remote project
#   scripts/db.sh psql           interactive shell
#
# `reset` and `seed` run against a local throwaway cluster (CI uses a
# service container). `push` runs against $DATABASE_URL — a real
# Supabase project — and never drops anything.
#
# Either way the SAME files in supabase/migrations/ are applied in
# filename order, which is the whole point: nothing about this
# database exists only in a dashboard.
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
run_remote() { "$PSQL" -v ON_ERROR_STOP=1 -q -X -d "$DATABASE_URL" "$@"; }

# `reset` DROPS A DATABASE. Refuse to point it at anything that is not
# obviously a local throwaway — the cost of getting this wrong once is
# far higher than the cost of the check.
assert_local() {
  case "$PGHOST" in
    127.0.0.1|localhost|::1|/*) ;;
    *)
      echo "refusing to reset a non-local host: $PGHOST" >&2
      echo "use 'scripts/db.sh push' for a remote project." >&2
      exit 1
      ;;
  esac
}

require_remote_url() {
  if [ -z "${DATABASE_URL:-}" ]; then
    cat >&2 <<'MSG'
DATABASE_URL is not set.

Supabase dashboard → Project Settings → Database → Connection string → URI.
Use the SESSION pooler string (port 5432); the transaction pooler cannot
run migrations.

  export DATABASE_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'
MSG
    exit 1
  fi
}

case "${1:-reset}" in
  reset)
    assert_local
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
    assert_local
    run -f "$ROOT/supabase/seed/seed.sql"
    echo "seeded"
    ;;

  push)
    require_remote_url
    # No shim: a real project already has the auth schema and the
    # anon / authenticated / service_role roles.
    for f in "$ROOT"/supabase/migrations/*.sql; do
      echo "  → $(basename "$f")"
      run_remote -f "$f"
    done
    echo "migrations applied to the remote project"
    ;;

  seed-remote)
    require_remote_url
    echo "This inserts demo staff, a demo fleet and demo bookings."
    run_remote -f "$ROOT/supabase/seed/seed.sql"
    echo "seeded"
    ;;

  psql)
    shift
    if [ -n "${DATABASE_URL:-}" ]; then
      "$PSQL" -X -d "$DATABASE_URL" "$@"
    else
      "$PSQL" -X -d "$PGDATABASE" "$@"
    fi
    ;;

  *)
    echo "usage: scripts/db.sh {reset|seed|push|seed-remote|psql}" >&2
    exit 2
    ;;
esac

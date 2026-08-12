#!/bin/sh
# Loads DATABASE_URL from .env (if present) and applies schema.sql + seed.sql.
set -e
cd "$(dirname "$0")/.."

if [ -z "$DATABASE_URL" ] && [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set (checked .env and the environment)" >&2
  exit 1
fi

psql "$DATABASE_URL" -f db/schema.sql
psql "$DATABASE_URL" -f db/seed.sql

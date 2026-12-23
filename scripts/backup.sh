#!/bin/sh
# Hace una copia de la base ahora mismo, en la carpeta de copias.
set -eu
cd "$(dirname "$0")/.."
stamp=$(date +%F-%H%M%S)
docker compose exec -T backup sh -c "pg_dump --no-owner | gzip > /copias/base-$stamp.sql.gz && ls -la /copias/base-$stamp.sql.gz"

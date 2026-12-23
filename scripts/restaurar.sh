#!/bin/sh
# Restaura la base desde una copia.  Uso: scripts/restaurar.sh copias/base-2026-12-21-0300.sql.gz
# BORRA todo lo que haya en la base actual: pide confirmación.
set -eu
cd "$(dirname "$0")/.."
file=${1:?Uso: scripts/restaurar.sh <copia.sql.gz>}
[ -f "$file" ] || { echo "No existe $file" >&2; exit 1; }
if [ "${CONFIRMAR:-}" != "si" ]; then
  printf 'Se va a REEMPLAZAR la base actual por %s. Escribí "si" para seguir: ' "$file"
  read -r answer; [ "$answer" = "si" ] || { echo "Cancelado."; exit 1; }
fi
docker compose stop app
docker compose exec -T db psql -U tienda -d postgres -v ON_ERROR_STOP=1 -c "drop database if exists tienda with (force)" -c "create database tienda owner tienda"
gunzip -c "$file" | docker compose exec -T db psql -U tienda -d tienda -v ON_ERROR_STOP=1 -q >/dev/null
docker compose start app
echo "Base restaurada desde $file"

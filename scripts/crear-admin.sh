#!/bin/sh
# Crea un usuario del panel o le cambia la contraseña.  Uso: scripts/crear-admin.sh correo@ejemplo.com
set -eu
cd "$(dirname "$0")/.."
email=${1:?Uso: scripts/crear-admin.sh correo@ejemplo.com}
if [ -z "${ADMIN_PASSWORD:-}" ]; then
  printf 'Contraseña para %s (mínimo 10 caracteres): ' "$email"
  stty -echo 2>/dev/null || true; read -r ADMIN_PASSWORD; stty echo 2>/dev/null || true; echo
fi
printf '%s\n' "$ADMIN_PASSWORD" | docker compose exec -T app deno run --cached-only --allow-net --allow-env --allow-read=/app,/deno-dir crear-admin.ts "$email"

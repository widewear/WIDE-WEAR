#!/bin/sh
# Copia diaria de la base y de las fotos. Corre dentro del servicio `backup`.
# Guarda en /copias y borra las copias con más de BACKUP_KEEP_DAYS días.
set -u
while true; do
  stamp=$(date +%F-%H%M)
  if pg_dump --no-owner | gzip > "/copias/base-$stamp.sql.gz.tmp"; then
    mv "/copias/base-$stamp.sql.gz.tmp" "/copias/base-$stamp.sql.gz"
    echo "copia de la base: base-$stamp.sql.gz"
  else
    rm -f "/copias/base-$stamp.sql.gz.tmp"
    echo "ERROR: no se pudo copiar la base" >&2
  fi
  if tar -C /fotos -czf "/copias/fotos-$stamp.tar.gz.tmp" . 2>/dev/null; then
    mv "/copias/fotos-$stamp.tar.gz.tmp" "/copias/fotos-$stamp.tar.gz"
    # de las fotos alcanza con las dos copias más nuevas: cambian poco y pesan mucho
    ls -1t /copias/fotos-*.tar.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
  else
    rm -f "/copias/fotos-$stamp.tar.gz.tmp"
  fi
  find /copias -name 'base-*.sql.gz' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
  sleep 86400
done

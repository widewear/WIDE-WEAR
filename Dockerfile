# Servidor de la tienda: API, tienda y panel.
FROM denoland/deno:2.9.9

WORKDIR /app
COPY server/deno.json server/
COPY server/ server/
COPY web/ web/
COPY db/migrations/ db/migrations/
RUN cd server && deno cache main.ts crear-admin.ts \
 && mkdir -p /data/fotos && chown -R deno:deno /data/fotos /deno-dir

USER deno
ENV PHOTOS_DIR=/data/fotos PORT=8000
EXPOSE 8000
WORKDIR /app/server
CMD ["run", "--cached-only", "--allow-net", "--allow-env", "--allow-read=/app,/data/fotos,/deno-dir", "--allow-write=/data/fotos", "main.ts"]

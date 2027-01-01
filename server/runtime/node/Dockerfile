# Assemble only the audited bundle produced by npm run vps:build.
FROM node:24-bookworm-slim
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data ENV_FILE=/config/ardelva.env NODE_ENV=production
# Only the fixed analytics worker and operator imports use the standard library.
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir /data /config && chown node:node /data && touch /data/.volume
COPY --chown=node:node dist/vps/ /app/
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","server.mjs"]

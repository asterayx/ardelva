# Assemble only the audited bundle produced by npm run vps:build.
FROM node:24-bookworm-slim
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data ENV_FILE=/config/ardelva.env NODE_ENV=production
# The official-source converters run in the application, never in user Python sessions.
COPY dist/vps/knowledge/requirements.txt /tmp/knowledge-requirements.txt
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv poppler-utils ca-certificates \
    && python3 -m venv /opt/knowledge \
    && /opt/knowledge/bin/pip install --no-cache-dir --only-binary=:all: -r /tmp/knowledge-requirements.txt \
    && rm -rf /var/lib/apt/lists/* /tmp/knowledge-requirements.txt
ENV PATH="/opt/knowledge/bin:${PATH}"
RUN mkdir /data /config && chown node:node /data && touch /data/.volume
COPY --chown=node:node dist/vps/ /app/
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","server.mjs"]

ARG WORKER=ardelva-sandbox:local
FROM node:24-bookworm-slim AS node
FROM ${WORKER}
USER 0:0
WORKDIR /
ENV HOME=/root
RUN --mount=type=bind,from=node,source=/usr/local/bin/node,target=/node \
    --mount=type=bind,source=runtime/node/sandbox,target=/src \
    install -m 0555 /node /usr/local/bin/node && \
    install -m 0444 /src/broker.mjs /src/files.py /src/runner.py /src/resident.mjs /opt/ && \
    rmdir /workspace && ln -s /pool/current/files /workspace && \
    python3 -I -c "import ctypes; ctypes.CDLL('libseccomp.so.2')"
CMD ["node","/opt/broker.mjs"]

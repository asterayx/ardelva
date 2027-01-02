FROM docker:28-cli AS cli
FROM node:24-bookworm-slim
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY runtime/node/sandbox/broker.mjs /opt/broker.mjs
ENV HOME=/tmp
CMD ["node","/opt/broker.mjs"]

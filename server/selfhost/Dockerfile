# syntax=docker/dockerfile:1
# Ardelva 私有化部署镜像：网页、Agent、记忆、对话、文件都在这一个容器里，跑的是和云端版同一份构建产物。
# 代码沙盒（run_python、附件 OCR、导出 PDF）由它通过挂进来的 /var/run/docker.sock 在宿主机的 Docker 里另起容器。
#
# 构建（在 server/ 目录）：docker build -f selfhost/Dockerfile -t ardelva-server .
# 运行：见 selfhost/compose.yaml 和 selfhost/README.md「用 Docker 部署」
# 构建机走 TLS 检查代理时：加 --secret id=extra_ca,src=<ca.pem>（正常构建不需要）

FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca npm_config_cafile=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund --loglevel=error
COPY . .
# 版本号（侧栏「服务器」版本、/version.json）：镜像里没有 .git，由构建参数传入（npm run selfhost:image 自动填当前提交）
ARG BUILD_HASH=""
RUN npm run build
# 运行时只需要 wrangler 和 miniflare（启动 workerd）；沿用 package-lock.json 里锁定的版本
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca npm_config_cafile=/run/secrets/extra_ca; fi; \
    mkdir /runtime && cp package-lock.json /runtime/ && cd /runtime && \
    node -e 'const p=require("/app/package.json"),d=p.devDependencies;require("fs").writeFileSync("package.json",JSON.stringify({name:p.name,private:true,type:"module",dependencies:{wrangler:d.wrangler,miniflare:d.miniflare}}))' && \
    npm install --omit=dev --no-audit --no-fund --loglevel=error

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini openssl python3 \
    && rm -rf /var/lib/apt/lists/*
# 只要 Docker 命令行（构建和启动沙盒镜像），守护进程用宿主机的
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
WORKDIR /app
COPY --from=build /runtime/package.json ./package.json
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/wrangler.jsonc ./wrangler.jsonc
COPY --from=build /app/selfhost ./selfhost
COPY --from=build /app/sandbox ./sandbox
ENV DATA_DIR=/data HOST=0.0.0.0 PORT=8787 NODE_ENV=production
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m CMD node -e 'fetch("http://127.0.0.1:"+process.env.PORT+"/api/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'
ENTRYPOINT ["tini", "-g", "--", "sh", "/app/selfhost/docker-entrypoint.sh"]

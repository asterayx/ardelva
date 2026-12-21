#!/bin/sh
# 启动器通过 WRANGLER_DOCKER_BIN 让 wrangler 调用这个脚本，而不是直接调用 docker。
# wrangler 本地构建、拉取沙盒镜像时固定传 --platform linux/amd64（Cloudflare Containers 只跑 x86），
# 这里换成 SANDBOX_PLATFORM（启动器按宿主机 Docker 的架构设置）：ARM 服务器、Apple 芯片的 Mac 上沙盒原生运行，不用模拟。
# 其余参数原样交给 ARDELVA_DOCKER_BIN（默认 docker）。
platform="${SANDBOX_PLATFORM:-linux/amd64}"
prev=""
for arg; do
  shift
  case "$prev|$arg" in
    "--platform|linux/amd64") arg="$platform" ;;
    *"|--platform=linux/amd64") arg="--platform=$platform" ;;
  esac
  set -- "$@" "$arg"
  prev="$arg"
done
exec "${ARDELVA_DOCKER_BIN:-docker}" "$@"

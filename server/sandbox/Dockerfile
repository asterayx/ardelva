# run_python 工具的沙箱镜像（Cloudflare Containers，由 src/tools/sandbox-do.ts 里的 Sandbox Durable Object 启动）
# sandbox-shim 是 @cloudflare/sandbox 的 Files 在容器里调用的辅助程序，标签和源码版本要和 package.json 里安装的版本一致
# 云端（Cloudflare Containers 只跑 x86）和 x86 的私有化部署用官方镜像里编译好的；
# Cloudflare 只发布 x86 版本，arm64（ARM 服务器、Apple 芯片的 Mac 上的私有化部署）用同一版本的源码照官方的方法编译
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools-amd64

FROM alpine:3.24 AS sandbox-tools-arm64
# @cloudflare/sandbox@1.0.3 的提交（github.com/cloudflare/sandbox-sdk，images/sandbox-tools/Dockerfile 的 build 阶段）
ARG SANDBOX_SDK_COMMIT=643233e5159d5d9d184f50196c8294f451745004
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export SSL_CERT_FILE=/run/secrets/extra_ca GIT_SSL_CAINFO=/run/secrets/extra_ca CARGO_HTTP_CAINFO=/run/secrets/extra_ca; fi; \
    apk add --no-cache binutils build-base cargo rust git \
    && git init -q /src && cd /src \
    && git fetch -q --depth 1 https://github.com/cloudflare/sandbox-sdk "$SANDBOX_SDK_COMMIT" && git checkout -q FETCH_HEAD \
    && cargo rustc --release --locked --package sandbox-tools --bin sandbox-shim -- -C target-feature=+crt-static \
    && install -D target/release/sandbox-shim /usr/local/bin/sandbox-shim \
    && ! readelf -l /usr/local/bin/sandbox-shim | grep -F INTERP \
    && rm -rf /src /root/.cargo

FROM sandbox-tools-${TARGETARCH} AS sandbox-tools

FROM python:3.12-slim-bookworm AS python-base

# 可选：构建机走 TLS 检查代理时，用 --secret id=extra_ca,src=<ca.pem> 传入根证书（正常构建不需要）
# 中文字体：fonts-noto-cjk（matplotlib 图表里的中文标签）
# tesseract：附件处理时识别扫描页和图片里的文字（src/attach）
# ffmpeg：会议导入的音频切成 30 秒一段再转写（src/meetings/audio.ts）
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/extra.crt && update-ca-certificates; fi; \
    apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk fonts-dejavu-core tesseract-ocr tesseract-ocr-chi-sim ffmpeg \
    && rm -rf /var/lib/apt/lists/*

RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export PIP_CERT=/run/secrets/extra_ca; fi; \
    pip install --no-cache-dir \
      numpy pandas matplotlib openpyxl xlrd seaborn scipy tabulate pymupdf pillow-heif python-pptx python-docx pyyaml

# matplotlib 配置：无界面后端 + 中文字体；构建时预先生成字体缓存，避免每次运行都重新扫描
ENV MPLCONFIGDIR=/opt/mplconfig MPLBACKEND=Agg PYTHONIOENCODING=utf-8 LANG=C.UTF-8
COPY matplotlibrc /opt/mplconfig/matplotlibrc
RUN python3 -c "import matplotlib.pyplot as plt, matplotlib.font_manager as fm; print(fm.findfont('Noto Sans CJK SC'))" \
    && chmod -R a+rwX /opt/mplconfig

# 导出 PDF：Playwright 自带的无界面 Chromium 打开网页端的排版页生成 PDF（src/notes/pdf.ts）
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export PIP_CERT=/run/secrets/extra_ca NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pip install --no-cache-dir playwright==1.63.0 \
    && playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && chmod -R a+rX /opt/pw-browsers

FROM python-base AS cloudflare
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN mkdir -p /workspace/input /workspace/output
WORKDIR /workspace
# 网页端的构建结果（npm run build 时从 dist/client 复制到 sandbox/print-web）：排版页、字体、脚本。放最后，网页改动只重建这一层
COPY print-web /opt/print-web
# 构建机可能使用 umask 0077。无特权的本地沙盒也需要读取这些静态资源。
RUN chmod -R a+rX /opt/print-web
CMD ["sleep", "infinity"]

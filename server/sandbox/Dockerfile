# run_python 工具的沙箱镜像（Cloudflare Containers，由 src/tools/sandbox-do.ts 里的 Sandbox Durable Object 启动）
# sandbox-shim 是 @cloudflare/sandbox 的 Files 在容器里调用的辅助程序，标签要和 package.json 里安装的版本一致
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM python:3.12-slim-bookworm

# 可选：构建机走 TLS 检查代理时，用 --secret id=extra_ca,src=<ca.pem> 传入根证书（正常构建不需要）
# 中文字体：fonts-noto-cjk（matplotlib 图表里的中文标签）
# tesseract：附件处理时识别扫描页和图片里的文字（src/attach）
RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/extra.crt && update-ca-certificates; fi; \
    apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk fonts-dejavu-core tesseract-ocr tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/*

RUN --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export PIP_CERT=/run/secrets/extra_ca; fi; \
    pip install --no-cache-dir \
      numpy pandas matplotlib openpyxl xlrd seaborn scipy tabulate pymupdf pillow-heif

# matplotlib 配置：无界面后端 + 中文字体；构建时预先生成字体缓存，避免每次运行都重新扫描
ENV MPLCONFIGDIR=/opt/mplconfig MPLBACKEND=Agg PYTHONIOENCODING=utf-8 LANG=C.UTF-8
COPY matplotlibrc /opt/mplconfig/matplotlibrc
RUN python3 -c "import matplotlib.pyplot as plt, matplotlib.font_manager as fm; print(fm.findfont('Noto Sans CJK SC'))" \
    && chmod -R a+rwX /opt/mplconfig

COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN mkdir -p /workspace/input /workspace/output
WORKDIR /workspace
CMD ["sleep", "infinity"]

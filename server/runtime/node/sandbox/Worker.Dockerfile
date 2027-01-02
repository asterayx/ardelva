FROM ardelva-python:base
ENV HOME=/workspace PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
COPY --chmod=0444 runtime/node/sandbox/files.py /opt/files.py
COPY --chmod=0555 dist/vps/client /opt/print-web
USER 65534:65534
WORKDIR /workspace
CMD ["sleep","3600"]

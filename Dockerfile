ARG REGISTRY=docker.m.daocloud.io
FROM ${REGISTRY}/library/node:20-alpine AS frontend-build
WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json* ./
RUN npm install --registry=https://registry.npmmirror.com --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM ${REGISTRY}/library/centos:7 AS vgpu-abi

FROM ${REGISTRY}/library/python:3.11-slim AS vgpu-build
WORKDIR /vgpu
RUN for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do \
      if [ -f "$f" ]; then \
        sed -i \
          -e 's|deb.debian.org/debian-security|mirrors.aliyun.com/debian-security|g' \
          -e 's|security.debian.org/debian-security|mirrors.aliyun.com/debian-security|g' \
          -e 's|deb.debian.org|mirrors.aliyun.com|g' \
          -e 's|security.debian.org|mirrors.aliyun.com|g' "$f" || true; \
      fi; \
    done \
    && apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY backend/vgpu/libvgpu.c /vgpu/libvgpu.c
# Link against the CentOS ABI so dlvsym binds to libdl on older guests.
COPY --from=vgpu-abi /lib64/libdl-2.17.so /vgpu/abi/libdl.so.2
COPY --from=vgpu-abi /lib64/libc-2.17.so /vgpu/abi/libc.so.6
COPY --from=vgpu-abi /lib64/ld-2.17.so /vgpu/abi/ld-linux-x86-64.so.2
RUN gcc -shared -fPIC -O2 -Wall -nostdlib -Wl,-z,defs -L/vgpu/abi \
    -o /vgpu/lib706vgpu.so /vgpu/libvgpu.c -l:libdl.so.2 -l:libc.so.6 -l:ld-linux-x86-64.so.2

FROM ${REGISTRY}/library/python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai
WORKDIR /app

# 切换到阿里云 Debian 源（服务器无海外出口）
RUN for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do \
      if [ -f "$f" ]; then \
        sed -i \
          -e 's|deb.debian.org/debian-security|mirrors.aliyun.com/debian-security|g' \
          -e 's|security.debian.org/debian-security|mirrors.aliyun.com/debian-security|g' \
          -e 's|deb.debian.org|mirrors.aliyun.com|g' \
          -e 's|security.debian.org|mirrors.aliyun.com|g' "$f" || true; \
      fi; \
    done \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl iproute2 iputils-ping \
    && rm -rf /var/lib/apt/lists/*

COPY backend/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --index-url https://pypi.tuna.tsinghua.edu.cn/simple -r /app/requirements.txt

COPY backend/ /app/
COPY --from=vgpu-build /vgpu/lib706vgpu.so /app/vgpu/lib706vgpu.so
COPY --from=frontend-build /frontend/dist /app/frontend_dist

EXPOSE 80
# host 网络下直接监听宿主机端口；如 80 被占用可在 .env 设置 API_PORT 更换平台端口
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${API_PORT:-80}"]

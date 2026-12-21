#!/bin/sh
# 在服务器上构建预装 GNOME 桌面的镜像（Ubuntu 24.04 / 22.04 / CentOS 7 / Rocky Linux 9）
# 用法：
#   sh deploy/desktop/build.sh                # 构建全部 4 个桌面镜像
#   sh deploy/desktop/build.sh centos7 rocky9 # 仅构建指定版本（可选：24.04 22.04 centos7 rocky9）
set -e
cd "$(dirname "$0")/../.."
REG="${PRESET_REGISTRY:-docker.m.daocloud.io}"

TARGETS="$*"
[ -n "$TARGETS" ] || TARGETS="24.04 22.04 centos7 rocky9"

for target in $TARGETS; do
  case "$target" in
    24.04)
      echo "building workshop706/desktop:24.04 ..."
      docker build \
        --build-arg BASE_IMAGE="${REG}/library/ubuntu:24.04" \
        --build-arg CODENAME=noble \
        -t workshop706/desktop:24.04 deploy/desktop
      ;;
    22.04)
      echo "building workshop706/desktop:22.04 ..."
      docker build \
        --build-arg BASE_IMAGE="${REG}/library/ubuntu:22.04" \
        --build-arg CODENAME=jammy \
        -t workshop706/desktop:22.04 deploy/desktop
      ;;
    centos7)
      echo "building workshop706/desktop:centos7 ..."
      docker build \
        -f deploy/desktop/Dockerfile.centos7 \
        --build-arg BASE_IMAGE="${REG}/library/centos:7" \
        -t workshop706/desktop:centos7 deploy/desktop
      ;;
    rocky9)
      echo "building workshop706/desktop:rocky9 ..."
      docker build \
        -f deploy/desktop/Dockerfile.rocky9 \
        --build-arg BASE_IMAGE="${REG}/library/rockylinux:9" \
        -t workshop706/desktop:rocky9 deploy/desktop
      ;;
    *)
      echo "unknown target: $target (expected: 24.04 | 22.04 | centos7 | rocky9)" >&2
      exit 1
      ;;
  esac
done

echo "built targets: $TARGETS"

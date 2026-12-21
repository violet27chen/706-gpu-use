ARG BASE_IMAGE=docker.m.daocloud.io/library/ubuntu:24.04
FROM ${BASE_IMAGE}

# jammy=22.04 / noble=24.04
ARG CODENAME=noble

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 国内镜像源（与实例初始化脚本一致，服务器无海外出口）
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources \
    && printf 'deb http://mirrors.ustc.edu.cn/ubuntu %s main universe\ndeb http://mirrors.ustc.edu.cn/ubuntu %s-security main universe\ndeb http://mirrors.ustc.edu.cn/ubuntu %s-updates main universe\n' "$CODENAME" "$CODENAME" "$CODENAME" > /etc/apt/sources.list \
    && apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        openssh-server \
        ubuntu-session ubuntu-settings gnome-shell-extension-ubuntu-dock \
        yaru-theme-gtk yaru-theme-icon yaru-theme-sound ubuntu-wallpapers \
        gnome-terminal nautilus gnome-control-center gnome-text-editor \
        fonts-noto-cjk fonts-dejavu-core xdg-user-dirs \
        xvfb x11vnc novnc websockify dbus-x11 x11-xserver-utils \
        procps sudo

# Ubuntu 字体（终端等宽字体）、NetworkManager（让 GNOME 显示已联网）与常用网络工具
RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        fonts-ubuntu network-manager iproute2 curl iputils-ping ca-certificates \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

COPY setup-desktop.sh /tmp/setup-desktop.sh
COPY 706-start-desktop /usr/local/bin/706-start-desktop
RUN chmod +x /tmp/setup-desktop.sh /usr/local/bin/706-start-desktop \
    && /tmp/setup-desktop.sh \
    && rm -f /tmp/setup-desktop.sh \
    && fc-cache -f \
    && glib-compile-schemas /usr/share/glib-2.0/schemas \
    && rm -f /etc/ssh/ssh_host_* /etc/706-credentials /var/log/706-* \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

CMD ["/bin/bash"]

ARG BASE_IMAGE
FROM ${BASE_IMAGE}

COPY backend/app/install_rpm_ssh.sh /tmp/install_rpm_ssh.sh
RUN . /etc/os-release \
    && . /tmp/install_rpm_ssh.sh \
    && if command -v dnf >/dev/null; then manager=dnf; else manager=yum; fi \
    && install_rpm_ssh "$manager" "$ID" "$VERSION_ID" \
    && "$manager" clean all \
    && rm -f /tmp/install_rpm_ssh.sh /etc/ssh/ssh_host_*

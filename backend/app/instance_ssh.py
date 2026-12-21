from __future__ import annotations

import paramiko

from . import config
from .models import Instance


def connect(instance: Instance) -> paramiko.SSHClient:
    address = (instance.ip_address or "").strip()
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        ssh.connect(
            hostname=address or config.SFTP_HOST,
            port=config.INSTANCE_SSH_PORT if address else instance.ssh_port,
            username=instance.ssh_user or "root",
            password=instance.ssh_password,
            timeout=8,
            banner_timeout=6,
            auth_timeout=8,
            channel_timeout=8,
            allow_agent=False,
            look_for_keys=False,
        )
    except Exception:
        ssh.close()
        raise
    return ssh

install_rpm_ssh() {
  manager="$1"
  distro="$2"
  version="$3"
  packages="openssh-server openssh-clients passwd"

  case "$distro:$version" in
    centos:7|centos:7.*)
      mirrors="https://mirrors.ustc.edu.cn/centos-vault/7.9.2009 https://repo.huaweicloud.com/centos-vault/7.9.2009 https://mirrors.aliyun.com/centos-vault/7.9.2009"
      signing_key="RPM-GPG-KEY-CentOS-7"
      primary='os/$basearch/'
      secondary='updates/$basearch/'
      ;;
    rocky:9|rocky:9.*)
      mirrors="https://mirrors.ustc.edu.cn/rocky/9 https://repo.huaweicloud.com/rockylinux/9 https://mirrors.aliyun.com/rockylinux/9"
      signing_key="RPM-GPG-KEY-Rocky-9"
      primary='BaseOS/$basearch/os/'
      secondary='AppStream/$basearch/os/'
      ;;
    *)
      timeout 180 "$manager" -y --setopt=timeout=10 --setopt=retries=1 install $packages
      return $?
      ;;
  esac

  if [ "$distro" = "rocky" ] && timeout 75 "$manager" -y --setopt=timeout=10 --setopt=retries=1 install $packages; then
    return 0
  fi
  repo_dir=$(mktemp -d) || return 1
  for mirror in $mirrors; do
    printf 'Installing OpenSSH via %s\n' "$mirror"
    cat > "$repo_dir/706-ssh.repo" <<EOF
[706-ssh-base]
name=706 OpenSSH base
baseurl=$mirror/$primary
enabled=1
gpgcheck=1
gpgkey=file:///etc/pki/rpm-gpg/$signing_key

[706-ssh-updates]
name=706 OpenSSH updates
baseurl=$mirror/$secondary
enabled=1
gpgcheck=1
gpgkey=file:///etc/pki/rpm-gpg/$signing_key
EOF
    if timeout 95 "$manager" -y --setopt="reposdir=$repo_dir" --setopt=timeout=10 --setopt=retries=1 install $packages; then
      rm -f "$repo_dir/706-ssh.repo"
      rmdir "$repo_dir"
      return 0
    fi
  done
  rm -f "$repo_dir/706-ssh.repo"
  rmdir "$repo_dir"
  return 1
}

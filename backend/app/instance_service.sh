#!/bin/bash
set -eu
umask 077

usage() {
  printf '%s\n' \
    '706-service enable 名称 -- 命令 [参数...]  注册开机自启' \
    '706-service start|stop|restart 名称       管理进程' \
    '706-service disable 名称                  取消开机自启' \
    '706-service status [名称]                 查看状态' \
    '706-service logs 名称                     查看最近日志'
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

action=${1:-help}
if [[ "$action" == help || "$action" == --help ]]; then
  usage
  exit
fi
shift

instance_id=$(cat /etc/706-service-id)
[[ "$instance_id" =~ ^[0-9]+-[0-9]+$ ]] || fail '无法读取实例编号'
for tool in flock setsid nohup; do
  command -v "$tool" >/dev/null || fail "缺少系统命令 $tool"
done

uid=$(id -u)
runtime="/tmp/706-service-$instance_id-$uid"
mkdir -m 700 "$runtime" 2>/dev/null || true
[[ -d "$runtime" && ! -L "$runtime" && -O "$runtime" ]] || fail '无法使用服务运行目录'

state="/data/.706/services/$instance_id/$uid"
if [[ ! -d /data || ! -w /data ]]; then
  home=$(getent passwd "$uid" | cut -d: -f6)
  [[ -n "$home" && -d "$home" && -w "$home" ]] || fail '没有可写的服务配置目录'
  state="$home/.local/share/706-service/$instance_id"
fi
commands="$state/commands"
logs="$state/logs"

process_stamp() {
  local stat
  { IFS= read -r stat < "/proc/$1/stat"; } 2>/dev/null || return 1
  set -- ${stat##*) }
  [[ "$1" != Z ]] || return 1
  printf '%s\n' "${20}"
}

current_pid() {
  local pid stamp
  { read -r pid stamp < "$runtime/$1.pid"; } 2>/dev/null || return 1
  [[ "$pid" =~ ^[0-9]+$ && "$stamp" =~ ^[0-9]+$ ]] || return 1
  [[ "$(process_stamp "$pid")" == "$stamp" ]] || return 1
  printf '%s\n' "$pid"
}

# The child records its own PID after setsid, before replacing itself with the service.
if [[ "$action" == _run ]]; then
  name=${1:-}
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] || exit 1
  HOME=$(getent passwd "$uid" | cut -d: -f6)
  export HOME
  unset SSH_PASSWORD
  printf '%s %s\n' "$$" "$(process_stamp "$$")" > "$runtime/$name.pid"
  exec /bin/bash "$commands/$name"
fi

exec 9>"$runtime/lock"
flock 9
if [[ "$action" == boot && ! -d "$commands" ]]; then
  exit
fi
mkdir -p "$commands" "$logs"

start_service() {
  local name=$1 pid i
  [[ -f "$commands/$name" ]] || fail "服务 $name 尚未注册"
  if pid=$(current_pid "$name"); then
    printf '%s 运行中 · PID %s\n' "$name" "$pid"
    return
  fi
  rm -f "$runtime/$name.pid"
  nohup setsid /usr/local/bin/706-service _run "$name" </dev/null >>"$logs/$name.log" 2>&1 9>&- &
  for ((i=0; i<20; i++)); do
    if pid=$(current_pid "$name"); then
      printf '%s 已启动 · PID %s\n' "$name" "$pid"
      return
    fi
    [[ ! -e "$runtime/$name.pid" ]] || break
    sleep 0.05
  done
  printf '%s 启动失败，运行 706-service logs %s 查看日志\n' "$name" "$name" >&2
  return 1
}

stop_service() {
  local name=$1 pid i
  if pid=$(current_pid "$name"); then
    kill -TERM -- "-$pid" 2>/dev/null || true
    for ((i=0; i<25; i++)); do
      current_pid "$name" >/dev/null || break
      sleep 0.2
    done
    if [[ "$(current_pid "$name")" == "$pid" ]]; then
      kill -KILL -- "-$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$runtime/$name.pid"
  printf '%s 已停止\n' "$name"
}

show_status() {
  local name=$1 pid enabled=自启已关闭
  [[ ! -f "$commands/$name" ]] || enabled=自启已启用
  if pid=$(current_pid "$name"); then
    printf '%s · %s · 运行中 · PID %s\n' "$name" "$enabled" "$pid"
  else
    printf '%s · %s · 已停止\n' "$name" "$enabled"
  fi
}

if [[ "$action" == boot ]]; then
  boot="$(cat /proc/sys/kernel/random/boot_id):$(process_stamp 1)"
  [[ -n "$boot" && "$boot" != : ]] || fail '无法确认实例启动时间'
  if [[ -f "$runtime/boot" && "$(cat "$runtime/boot")" == "$boot" ]]; then
    exit
  fi
  printf '%s\n' "$boot" > "$runtime/boot"
  for file in "$commands"/*; do
    [[ -f "$file" ]] || continue
    start_service "${file##*/}" || true
  done
  exit
fi

if [[ "$action" == status && $# == 0 ]]; then
  for file in "$commands"/*; do
    [[ -f "$file" ]] || continue
    show_status "${file##*/}"
  done
  exit
fi

name=${1:-}
[[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] || fail '请输入服务名，可使用字母、数字、点、下划线和连字符'
shift
case "$action" in
  enable)
    [[ "${1:-}" == -- && $# -ge 2 ]] || fail '用法：706-service enable 名称 -- 命令 [参数...]'
    shift
    if [[ "$1" != */* ]]; then
      executable=$(type -P -- "$1") || fail "找不到命令 $1"
      shift
      set -- "$executable" "$@"
    fi
    temporary=$(mktemp "$commands/.command.XXXXXX")
    trap 'rm -f "$temporary"' EXIT
    {
      printf 'cd -- %q || exit 1\nexec ' "$PWD"
      printf '%q ' "$@"
      printf '\n'
    } > "$temporary"
    mv -f "$temporary" "$commands/$name"
    printf '%s 已启用开机自启\n' "$name"
    ;;
  disable)
    rm -f "$commands/$name"
    printf '%s 已取消开机自启\n' "$name"
    ;;
  start) start_service "$name" ;;
  stop) stop_service "$name" ;;
  restart) stop_service "$name"; start_service "$name" ;;
  status) show_status "$name" ;;
  logs)
    [[ -f "$logs/$name.log" ]] || fail "$name 暂无日志"
    tail -n 80 "$logs/$name.log"
    ;;
  *) usage; exit 1 ;;
esac

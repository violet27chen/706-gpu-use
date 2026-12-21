#!/usr/bin/env bash
# 预拉取 706 算力平台预设镜像（含 Ubuntu / CentOS 7 / Rocky Linux 9 与 YOLO 全系列）到宿主机本地 Docker，
# 避免成员首次创建容器时等待拉取。
# 用法：
#   sudo bash deploy/pull-presets.sh                      # 拉取全部预设基础镜像
#   sudo bash deploy/pull-presets.sh centos               # 一键拉取 CentOS 7 + Rocky Linux 9 基础镜像
#   sudo bash deploy/pull-presets.sh centos --with-desktop # 一键拉取 CentOS 7 + Rocky Linux 9 并构建对应 GNOME 桌面镜像
#   sudo bash deploy/pull-presets.sh ubuntu --with-desktop # 一键拉取 Ubuntu 22.04/24.04 并构建对应 GNOME 桌面镜像
#   sudo bash deploy/pull-presets.sh yolo                 # 仅拉取名称/地址包含 yolo 的预设镜像
#   sudo bash deploy/pull-presets.sh --with-desktop       # 拉取全部预设镜像并构建全部 4 个 GNOME 桌面镜像
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${ENV_FILE:-$PROJECT_DIR/.env}"
FILTER=""
WITH_DESKTOP=0

for arg in "$@"; do
  case "$arg" in
    --with-desktop|--desktop)
      WITH_DESKTOP=1
      ;;
    -h|--help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      if [ -z "$FILTER" ]; then
        FILTER="$arg"
      fi
      ;;
  esac
done

info() { printf '  %s\n' "$*"; }
ok() { printf '  [OK] %s\n' "$*"; }
warn() { printf '  [提示] %s\n' "$*"; }

read_env_value() {
  local key="$1" default="${2:-}" line v
  [ -f "$ENV_FILE" ] || { printf '%s' "$default"; return; }
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -1)"
  if [ -z "$line" ]; then printf '%s' "$default"; return; fi
  v="${line#*=}"
  v="${v%$'\r'}"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  printf '%s' "${v:-$default}"
}

PRESET_REGISTRY="${PRESET_REGISTRY:-$(read_env_value PRESET_REGISTRY docker.m.daocloud.io)}"
PRESET_REGISTRY="${PRESET_REGISTRY%/}"
IMAGE_PULL_MIRRORS_RAW="${IMAGE_PULL_MIRRORS:-$(read_env_value IMAGE_PULL_MIRRORS "")}"

# 组装回退镜像站列表（去重，主站优先，最后回退 Docker Hub 官方名）
FALLBACK_MIRRORS=()
add_mirror() {
  local m="${1%/}" existing
  [ -n "$m" ] || return 0
  [ "$m" = "$PRESET_REGISTRY" ] && return 0
  for existing in "${FALLBACK_MIRRORS[@]+"${FALLBACK_MIRRORS[@]}"}"; do
    [ "$existing" = "$m" ] && return 0
  done
  FALLBACK_MIRRORS+=("$m")
}

IFS=',' read -r -a _ENV_MIRRORS <<<"$IMAGE_PULL_MIRRORS_RAW"
for _m in "${_ENV_MIRRORS[@]+"${_ENV_MIRRORS[@]}"}" docker.m.daocloud.io docker.1ms.run docker.xuanyuan.me; do
  _m="$(printf '%s' "$_m" | tr -d '[:space:]')"
  add_mirror "$_m"
done

strip_registry() {
  local ref="$1"
  if [ -n "$PRESET_REGISTRY" ] && [ "${ref#"$PRESET_REGISTRY/"}" != "$ref" ]; then
    printf '%s' "${ref#"$PRESET_REGISTRY/"}"
  else
    printf '%s' "$ref"
  fi
}

pull_one() {
  local ref="$1" canonical alt
  if docker image inspect "$ref" >/dev/null 2>&1; then
    return 2
  fi
  if docker pull "$ref"; then
    return 0
  fi
  canonical="$(strip_registry "$ref")"
  for m in "${FALLBACK_MIRRORS[@]+"${FALLBACK_MIRRORS[@]}"}"; do
    alt="${m}/${canonical}"
    warn "主站拉取失败，尝试回退镜像站：$alt"
    if docker pull "$alt"; then
      docker tag "$alt" "$ref" >/dev/null 2>&1 || true
      return 0
    fi
  done
  if [ "$canonical" != "$ref" ]; then
    local official="${canonical#library/}"
    warn "国内镜像站均失败，尝试回退官方源：$official"
    if docker pull "$official"; then
      docker tag "$official" "$ref" >/dev/null 2>&1 || true
      return 0
    fi
  fi
  return 1
}

# 从 backend/app/config.py 动态读取预设镜像列表，确保与平台配置完全一致
# 支持常用分组别名：centos/rhel/rocky 同时匹配 CentOS 7 与 Rocky Linux 9
PRESET_LINES="$(
  DATA_DIR="$PROJECT_DIR/data" PRESET_REGISTRY="$PRESET_REGISTRY" \
    python3 - "$PROJECT_DIR/backend/app/config.py" "$FILTER" <<'PY'
import importlib.util, sys
cfg_path = sys.argv[1]
flt = (sys.argv[2] if len(sys.argv) > 2 else "").strip().lower()
spec = importlib.util.spec_from_file_location("workshop706_cfg", cfg_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
aliases = {
    "centos": ("centos", "rocky"),
    "rocky": ("rocky", "centos"),
    "rhel": ("centos", "rocky"),
}
keywords = aliases.get(flt, (flt,)) if flt else ()
for item in mod.PRESET_IMAGES:
    label = item.get("label", "")
    ref = item.get("image", "")
    if not ref:
        continue
    hay = f"{label} {ref}".lower()
    if keywords and not any(k in hay for k in keywords):
        continue
    print(f"{label}\t{ref}")
PY
)"

if [ -z "$PRESET_LINES" ]; then
  warn "未匹配到需要预拉取的预设镜像（过滤词：${FILTER:-全部}）"
  exit 0
fi

TOTAL="$(printf '%s\n' "$PRESET_LINES" | wc -l | tr -d '[:space:]')"
IDX=0
PULLED=0
SKIPPED=0
FAILED=0
FAILED_LIST=()

info "镜像源：$PRESET_REGISTRY（共 $TOTAL 个预设镜像${FILTER:+，筛选：$FILTER}）"

while IFS=$'\t' read -r LABEL REF; do
  [ -n "$REF" ] || continue
  IDX=$((IDX + 1))
  printf '\n  [%d/%d] %s\n        %s\n' "$IDX" "$TOTAL" "$LABEL" "$REF"
  pull_one "$REF"
  rc=$?
  if [ "$rc" -eq 2 ]; then
    ok "本地已缓存，跳过"
    SKIPPED=$((SKIPPED + 1))
  elif [ "$rc" -eq 0 ]; then
    ok "拉取完成"
    PULLED=$((PULLED + 1))
  else
    warn "拉取失败（不影响已缓存镜像与平台运行）：$REF"
    FAILED=$((FAILED + 1))
    FAILED_LIST+=("$LABEL ($REF)")
  fi
done <<<"$PRESET_LINES"

printf '\n'
ok "预设镜像预拉取汇总：新拉取 $PULLED 个，已缓存跳过 $SKIPPED 个，失败 $FAILED 个（共 $TOTAL 个）"

DESKTOP_FAILED=0
if [ "$WITH_DESKTOP" = "1" ]; then
  if [ ! -f "$PROJECT_DIR/deploy/desktop/build.sh" ]; then
    warn "未找到 deploy/desktop/build.sh，跳过桌面镜像构建"
  else
    DESKTOP_TARGETS=()
    case "$(printf '%s' "$FILTER" | tr '[:upper:]' '[:lower:]')" in
      centos|rocky|rhel)
        DESKTOP_TARGETS=(centos7 rocky9)
        ;;
      centos7)
        DESKTOP_TARGETS=(centos7)
        ;;
      rocky9)
        DESKTOP_TARGETS=(rocky9)
        ;;
      ubuntu)
        DESKTOP_TARGETS=(22.04 24.04)
        ;;
      22.04)
        DESKTOP_TARGETS=(22.04)
        ;;
      24.04)
        DESKTOP_TARGETS=(24.04)
        ;;
      "")
        DESKTOP_TARGETS=(24.04 22.04 centos7 rocky9)
        ;;
      *)
        info "当前筛选词 '$FILTER' 无对应桌面镜像目标，跳过桌面构建"
        ;;
    esac
    if [ "${#DESKTOP_TARGETS[@]}" -gt 0 ]; then
      printf '\n'
      info "开始构建对应 GNOME 桌面镜像：${DESKTOP_TARGETS[*]}"
      if (cd "$PROJECT_DIR" && PRESET_REGISTRY="$PRESET_REGISTRY" sh deploy/desktop/build.sh "${DESKTOP_TARGETS[@]}"); then
        ok "桌面镜像构建完成：${DESKTOP_TARGETS[*]}"
      else
        warn "部分桌面镜像构建失败，可稍后手动执行：PRESET_REGISTRY=$PRESET_REGISTRY sh deploy/desktop/build.sh ${DESKTOP_TARGETS[*]}"
        DESKTOP_FAILED=1
      fi
    fi
  fi
fi

if [ "$FAILED" -gt 0 ]; then
  warn "以下镜像未能拉取，可稍后重新执行 sudo bash deploy/pull-presets.sh ${FILTER:-} 重试："
  for item in "${FAILED_LIST[@]}"; do
    printf '    - %s\n' "$item"
  done
  exit 1
fi
[ "$DESKTOP_FAILED" -eq 0 ] || exit 1
exit 0

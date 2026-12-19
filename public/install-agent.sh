#!/bin/sh
# CFSMX 通用多面板（N 面板）智能引导脚本（严格 POSIX sh）
# 底层探针下载、SHA-256 校验与系统服务安装 100% 委托官方 huilang-me/cfsm-agent。
# 源码明文可审计，零外部依赖，兼容 Debian dash / Alpine & OpenWrt ash / Synology / FreeBSD / macOS。

set -e

UPSTREAM_RAW_BASE="https://raw.githubusercontent.com/huilang-me/cfsm-agent/main"
TAB_CHAR=$(printf '\t')
DEFAULT_SENTINEL="__DEFAULT__"

ACTION=""
EXPLICIT_INSTANCE=""
TARGET_URL=""
GH_PROXY=""
ON_CONFLICT=""

# ---------------------------------------------------------------------------
# 工具函数（严格 POSIX sh，不使用 bashisms / local / 数组 / eval）
# ---------------------------------------------------------------------------

strip_trailing_slashes() {
  _sts_val=$1
  while :; do
    case "$_sts_val" in
      */) _sts_val=${_sts_val%/} ;;
      *) break ;;
    esac
  done
  printf '%s' "$_sts_val"
}

trim_and_unquote() {
  _tu_val=$(printf '%s' "$1" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  case "$_tu_val" in
    \"*\")
      _tu_val=${_tu_val#\"}
      _tu_val=${_tu_val%\"}
      ;;
    \'*\')
      _tu_val=${_tu_val#\'}
      _tu_val=${_tu_val%\'}
      ;;
  esac
  printf '%s' "$_tu_val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

normalize_url() {
  _nu_raw=$(trim_and_unquote "$1")
  _nu_raw=$(strip_trailing_slashes "$_nu_raw")
  case "$_nu_raw" in
    *://*)
      _nu_scheme=${_nu_raw%%://*}
      _nu_rest=${_nu_raw#*://}
      case "$_nu_rest" in
        */*)
          _nu_auth=${_nu_rest%%/*}
          _nu_path="/${_nu_rest#*/}"
          ;;
        *)
          _nu_auth=$_nu_rest
          _nu_path=""
          ;;
      esac
      _nu_prefix=$(printf '%s://%s' "$_nu_scheme" "$_nu_auth" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz')
      printf '%s%s' "$_nu_prefix" "$_nu_path"
      ;;
    *)
      printf '%s' "$_nu_raw"
      ;;
  esac
}

is_valid_instance_name() {
  _iv_name=$1
  [ -n "$_iv_name" ] || return 1
  [ "${#_iv_name}" -le 32 ] || return 1
  case "$_iv_name" in
    [abcdefghijklmnopqrstuvwxyz0123456789]*) ;;
    *) return 1 ;;
  esac
  case "$_iv_name" in
    *[!abcdefghijklmnopqrstuvwxyz0123456789_-]*) return 1 ;;
  esac
  return 0
}

sanitize_slug() {
  _ss_val=$(printf '%s' "$1" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz')
  _ss_val=$(printf '%s' "$_ss_val" | sed -e 's/[^a-z0-9_-]/-/g' -e 's/--*/-/g' -e 's/^[-_]*//' -e 's/[-_]*$//')
  if [ -z "$_ss_val" ]; then
    printf '%s' "panel"
    return
  fi
  case "$_ss_val" in
    [abcdefghijklmnopqrstuvwxyz0123456789]*) ;;
    *) _ss_val="p-${_ss_val}" ;;
  esac
  _ss_val=$(printf '%s' "$_ss_val" | cut -c 1-28 | sed -e 's/[-_]*$//')
  if [ -z "$_ss_val" ]; then
    printf '%s' "panel"
    return
  fi
  printf '%s' "$_ss_val"
}

is_generic_subdomain() {
  case "$1" in
    www|panel|monitor|status|cfsm|cfsmx|app|api|probe|tz|vps|server|node|dash|dashboard)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_common_tld_segment() {
  case "$1" in
    com|net|org|io|dev|cn|co|me|xyz|top|cc|work|site|app|cloud|info|biz|tv|uk|jp|de|fr|us|workers|pages)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

derive_base_slug_from_url() {
  _db_url=$(normalize_url "$1")
  _db_host=${_db_url#*://}
  _db_host=${_db_host%%/*}
  _db_host=${_db_host#*@}

  # 去除 IPv6 方括号或端口
  case "$_db_host" in
    \[*\]*)
      _db_host=${_db_host#\[}
      _db_host=${_db_host%%\]*}
      ;;
    *:*)
      _db_host=${_db_host%%:*}
      ;;
  esac

  if [ -z "$_db_host" ]; then
    printf '%s' "panel"
    return
  fi

  # 纯 IPv4 或 IPv6
  case "$_db_host" in
    *[!0123456789.]*)
      case "$_db_host" in
        *:*)
          _db_slug=$(sanitize_slug "ip-${_db_host}")
          printf '%s' "$_db_slug"
          return
          ;;
      esac
      ;;
    *)
      _db_slug=$(sanitize_slug "ip-${_db_host}")
      printf '%s' "$_db_slug"
      return
      ;;
  esac

  # 域名：优先第一段，若为泛用前缀则尝试下一段（非 TLD）
  _db_first=${_db_host%%.*}
  _db_rest=""
  case "$_db_host" in
    *.*) _db_rest=${_db_host#*.} ;;
  esac

  _db_pick="$_db_first"
  if is_generic_subdomain "$_db_first" && [ -n "$_db_rest" ]; then
    _db_second=${_db_rest%%.*}
    if [ -n "$_db_second" ] && ! is_common_tld_segment "$_db_second"; then
      if is_generic_subdomain "$_db_second"; then
        case "$_db_rest" in
          *.*)
            _db_rest2=${_db_rest#*.}
            _db_third=${_db_rest2%%.*}
            if [ -n "$_db_third" ] && ! is_common_tld_segment "$_db_third"; then
              _db_pick="$_db_third"
            else
              _db_pick="$_db_second"
            fi
            ;;
          *)
            _db_pick="$_db_second"
            ;;
        esac
      else
        _db_pick="$_db_second"
      fi
    fi
  fi

  sanitize_slug "$_db_pick"
}

read_worker_url_from_conf() {
  _rw_conf=$1
  _rw_found=""
  while IFS= read -r _rw_line || [ -n "$_rw_line" ]; do
    _rw_line=$(printf '%s' "$_rw_line" | tr -d '\r')
    case "$_rw_line" in
      ""|\#*) continue ;;
      WORKER_URL=*|*" WORKER_URL="*|*"${TAB_CHAR}WORKER_URL="*)
        _rw_found=${_rw_line#*WORKER_URL=}
        break
        ;;
    esac
  done < "$_rw_conf"
  trim_and_unquote "$_rw_found"
}

build_upstream_url() {
  _bu_file=$1
  if [ -n "$GH_PROXY" ]; then
    _bu_proxy=$(strip_trailing_slashes "$GH_PROXY")
    printf '%s/%s/%s' "$_bu_proxy" "$UPSTREAM_RAW_BASE" "$_bu_file"
  else
    printf '%s/%s' "$UPSTREAM_RAW_BASE" "$_bu_file"
  fi
}

quote_single_posix() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# ---------------------------------------------------------------------------
# 实例路径解析与全量扫描
# ---------------------------------------------------------------------------

resolve_config_scope() {
  UID_NUM=$(id -u 2>/dev/null || echo 1)
  OS_NAME=$(uname -s 2>/dev/null || echo Linux)

  if [ -n "${CFSMX_CONFIG_BASE_DIR:-}" ]; then
    CONFIG_BASE="$CFSMX_CONFIG_BASE_DIR"
    if [ -n "${CFSMX_CONFIG_PREFIX:-}" ]; then
      CONFIG_PREFIX="$CFSMX_CONFIG_PREFIX"
    else
      CONFIG_PREFIX="cf-probe"
    fi
    IS_CUSTOM_BASE=1
    return
  fi

  IS_CUSTOM_BASE=0
  if [ "$UID_NUM" -eq 0 ]; then
    if [ "$OS_NAME" = "Darwin" ]; then
      CONFIG_BASE="/usr/local/etc"
    else
      CONFIG_BASE="/etc/config"
    fi
    CONFIG_PREFIX="cf-probe"
  else
    CONFIG_BASE="${HOME:-/tmp}"
    CONFIG_PREFIX=".cf-probe"
  fi
}

check_cross_scope_hint() {
  [ "$IS_CUSTOM_BASE" -eq 0 ] || return 0
  _cch_found=0
  if [ "$UID_NUM" -eq 0 ]; then
    for _cch_f in /home/*/.cf-probe/config.conf /home/*/.cf-probe-*/config.conf; do
      if [ -f "$_cch_f" ]; then
        _cch_found=1
        break
      fi
    done
  else
    if [ "$OS_NAME" = "Darwin" ]; then
      for _cch_f in /usr/local/etc/cf-probe/config.conf /usr/local/etc/cf-probe-*/config.conf; do
        if [ -f "$_cch_f" ]; then
          _cch_found=1
          break
        fi
      done
    else
      for _cch_f in /etc/config/cf-probe/config.conf /etc/config/cf-probe-*/config.conf; do
        if [ -f "$_cch_f" ]; then
          _cch_found=1
          break
        fi
      done
    fi
  fi
  if [ "$_cch_found" -eq 1 ]; then
    printf '%s\n' "[INFO] 检测到其他用户作用域下存在探针实例，将并行独立运行"
  fi
}

scan_instances() {
  FOUND_INSTANCES=""
  FOUND_COUNT=0
  HAS_DEFAULT_INSTANCE=0

  _si_default_conf="${CONFIG_BASE}/${CONFIG_PREFIX}/config.conf"
  if [ -f "$_si_default_conf" ]; then
    _si_raw=$(read_worker_url_from_conf "$_si_default_conf")
    _si_norm=$(normalize_url "$_si_raw")
    FOUND_INSTANCES="${DEFAULT_SENTINEL}|${_si_raw}|${_si_norm}"
    FOUND_COUNT=1
    HAS_DEFAULT_INSTANCE=1
  fi

  for _si_dir in "${CONFIG_BASE}/${CONFIG_PREFIX}-"*; do
    [ -d "$_si_dir" ] || continue
    [ -f "${_si_dir}/config.conf" ] || continue
    [ -f "${_si_dir}/.instance" ] || continue
    _si_suffix=${_si_dir#"${CONFIG_BASE}/${CONFIG_PREFIX}-"}
    _si_inst=$(head -n 1 "${_si_dir}/.instance" 2>/dev/null | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [ -n "$_si_inst" ] || continue
    [ "$_si_inst" = "$_si_suffix" ] || continue
    is_valid_instance_name "$_si_inst" || continue

    _si_raw=$(read_worker_url_from_conf "${_si_dir}/config.conf")
    _si_norm=$(normalize_url "$_si_raw")
    _si_entry="${_si_inst}|${_si_raw}|${_si_norm}"
    if [ -n "$FOUND_INSTANCES" ]; then
      FOUND_INSTANCES="${FOUND_INSTANCES}
${_si_entry}"
    else
      FOUND_INSTANCES="${_si_entry}"
    fi
    FOUND_COUNT=$((FOUND_COUNT + 1))
  done
}

# 命中返回：默认实例输出 "__DEFAULT__"，命名实例输出 "<name>"，未命中输出空串
find_matching_instance_by_url() {
  _fm_target=$1
  [ -n "$_fm_target" ] || return 0
  [ -n "$FOUND_INSTANCES" ] || return 0
  printf '%s\n' "$FOUND_INSTANCES" | while IFS='|' read -r _fm_name _fm_raw _fm_norm; do
    if [ -n "$_fm_norm" ] && [ "$_fm_norm" = "$_fm_target" ]; then
      printf '%s' "$_fm_name"
      break
    fi
  done
}

instance_exists() {
  _ie_target=$1
  [ -n "$_ie_target" ] || return 1
  [ -n "$FOUND_INSTANCES" ] || return 1
  printf '%s\n' "$FOUND_INSTANCES" | {
    while IFS='|' read -r _ie_name _ie_raw _ie_norm; do
      if [ "$_ie_name" = "$_ie_target" ]; then
        exit 0
      fi
    done
    exit 1
  }
}

suggest_unique_instance_name() {
  _su_base=$(derive_base_slug_from_url "$1")
  if ! instance_exists "$_su_base"; then
    printf '%s' "$_su_base"
    return
  fi
  _su_idx=2
  while :; do
    _su_suffix="-${_su_idx}"
    _su_max_base=$((32 - ${#_su_suffix}))
    _su_trimmed=$(printf '%s' "$_su_base" | cut -c "1-${_su_max_base}")
    _su_trimmed=$(printf '%s' "$_su_trimmed" | sed -e 's/[-_]*$//')
    [ -n "$_su_trimmed" ] || _su_trimmed="p"
    _su_cand="${_su_trimmed}${_su_suffix}"
    if ! instance_exists "$_su_cand"; then
      printf '%s' "$_su_cand"
      return
    fi
    _su_idx=$((_su_idx + 1))
  done
}

print_instance_list() {
  _pi_list=$1
  _pi_idx=1
  printf '%s\n' "$_pi_list" | while IFS='|' read -r _pi_name _pi_raw _pi_norm; do
    if [ "$_pi_name" = "$DEFAULT_SENTINEL" ]; then
      _pi_label="cf-probe（默认）"
    else
      _pi_label="cf-probe-${_pi_name}"
    fi
    _pi_url_disp=${_pi_raw:-"(未知面板 URL)"}
    printf '  %d. %-24s -> %s\n' "$_pi_idx" "$_pi_label" "$_pi_url_disp"
    _pi_idx=$((_pi_idx + 1))
  done
}

# ---------------------------------------------------------------------------
# 执行官方上游脚本
# ---------------------------------------------------------------------------

run_upstream_script() {
  if [ -n "${CFSMX_UPSTREAM_SCRIPT:-}" ]; then
    if [ ! -f "$CFSMX_UPSTREAM_SCRIPT" ]; then
      printf '%s\n' "[ERROR] CFSMX_UPSTREAM_SCRIPT 不存在: $CFSMX_UPSTREAM_SCRIPT" >&2
      return 1
    fi
    sh "$CFSMX_UPSTREAM_SCRIPT" "$@"
    return $?
  fi

  _ru_url=$(build_upstream_url "install.sh")
  _ru_tmp=$(mktemp "${TMPDIR:-/tmp}/cfsmx-upstream-XXXXXX.sh" 2>/dev/null || printf '%s/cfsmx-upstream-%s.sh' "${TMPDIR:-/tmp}" "$$")
  trap 'rm -f "$_ru_tmp"' EXIT INT TERM

  if command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL "$_ru_url" -o "$_ru_tmp"; then
      printf '%s\n' "[ERROR] 下载官方安装脚本失败: $_ru_url" >&2
      rm -f "$_ru_tmp"
      trap - EXIT INT TERM
      return 1
    fi
  elif command -v wget >/dev/null 2>&1; then
    if ! wget -qO "$_ru_tmp" "$_ru_url"; then
      printf '%s\n' "[ERROR] 下载官方安装脚本失败: $_ru_url" >&2
      rm -f "$_ru_tmp"
      trap - EXIT INT TERM
      return 1
    fi
  else
    printf '%s\n' "[ERROR] 未找到 curl 或 wget，无法拉取官方安装脚本" >&2
    rm -f "$_ru_tmp"
    trap - EXIT INT TERM
    return 1
  fi

  if [ ! -s "$_ru_tmp" ]; then
    printf '%s\n' "[ERROR] 官方安装脚本内容为空: $_ru_url" >&2
    rm -f "$_ru_tmp"
    trap - EXIT INT TERM
    return 1
  fi

  set +e
  sh "$_ru_tmp" "$@"
  _ru_rc=$?
  set -e
  rm -f "$_ru_tmp"
  trap - EXIT INT TERM
  return "$_ru_rc"
}

print_coexist_summary() {
  _pcs_new_name=$1
  _pcs_new_url=$2

  scan_instances
  # 若上游桩脚本未实际落盘，仍确保清单包含刚安装的新实例
  if ! instance_exists "$_pcs_new_name"; then
    _pcs_norm=$(normalize_url "$_pcs_new_url")
    _pcs_entry="${_pcs_new_name}|${_pcs_new_url}|${_pcs_norm}"
    if [ -n "$FOUND_INSTANCES" ]; then
      FOUND_INSTANCES="${FOUND_INSTANCES}
${_pcs_entry}"
    else
      FOUND_INSTANCES="${_pcs_entry}"
    fi
    FOUND_COUNT=$((FOUND_COUNT + 1))
  fi

  printf '\n'
  printf '%s\n' "=================================================================="
  printf '[OK] 多面板共存实例 cf-probe-%s 安装完成！\n' "$_pcs_new_name"
  printf '当前本机全部已连接面板（共 %d 个实例）：\n' "$FOUND_COUNT"
  print_instance_list "$FOUND_INSTANCES"

  if [ "$FOUND_COUNT" -ge 3 ]; then
    printf '%s\n' "[提示] 当前本机共运行 ${FOUND_COUNT} 个探针实例（约 ~12 MB 内存/实例），各自独立上报互不干扰。"
  fi

  _pcs_upstream=$(build_upstream_url "install.sh")
  _pcs_upstream_q=$(quote_single_posix "$_pcs_upstream")
  _pcs_proxy_flag=""
  if [ -n "$GH_PROXY" ]; then
    _pcs_proxy_flag=" --install-ghproxy=$(quote_single_posix "$GH_PROXY")"
  fi
  _pcs_sudo=""
  if [ "$OS_NAME" = "Darwin" ]; then
    _pcs_sudo="sudo "
  fi

  printf '\n'
  printf '%s\n' "卸载参考命令："
  printf '  仅卸载本实例: curl -fsSL %s | %ssh -s -- uninstall -instance=%s%s\n' "$_pcs_upstream_q" "$_pcs_sudo" "$_pcs_new_name" "$_pcs_proxy_flag"
  printf '  卸载全部实例: curl -fsSL %s | %ssh -s -- uninstall --all%s\n' "$_pcs_upstream_q" "$_pcs_sudo" "$_pcs_proxy_flag"
  printf '%s\n' "=================================================================="
}

# ---------------------------------------------------------------------------
# 参数解析与无损过滤（剥离 --on-conflict，完整保留其余全部参数）
# ---------------------------------------------------------------------------

_argc=$#
_idx=0
_expect_value=""

while [ "$_idx" -lt "$_argc" ]; do
  _arg=$1
  shift
  _idx=$((_idx + 1))

  if [ -n "$_expect_value" ]; then
    case "$_expect_value" in
      on_conflict)
        ON_CONFLICT="$_arg"
        _expect_value=""
        continue
        ;;
      instance)
        EXPLICIT_INSTANCE="$_arg"
        ;;
      url)
        TARGET_URL="$_arg"
        ;;
      ghproxy)
        GH_PROXY="$_arg"
        ;;
    esac
    _expect_value=""
    set -- "$@" "$_arg"
    continue
  fi

  case "$_arg" in
    --on-conflict=*)
      ON_CONFLICT=${_arg#--on-conflict=}
      continue
      ;;
    --on-conflict)
      _expect_value="on_conflict"
      continue
      ;;
    -instance=*)
      EXPLICIT_INSTANCE=${_arg#-instance=}
      ;;
    --instance=*)
      EXPLICIT_INSTANCE=${_arg#--instance=}
      ;;
    -instance|--instance)
      _expect_value="instance"
      ;;
    --report-url=*)
      TARGET_URL=${_arg#--report-url=}
      _arg="-url=$TARGET_URL"
      ;;
    -url=*)
      TARGET_URL=${_arg#-url=}
      ;;
    --url=*)
      TARGET_URL=${_arg#--url=}
      ;;
    -url|--url)
      _expect_value="url"
      ;;
    --install-ghproxy=*)
      GH_PROXY=${_arg#--install-ghproxy=}
      ;;
    --install-ghproxy)
      _expect_value="ghproxy"
      ;;
    -*)
      ;;
    *)
      if [ -z "$ACTION" ]; then
        ACTION="$_arg"
      fi
      ;;
  esac

  set -- "$@" "$_arg"
done

# -url / --report-url accept the entire endpoint, including a case-sensitive path.
if [ "$ACTION" = install ] && [ -z "$TARGET_URL" ] && [ -n "${CFSM_REPORT_URL:-}" ]; then
  TARGET_URL=$CFSM_REPORT_URL
  set -- "$@" "-url=$TARGET_URL"
fi

if [ -n "$ON_CONFLICT" ]; then
  case "$ON_CONFLICT" in
    overwrite|coexist|abort) ;;
    *)
      printf '%s\n' "[ERROR] 无效的 --on-conflict 参数值: $ON_CONFLICT（仅支持 overwrite|coexist|abort）" >&2
      exit 1
      ;;
  esac
fi

# 非 install 或已显式指定 -instance= 时，零干预直接透传官方脚本
if [ "$ACTION" != "install" ] || [ -n "$EXPLICIT_INSTANCE" ]; then
  run_upstream_script "$@"
  exit $?
fi

# ---------------------------------------------------------------------------
# 通用 N 面板全量探测状态机
# ---------------------------------------------------------------------------

resolve_config_scope
check_cross_scope_hint
scan_instances

# 分支 A：本机 0 个已装实例，静默直通安装默认实例
if [ "$FOUND_COUNT" -eq 0 ]; then
  run_upstream_script "$@"
  exit $?
fi

TARGET_URL_NORM=$(normalize_url "$TARGET_URL")
MATCHED_INST=$(find_matching_instance_by_url "$TARGET_URL_NORM")

# 分支 B：目标面板 URL 已命中现有实例（默认或第 K 个命名实例），原地更新
if [ -n "$MATCHED_INST" ]; then
  if [ "$MATCHED_INST" = "__DEFAULT__" ]; then
    printf '%s\n' "[INFO] 检测到目标面板已连接到实例 cf-probe，正在原地更新配置（其余面板不受影响）"
    run_upstream_script "$@"
    exit $?
  else
    printf '%s\n' "[INFO] 检测到目标面板已连接到实例 cf-probe-${MATCHED_INST}，正在原地更新配置（其余面板不受影响）"
    set -- "$@" "-instance=${MATCHED_INST}"
    run_upstream_script "$@"
    exit $?
  fi
fi

# 分支 C：目标面板不在已有列表中，且本机已连 K >= 1 个其他面板
SUGGESTED_NAME=$(suggest_unique_instance_name "$TARGET_URL")
COEXIST_NAME=""

printf '\n'
printf '[INFO] 检测到本机已连接 %d 个其他面板实例：\n' "$FOUND_COUNT"
print_instance_list "$FOUND_INSTANCES"
printf '本次目标面板 URL: %s\n' "${TARGET_URL:-"(未指定)"}"

if [ "$ON_CONFLICT" = "overwrite" ]; then
  printf '%s\n' "[INFO] 按 --on-conflict=overwrite 覆盖默认实例 (cf-probe)，其余已共存实例保持不变"
elif [ "$ON_CONFLICT" = "coexist" ]; then
  COEXIST_NAME="$SUGGESTED_NAME"
  printf '%s\n' "[INFO] 按 --on-conflict=coexist 并行新增独立实例 cf-probe-${COEXIST_NAME}"
elif [ "$ON_CONFLICT" = "abort" ]; then
  printf '%s\n' "[INFO] 检测到已有其他面板连接，按 --on-conflict=abort 已取消安装"
  exit 0
else
  # 判断是否存在可用交互终端（支持测试钩子 CFSMX_TTY_INPUT 与 CFSMX_NON_INTERACTIVE）
  _interactive=0
  _tty_in="/dev/tty"
  _tty_out="/dev/tty"

  if [ "${CFSMX_NON_INTERACTIVE:-0}" = "1" ]; then
    _interactive=0
  elif [ -n "${CFSMX_TTY_INPUT:-}" ] && [ -r "$CFSMX_TTY_INPUT" ]; then
    _interactive=1
    _tty_in="$CFSMX_TTY_INPUT"
    _tty_out=""
  elif [ -r /dev/tty ] && [ -w /dev/tty ] && ( exec </dev/tty >/dev/tty ) 2>/dev/null; then
    _interactive=1
    _tty_in="/dev/tty"
    _tty_out="/dev/tty"
  fi

  if [ "$_interactive" -eq 1 ]; then
    exec 3<"$_tty_in"
    _prompt_out() {
      if [ -n "$_tty_out" ]; then
        printf '%s' "$1" >"$_tty_out"
      else
        printf '%s' "$1" >&2
      fi
    }

    _prompt_out "
请选择安装方式：
  [1] 覆盖默认实例 (cf-probe)（默认）—— 替换默认面板，其余已共存实例保持不变
  [2] 并行新增一个面板连接（多面板共存）—— 保留全部现有 ${FOUND_COUNT} 个面板，以独立实例 cf-probe-${SUGGESTED_NAME} 并行上报
  [0] 取消安装
"
    while :; do
      _prompt_out "请输入选项 [1/2/0]（直接回车默认 1）: "
      if ! IFS= read -r _choice <&3; then
        _choice="1"
      fi
      _choice=$(printf '%s' "$_choice" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
      case "$_choice" in
        ""|1)
          printf '%s\n' "[INFO] 已选择 [1] 覆盖默认实例 (cf-probe)"
          break
          ;;
        0)
          exec 3<&-
          printf '%s\n' "[INFO] 已取消安装，现有面板未受影响"
          exit 0
          ;;
        2)
          while :; do
            _prompt_out "请输入新实例短名（直接回车使用 ${SUGGESTED_NAME}，仅限小写字母/数字/_/-，最长 32 位）: "
            if ! IFS= read -r _custom_name <&3; then
              _custom_name=""
            fi
            _custom_name=$(printf '%s' "$_custom_name" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
            if [ -z "$_custom_name" ]; then
              COEXIST_NAME="$SUGGESTED_NAME"
              break
            fi
            if ! is_valid_instance_name "$_custom_name"; then
              _prompt_out "[WARN] 实例名不合法：必须以小写字母或数字开头，仅允许小写字母、数字、_、-，且不超过 32 位，请重试。
"
              continue
            fi
            if instance_exists "$_custom_name"; then
              _prompt_out "[WARN] 实例 cf-probe-${_custom_name} 已存在，请换一个名称。
"
              continue
            fi
            COEXIST_NAME="$_custom_name"
            break
          done
          printf '%s\n' "[INFO] 已选择 [2] 多面板共存，将创建独立实例 cf-probe-${COEXIST_NAME}"
          break
          ;;
        *)
          _prompt_out "[WARN] 无效选项 \"${_choice}\"，请输入 1、2 或 0。
"
          ;;
      esac
    done
    exec 3<&-
  else
    printf '%s\n' "[WARN] 当前无交互终端，将执行默认操作 [1] 覆盖默认实例 (cf-probe)。如需无交互多面板共存，请追加 --on-conflict=coexist 或 -instance=<名称>。"
  fi
fi

if [ -n "$COEXIST_NAME" ]; then
  set -- "$@" "-instance=${COEXIST_NAME}"
fi

if run_upstream_script "$@"; then
  if [ -n "$COEXIST_NAME" ]; then
    print_coexist_summary "$COEXIST_NAME" "$TARGET_URL"
  fi
  exit 0
else
  exit $?
fi

#!/bin/bash
# ==============================================================================
# CF-Server-Monitor 安装/卸载脚本 (macOS 适配版)
# 支持: macOS Intel / macOS Apple Silicon (M1/M2/M3/M4)
# ==============================================================================

set -euo pipefail

AGENT_VERSION="1.3.8"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

SERVICE_NAME="cf-probe"
LAUNCHD_FILE="/Library/LaunchDaemons/com.cf.probe.plist"
LAUNCHD_LABEL="system/com.cf.probe"
SCRIPT_FILE="/usr/local/bin/${SERVICE_NAME}.sh"
CONFIG_DIR="/Library/Application Support/cf-probe"
CONFIG_FILE="${CONFIG_DIR}/config.conf"
TRAFFIC_DATA_FILE="${CONFIG_DIR}/traffic.dat"
LOG_FILE="/var/log/cf-probe.log"
TEMP_DIR="/tmp/cf-probe"
MAX_TRAFFIC_CORRECTION_GB=1000000

print_banner() {
    echo -e "${CYAN}╔═════════════════════════════════════╗${NC}"
    echo -e "${CYAN}║   CF-Server-Monitor (macOS Edition) ║${NC}"
    echo -e "${CYAN}╚═════════════════════════════════════╝${NC}"
}

info() { echo -e "${GREEN}[✓]${NC} $1"; }
warn() { echo -e "${YELLOW}[!]${NC} $1"; }
error() { echo -e "${RED}[✗]${NC} $1"; exit 1; }
step() { echo -e "${BLUE}[→]${NC} $1"; }

print_usage() {
    echo -e "${RED}错误: 运行所需的入参不完整。${NC}\n"
    echo "用法:"
    echo "  sudo bash $0 install -id=SERVER_ID -secret=SECRET -url=WORKER_URL [选项]"
    echo ""
    echo "必需参数:"
    echo "  -id=xxx        服务器ID"
    echo "  -secret=xxx    密钥"
    echo "  -url=xxx       上报地址"
    echo ""
    echo "可选参数:"
    echo "  -interval=N    上报间隔(秒)，默认60"
    echo "  -collect_interval=N    采样间隔(秒)，默认0"
    echo "  -ct=HOST       自定义CT测试节点"
    echo "  -cu=HOST       自定义CU测试节点"
    echo "  -cm=HOST       自定义CM测试节点"
    echo "  -bd=HOST       自定义BD测试节点"
    echo "  -interface=IFACES 指定网卡统计，多个用英文逗号分隔，默认自动汇总"
    echo "  -reset_day=N   流量重置日(1-31, 0=不重置)，默认1"
    echo "  -auto_update=0|1 自动更新探针，默认0"
    echo "  -rx_correction=N  下行流量校正(GB)，覆盖当月下行数据"
    echo "  -tx_correction=N  上行流量校正(GB)，覆盖当月上行数据"
    echo ""
    echo "示例:"
    echo "  sudo bash $0 install -id=server123 -secret=abc123 -url=https://worker.example.com"
    echo "  sudo bash $0 install -id=server123 -secret=abc123 -url=https://worker.example.com -interface=en0,bridge0"
    echo "  sudo bash $0 uninstall"
    exit 1
}

normalize_binary_value() {
    local value="${1-}" default_value="${2-}"
    [ -z "$value" ] && value="$default_value"
    case "$value" in
        0|1) printf '%s' "$value" ;;
        *) return 1 ;;
    esac
}

normalize_interface_list() {
    printf '%s' "${1:-}" | awk -F',' '
        BEGIN { out=""; bad=0; total=0 }
        {
            for (i=1; i<=NF; i++) {
                name=$i
                gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", name)
                if (name == "") continue
                if (length(name) > 64 || name !~ /^[A-Za-z0-9_.:-]+$/) { bad=1; next }
                if (!seen[name]++) {
                    out = (out == "" ? name : out "," name)
                    total += length(name)
                }
            }
        }
        END {
            if (bad || length(out) > 255 || total > 255) exit 1
            printf "%s", out
        }'
}

get_configured_net_bytes() {
    local interfaces
    interfaces=$(normalize_interface_list "${1:-}") || interfaces=""
    netstat -ib 2>/dev/null | awk -v interfaces="$interfaces" '
        BEGIN {
            split(interfaces, parts, ",")
            for (i in parts) if (parts[i] != "") wanted[parts[i]] = 1
        }
        NR==1 {
            for (i=1; i<=NF; i++) {
                if ($i == "Ibytes") rx_col = i
                if ($i == "Obytes") tx_col = i
            }
            next
        }
        rx_col && tx_col {
            iface=$1
            if (interfaces != "") {
                if (wanted[iface]) { rx += $rx_col; tx += $tx_col }
            } else if (iface != "lo0") {
                rx += $rx_col; tx += $tx_col
            }
        }
        END { printf "%.0f %.0f\n", rx+0, tx+0 }
    ' || echo "0 0"
}

check_root() {
    if [ "$(id -u)" != "0" ]; then
        error "请使用 root 权限运行此脚本: sudo bash $0"
    fi
}

detect_macos() {
    local os_name
    os_name=$(uname -s)
    if [ "$os_name" != "Darwin" ]; then
        error "此脚本仅支持 macOS 系统"
    fi
    info "macOS 环境检测通过"
}

check_dependencies() {
    step "检测系统依赖..."
    local deps="curl awk grep sed df ps netstat vm_stat sysctl"
    local missing=""
    for cmd in ${deps}; do
        if ! command -v "${cmd}" >/dev/null 2>&1; then
            missing="${missing} ${cmd}"
        else
            info "  ${cmd} ✓"
        fi
    done
    if [ -n "${missing}" ]; then
        error "缺少必要的系统命令: ${missing}"
    fi
    info "所有依赖检测通过"

}

stop_old_service() {
    step "清理可能存在的旧服务进程..."
    launchctl bootout system "${LAUNCHD_FILE}" 2>/dev/null || \
        launchctl bootout "${LAUNCHD_LABEL}" 2>/dev/null || true
    if pgrep -f "${SERVICE_NAME}.sh" >/dev/null 2>&1; then
        pkill -9 -f "${SERVICE_NAME}.sh" 2>/dev/null || true
    fi
}

create_script() {
    step "注入 macOS 监控采集探针..."

    mkdir -p /usr/local/bin

    local staged
    staged=$(mktemp "${SCRIPT_FILE}.XXXXXX") || error "无法创建探针临时文件"
    if ! cat << 'PROBE_EOF' | sed "s|__AGENT_VERSION__|${AGENT_VERSION}|g" > "$staged"
#!/bin/bash
set -u

AGENT_VERSION="__AGENT_VERSION__"
AUTO_UPDATE_DELAY_SECONDS=60
CONFIG_DIR="/Library/Application Support/cf-probe"
CONFIG_FILE="${CONFIG_DIR}/config.conf"
TRAFFIC_DATA_FILE="${CONFIG_DIR}/traffic.dat"
MAX_TRAFFIC_CORRECTION_GB=1000000
TEMP_DIR="/tmp/cf-probe"

mkdir -p "${TEMP_DIR}" 2>/dev/null || true

normalize_interface_list() {
    printf '%s' "${1:-}" | awk -F',' '
        BEGIN { out=""; bad=0; total=0 }
        {
            for (i=1; i<=NF; i++) {
                name=$i
                gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", name)
                if (name == "") continue
                if (length(name) > 64 || name !~ /^[A-Za-z0-9_.:-]+$/) { bad=1; next }
                if (!seen[name]++) {
                    out = (out == "" ? name : out "," name)
                    total += length(name)
                }
            }
        }
        END {
            if (bad || length(out) > 255 || total > 255) exit 1
            printf "%s", out
        }'
}

if [ ! -f "${CONFIG_FILE}" ]; then
    echo "[ERROR] 配置文件不存在: ${CONFIG_FILE}"
    exit 1
fi

SERVER_ID=""
SECRET=""
WORKER_URL=""
COLLECT_INTERVAL=""
REPORT_INTERVAL=""
CT_NODE=""
CU_NODE=""
CM_NODE=""
BD_NODE=""
INTERFACE=""
RESET_DAY=""
AUTO_UPDATE=""
CONFIG_MD5=""

while IFS='=' read -r key value; do
    case "$key" in
        SERVER_ID) SERVER_ID="${value%\"}"; SERVER_ID="${SERVER_ID#\"}" ;;
        SECRET) SECRET="${value%\"}"; SECRET="${SECRET#\"}" ;;
        WORKER_URL) WORKER_URL="${value%\"}"; WORKER_URL="${WORKER_URL#\"}" ;;
        COLLECT_INTERVAL) COLLECT_INTERVAL="${value%\"}"; COLLECT_INTERVAL="${COLLECT_INTERVAL#\"}" ;;
        REPORT_INTERVAL) REPORT_INTERVAL="${value%\"}"; REPORT_INTERVAL="${REPORT_INTERVAL#\"}" ;;
        CT_NODE) CT_NODE="${value%\"}"; CT_NODE="${CT_NODE#\"}" ;;
        CU_NODE) CU_NODE="${value%\"}"; CU_NODE="${CU_NODE#\"}" ;;
        CM_NODE) CM_NODE="${value%\"}"; CM_NODE="${CM_NODE#\"}" ;;
        BD_NODE) BD_NODE="${value%\"}"; BD_NODE="${BD_NODE#\"}" ;;
        INTERFACE) INTERFACE="${value%\"}"; INTERFACE="${INTERFACE#\"}" ;;
        RESET_DAY) RESET_DAY="${value%\"}"; RESET_DAY="${RESET_DAY#\"}" ;;
        AUTO_UPDATE) AUTO_UPDATE="${value%\"}"; AUTO_UPDATE="${AUTO_UPDATE#\"}" ;;
        CONFIG_MD5) CONFIG_MD5="${value%\"}"; CONFIG_MD5="${CONFIG_MD5#\"}" ;;
    esac
done < "${CONFIG_FILE}"

COLLECT_INTERVAL=${COLLECT_INTERVAL:-0}
REPORT_INTERVAL=${REPORT_INTERVAL:-60}
AUTO_UPDATE=${AUTO_UPDATE:-0}
case "$AUTO_UPDATE" in
    0|1) ;;
    *) AUTO_UPDATE=0 ;;
esac
[ -z "${RESET_DAY:-}" ] && RESET_DAY=1
case "${COLLECT_INTERVAL:-}" in ''|*[!0-9]*) COLLECT_INTERVAL=0 ;; esac
case "${REPORT_INTERVAL:-}" in ''|*[!0-9]*) REPORT_INTERVAL=60 ;; esac
[ "${REPORT_INTERVAL}" -lt 1 ] && REPORT_INTERVAL=60
if [ "${COLLECT_INTERVAL}" -gt 0 ] && [ "${REPORT_INTERVAL}" -lt "${COLLECT_INTERVAL}" ]; then
    REPORT_INTERVAL="${COLLECT_INTERVAL}"
fi
ACTIVE_INTERVAL="${REPORT_INTERVAL}"
[ "${COLLECT_INTERVAL}" -gt 0 ] && ACTIVE_INTERVAL="${COLLECT_INTERVAL}"
CONFIG_MD5=${CONFIG_MD5:-none}
DEBUG_MODE=${DEBUG_MODE:-0}
INTERFACE=$(normalize_interface_list "${INTERFACE:-}") || INTERFACE=""

log_ts() {
    date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date '+%Y-%m-%d %H:%M:%S'
}

log_info() {
    echo "[INFO] $(log_ts) $*"
}

log_debug() {
    [ "$DEBUG_MODE" = "1" ] && echo "[DEBUG] $(log_ts) $*" >&2
}

log_warn_debug() {
    [ "$DEBUG_MODE" = "1" ] && echo "[WARN] $(log_ts) $*"
}

get_install_url() {
    local url rest origin
    url="${WORKER_URL%%\?*}"
    case "$url" in
        http://*)
            rest="${url#http://}"
            origin="http://${rest%%/*}"
            ;;
        https://*)
            rest="${url#https://}"
            origin="https://${rest%%/*}"
            ;;
        *)
            return 1
            ;;
    esac
    case "$origin" in
        http://|https://) return 1 ;;
    esac
    printf '%s/install-mac.sh' "$origin"
}

schedule_agent_update() {
    if [ "${AUTO_UPDATE}" != "1" ]; then
        log_warn_debug "Auto update ignored: local AUTO_UPDATE=${AUTO_UPDATE}"
        return 0
    fi

    local now last lock_file install_url update_tmp_dir candidate_dir
    lock_file="${CONFIG_DIR}/auto_update.lock"

    now=$(date +%s)
    if [ -f "$lock_file" ]; then
        last=$(cat "$lock_file" 2>/dev/null || echo 0)
        case "$last" in ''|*[!0-9]*) last=0 ;; esac
        if [ $((now - last)) -lt 1800 ]; then
            log_warn_debug "Auto update already scheduled recently: age=$((now - last))s lock=${lock_file}"
            return 0
        fi
    fi

    mkdir -p "${CONFIG_DIR}" 2>/dev/null || true
    update_tmp_dir=""
    for candidate_dir in /tmp /var/tmp /private/tmp "${CONFIG_DIR}"; do
        if mkdir -p "$candidate_dir" 2>/dev/null && [ -d "$candidate_dir" ] && [ -w "$candidate_dir" ]; then
            update_tmp_dir="$candidate_dir"
            break
        fi
    done
    if [ -z "$update_tmp_dir" ]; then
        log_warn_debug "Auto update skipped: no writable temp dir"
        return 1
    fi
    if ! install_url=$(get_install_url); then
        log_warn_debug "Auto update skipped: invalid WORKER_URL=${WORKER_URL}"
        return 1
    fi
    local update_cmd
    update_cmd='
        sleep "$3" || exit 1
        tmp=$(mktemp "$2/cf-probe-update.XXXXXX") || exit 1
        trap "rm -f \"\$tmp\"" EXIT
        curl -fsSL --connect-timeout 5 -m 30 "$1" -o "$tmp" &&
            [ -s "$tmp" ] && grep -qx "PROBE_EOF" "$tmp" &&
            [ "$(tail -n 1 "$tmp")" = esac ] &&
            /bin/bash -n "$tmp" && /bin/bash "$tmp" install
    '
    log_debug "Auto update requested: install_url=${install_url}"
    log_debug "Auto update temp dir: ${update_tmp_dir}"
    printf '%s\n' "$now" > "$lock_file" 2>/dev/null || true

    nohup /bin/bash -c "$update_cmd" _ "$install_url" "$update_tmp_dir" "$AUTO_UPDATE_DELAY_SECONDS" >/dev/null 2>&1 &
    log_info "Auto update scheduled after ${AUTO_UPDATE_DELAY_SECONDS}s"
    return 0
}

# 动态检测 stdout 指向的日志文件
PROBE_LOG_FILE=""
if [ -L /dev/fd/1 ]; then
    _log_target=$(readlink /dev/fd/1 2>/dev/null || echo "")
    [ -f "$_log_target" ] && [ -w "$_log_target" ] && PROBE_LOG_FILE="$_log_target"
fi

rotate_log_if_needed() {
    [ -f "$1" ] || return 0
    local _sz
    _sz=$(wc -c < "$1" 2>/dev/null || echo 0)
    [ "${_sz:-0}" -gt 1048576 ] || return 0
    local _lines
    _lines=$(wc -l < "$1" 2>/dev/null || echo 0)
    if [ "${_lines}" -eq 1 ]; then
        : > "$1" 2>/dev/null
        return 0
    fi
    local _tmp="${1}.rot.$$"
    tail -c 102400 "$1" > "$_tmp" 2>/dev/null || { rm -f "$_tmp"; return 0; }
    : > "$1" 2>/dev/null
    cat "$_tmp" >> "$1" 2>/dev/null || true
    rm -f "$_tmp" 2>/dev/null || true
}

persist_dynamic_config() {
    local tmp_file="${CONFIG_FILE}.tmp.$$"
    awk -v collect="$1" -v report="$2" -v reset="$3" -v md5="$4" -v ct="$5" -v cu="$6" -v cm="$7" -v bd="$8" -v iface="$9" '
        BEGIN { c=0; r=0; d=0; m=0; tct=0; tcu=0; tcm=0; tbd=0; ni=0 }
        /^COLLECT_INTERVAL=/ { print "COLLECT_INTERVAL=\"" collect "\""; c=1; next }
        /^REPORT_INTERVAL=/ { print "REPORT_INTERVAL=\"" report "\""; r=1; next }
        /^RESET_DAY=/ { print "RESET_DAY=\"" reset "\""; d=1; next }
        /^CONFIG_MD5=/ { print "CONFIG_MD5=\"" md5 "\""; m=1; next }
        /^CT_NODE=/ { print "CT_NODE=\"" ct "\""; tct=1; next }
        /^CU_NODE=/ { print "CU_NODE=\"" cu "\""; tcu=1; next }
        /^CM_NODE=/ { print "CM_NODE=\"" cm "\""; tcm=1; next }
        /^BD_NODE=/ { print "BD_NODE=\"" bd "\""; tbd=1; next }
        /^INTERFACE=/ { print "INTERFACE=\"" iface "\""; ni=1; next }
        { print }
        END {
            if (!c) print "COLLECT_INTERVAL=\"" collect "\""
            if (!r) print "REPORT_INTERVAL=\"" report "\""
            if (!d) print "RESET_DAY=\"" reset "\""
            if (!m) print "CONFIG_MD5=\"" md5 "\""
            if (!tct) print "CT_NODE=\"" ct "\""
            if (!tcu) print "CU_NODE=\"" cu "\""
            if (!tcm) print "CM_NODE=\"" cm "\""
            if (!tbd) print "BD_NODE=\"" bd "\""
            if (!ni) print "INTERFACE=\"" iface "\""
        }
    ' "$CONFIG_FILE" > "$tmp_file" || { rm -f "$tmp_file"; return 1; }
    chmod 600 "$tmp_file" 2>/dev/null || true
    chown root:wheel "$tmp_file" 2>/dev/null || true
    mv "$tmp_file" "$CONFIG_FILE"
}

apply_remote_config() {
    local response_file="$1" header_file="$2" body bytes new_md5
    local new_collect new_report new_reset new_schema new_ct new_cu new_cm new_bd new_interface
    local new_rx_corr new_tx_corr new_update has_config
    bytes=$(wc -c < "$response_file" 2>/dev/null || echo 9999)
    if [ "$bytes" -gt 1024 ]; then
        log_warn_debug "Remote config rejected: response too large bytes=${bytes}"
        return 1
    fi
    body=$(cat "$response_file" 2>/dev/null) || return 1
    log_debug "Remote config raw: bytes=${bytes} body=${body}"
    case "$body" in
        '') log_warn_debug "Remote config rejected: empty body"; return 1 ;;
        *[!A-Za-z0-9_=\&.,:-]*) log_warn_debug "Remote config rejected: invalid characters body=${body}"; return 1 ;;
    esac

    new_collect=""
    new_report=""
    new_reset=""
    new_schema=""
    new_ct=""
    new_cu=""
    new_cm=""
    new_bd=""
    new_interface=""
    new_rx_corr=""
    new_tx_corr=""
    new_update=""
    IFS='&' read -ra _fields <<< "$body"
    for _f in "${_fields[@]}"; do
        _k="${_f%%=*}"; _v="${_f#*=}"
        case "$_k" in
            collect_interval) new_collect="$_v" ;;
            report_interval)  new_report="$_v" ;;
            reset_day)        new_reset="$_v" ;;
            schema_version)   new_schema="$_v" ;;
            custom_ct)        new_ct="$_v" ;;
            custom_cu)        new_cu="$_v" ;;
            custom_cm)        new_cm="$_v" ;;
            custom_bd)        new_bd="$_v" ;;
            interface)        new_interface="$_v" ;;
            rx_correction)    new_rx_corr="$_v" ;;
            tx_correction)    new_tx_corr="$_v" ;;
            update)           new_update="$_v" ;;
            '')               ;;
            *)                log_warn_debug "Remote config rejected: unknown field=${_k}"; return 1 ;;
        esac
    done

    has_config=0
    if [ -n "${new_collect:-}" ] || [ -n "${new_report:-}" ] || [ -n "${new_reset:-}" ] || [ -n "${new_schema:-}" ] || [ -n "${new_interface:-}" ]; then
        has_config=1
    fi
    log_debug "Remote config parsed: has_config=${has_config} update=${new_update:-} collect=${new_collect:-} report=${new_report:-} reset=${new_reset:-} schema=${new_schema:-} interface=${new_interface:-} rx_corr=${new_rx_corr:-} tx_corr=${new_tx_corr:-}"

    if [ "$has_config" = "0" ]; then
        if [ "$new_update" = "1" ]; then
            log_debug "Remote update-only instruction received"
            schedule_agent_update
            return 0
        fi
        log_warn_debug "Remote config rejected: no config fields and update=${new_update:-}"
        return 1
    fi

    new_md5=$(awk 'tolower($1)=="x-agent-config-md5:" { gsub("\r", "", $2); print tolower($2); exit }' "$header_file")
    if [ "${#new_md5}" -ne 32 ]; then
        log_warn_debug "Remote config rejected: invalid md5 length md5=${new_md5:-}"
        return 1
    fi
    case "$new_md5" in *[!0-9a-f]*) log_warn_debug "Remote config rejected: invalid md5 chars md5=${new_md5}"; return 1 ;; esac
    log_debug "Remote config md5: current=${CONFIG_MD5:-none} remote=${new_md5}"

    case "$new_collect" in 0|1|2|5|10) ;; *) log_warn_debug "Remote config rejected: invalid collect_interval=${new_collect:-}"; return 1 ;; esac
    case "$new_report" in 30|60|120|180) ;; *) log_warn_debug "Remote config rejected: invalid report_interval=${new_report:-}"; return 1 ;; esac
    case "$new_reset" in 0|[1-9]|1[0-9]|2[0-9]|30|31) ;; *) log_warn_debug "Remote config rejected: invalid reset_day=${new_reset:-}"; return 1 ;; esac
    case "$new_update" in ''|0|1) ;; *) log_warn_debug "Remote config rejected: invalid update=${new_update}"; return 1 ;; esac
    if [ "$new_schema" != "3" ]; then
        log_warn_debug "Remote config rejected: invalid schema_version=${new_schema:-}"
        return 1
    fi
    new_interface=$(normalize_interface_list "${new_interface:-}") || { log_warn_debug "Remote config rejected: invalid interface=${new_interface:-}"; return 1; }
    if [ "$new_report" -lt "$new_collect" ]; then
        log_warn_debug "Remote config rejected: report_interval=${new_report} less than collect_interval=${new_collect}"
        return 1
    fi

    if [ "$new_md5" != "${CONFIG_MD5:-none}" ]; then
        persist_dynamic_config "$new_collect" "$new_report" "$new_reset" "$new_md5" "$new_ct" "$new_cu" "$new_cm" "$new_bd" "$new_interface" || return 1
        COLLECT_INTERVAL="$new_collect"
        REPORT_INTERVAL="$new_report"
        RESET_DAY="$new_reset"
        CT_NODE="$new_ct"
        CU_NODE="$new_cu"
        CM_NODE="$new_cm"
        BD_NODE="$new_bd"
        INTERFACE="$new_interface"
        CONFIG_MD5="$new_md5"
        ACTIVE_INTERVAL="$REPORT_INTERVAL"
        [ "$COLLECT_INTERVAL" -gt 0 ] && ACTIVE_INTERVAL="$COLLECT_INTERVAL"
        NET_STAT=$(get_net_bytes)
        RX_PREV=${NET_STAT%% *}; RX_PREV=${RX_PREV:-0}
        TX_PREV=${NET_STAT##* }; TX_PREV=${TX_PREV:-0}
        PREV_LOOP_CS=$LOOP_START_CS
        log_info "Dynamic configuration applied: md5=${CONFIG_MD5} interface=${INTERFACE:-auto} ct=${CT_NODE:-} cu=${CU_NODE:-} cm=${CM_NODE:-} bd=${BD_NODE:-}"

        if kill -0 "$WORKER_PID" 2>/dev/null; then
            pkill -P "$WORKER_PID" 2>/dev/null || true
            kill "$WORKER_PID" 2>/dev/null || true
            wait "$WORKER_PID" 2>/dev/null || true
        fi
        rm -f "${TEMP_DIR}/.cf_probe_"* 2>/dev/null || true
        run_network_worker &
        WORKER_PID=$!
    fi

    if [ -n "$new_rx_corr" ] || [ -n "$new_tx_corr" ]; then
        if apply_traffic_correction "$new_rx_corr" "$new_tx_corr"; then
            send_correction_confirm "$new_rx_corr" "$new_tx_corr" || true
        fi
    fi

    if [ "$new_update" = "1" ]; then
        log_debug "Remote config includes update=1"
        schedule_agent_update || true
    fi
    return 0
}

normalize_correction_value() {
    local val="${1:-0}"
    [ -z "$val" ] && val=0
    printf '%s' "$val"
}

is_valid_correction_value() {
    local val
    val=$(normalize_correction_value "$1")
    awk -v v="$val" -v max="$MAX_TRAFFIC_CORRECTION_GB" 'BEGIN { exit !(v ~ /^[0-9]+([.][0-9]+)?$/ && v + 0 >= 0 && v + 0 <= max) }'
}

send_correction_confirm() {
    local rx_val tx_val payload http_code
    rx_val=$(normalize_correction_value "$1")
    tx_val=$(normalize_correction_value "$2")
    is_valid_correction_value "$rx_val" && is_valid_correction_value "$tx_val" || return 1
    payload="{\"id\":\"$SERVER_ID\",\"secret\":\"$SECRET\",\"rx_correction\":$rx_val,\"tx_correction\":$tx_val}"
    http_code=$(curl -skS -o /dev/null -w "%{http_code}" -X POST \
        -H "Content-Type: application/json" \
        -d "$payload" -m 4 --connect-timeout 2 "$WORKER_URL" 2>/dev/null || echo 000)
    case "$http_code" in ''|*[!0-9]*) http_code=000 ;; esac
    if [ "$http_code" -ge 200 ] && [ "$http_code" -lt 300 ]; then
        log_info "Traffic correction confirm sent: RX=${rx_val}GB TX=${tx_val}GB"
        return 0
    fi
    log_warn_debug "Traffic correction confirm failed: http=${http_code} RX=${rx_val}GB TX=${tx_val}GB"
    return 1
}

apply_traffic_correction() {
    local rx_val="${1:-0}"
    local tx_val="${2:-0}"
    [ -z "$rx_val" ] && rx_val=0
    [ -z "$tx_val" ] && tx_val=0
    is_valid_correction_value "$rx_val" && is_valid_correction_value "$tx_val" || return 1
    local rx_bytes=0 tx_bytes=0
    rx_bytes=$(printf '%s' "$rx_val" | awk '{printf "%.0f", $1 * 1024 * 1024 * 1024}')
    tx_bytes=$(printf '%s' "$tx_val" | awk '{printf "%.0f", $1 * 1024 * 1024 * 1024}')
    local saved_rx_prev=0 saved_tx_prev=0 saved_rx_period=0 saved_tx_period=0 saved_last_check=0 saved_period_start=0
    if [ -f "${TRAFFIC_DATA_FILE}" ]; then
        while IFS='=' read -r key value; do
            case "$key" in
                RX_PREV) saved_rx_prev="${value%%\"*}"; saved_rx_prev="${saved_rx_prev#\"}" ;;
                TX_PREV) saved_tx_prev="${value%%\"*}"; saved_tx_prev="${saved_tx_prev#\"}" ;;
                RX_PERIOD) saved_rx_period="${value%%\"*}"; saved_rx_period="${saved_rx_period#\"}" ;;
                TX_PERIOD) saved_tx_period="${value%%\"*}"; saved_tx_period="${saved_tx_period#\"}" ;;
                LAST_CHECK) saved_last_check="${value%%\"*}"; saved_last_check="${saved_last_check#\"}" ;;
                PERIOD_START) saved_period_start="${value%%\"*}"; saved_period_start="${saved_period_start#\"}" ;;
            esac
        done < "${TRAFFIC_DATA_FILE}"
    fi
    local now_ts
    now_ts=$(date +%s)
    local current_net
    current_net=$(get_net_bytes)
    saved_rx_prev=$(echo "${current_net}" | awk '{print $1}'); saved_rx_prev=${saved_rx_prev:-0}
    saved_tx_prev=$(echo "${current_net}" | awk '{print $2}'); saved_tx_prev=${saved_tx_prev:-0}
    saved_rx_period=${rx_bytes}
    saved_tx_period=${tx_bytes}
    log_info "Traffic correction applied: RX=${rx_val}GB (${rx_bytes} bytes) TX=${tx_val}GB (${tx_bytes} bytes)"
    mkdir -p "${CONFIG_DIR}" 2>/dev/null || true
    cat > "${TRAFFIC_DATA_FILE}.tmp" << EOF
RX_PREV=${saved_rx_prev}
TX_PREV=${saved_tx_prev}
RX_PERIOD=${saved_rx_period}
TX_PERIOD=${saved_tx_period}
LAST_CHECK=${now_ts}
PERIOD_START=${saved_period_start}
INTERFACE=${INTERFACE:-}
EOF
    mv "${TRAFFIC_DATA_FILE}.tmp" "${TRAFFIC_DATA_FILE}" 2>/dev/null || true
}

escape_json() {
    local val="${1:-}"
    val="${val//\\/\\\\}"
    val="${val//\"/\\\"}"
    val="${val//$'\n'/ }"
    val="${val//$'\r'/}"
    echo -n "$val"
}

json_probe_value() {
    local node="${1:-}"
    local value="${2:-}"
    if [ -z "$node" ]; then
        printf 'false'
    else
        printf '"%s"' "$(escape_json "$value")"
    fi
}

get_net_bytes() {
    local interfaces="${INTERFACE:-}"
    netstat -ib 2>/dev/null | awk -v interfaces="${interfaces}" '
        BEGIN {
            split(interfaces, parts, ",")
            for (i in parts) if (parts[i] != "") wanted[parts[i]] = 1
        }
        NR==1 {
            for (i=1; i<=NF; i++) {
                if ($i == "Ibytes") rx_col = i
                if ($i == "Obytes") tx_col = i
            }
            next
        }
        rx_col && tx_col {
            iface=$1
            if (interfaces != "") {
                if (wanted[iface]) { rx += $rx_col; tx += $tx_col }
            } else if (iface != "lo0") {
                rx += $rx_col
                tx += $tx_col
            }
        }
        END { printf "%.0f %.0f\n", rx+0, tx+0 }
    ' || echo "0 0"
}

is_leap_year() {
    local year=$1
    [ $((year % 4)) -eq 0 ] && [ $((year % 100)) -ne 0 ] || [ $((year % 400)) -eq 0 ]
}

to_decimal() {
    local value="${1:-0}"
    value=$(printf '%s' "$value" | sed 's/^0*//')
    case "$value" in ''|*[!0-9]*) value=0 ;; esac
    printf '%s' "$value"
}

get_period_start_ts() {
    local reset_day="${1:-0}"
    [ "${reset_day}" -eq 0 ] 2>/dev/null && { echo "0"; return; }
    local now_ts="${2:-0}"
    local year month day
    year=$(date -u -r "${now_ts}" '+%Y' 2>/dev/null || echo "")
    month=$(date -u -r "${now_ts}" '+%m' 2>/dev/null || echo "")
    day=$(date -u -r "${now_ts}" '+%d' 2>/dev/null || echo "")

    # date 失败时回退为当前时间
    if [ -z "$year" ] || [ -z "$month" ] || [ -z "$day" ]; then
        year=$(date -u '+%Y' 2>/dev/null || echo "1970")
        month=$(date -u '+%m' 2>/dev/null || echo "01")
        day=$(date -u '+%d' 2>/dev/null || echo "01")
    fi
    month=$(to_decimal "${month}")
    day=$(to_decimal "${day}")

    local target_day month_str
    target_day=$(to_decimal "${reset_day}")
    month_str=$(printf "%02d" "${month}")
    case "${month}" in
        2)
            if is_leap_year "${year}"; then
                [ "${target_day}" -gt 29 ] && target_day=29
            else
                [ "${target_day}" -gt 28 ] && target_day=28
            fi
            ;;
        4|6|9|11) [ "${target_day}" -gt 30 ] && target_day=30 ;;
    esac

    local period_start_ts
    if [ "${day}" -ge "${target_day}" ]; then
        period_start_ts=$(date -u -j -f "%Y-%m-%d %H:%M:%S" "${year}-${month_str}-${target_day} 00:00:00" '+%s' 2>/dev/null || echo "${now_ts}")
    else
        local prev_month=$((month - 1))
        [ "${prev_month}" -eq 0 ] && { prev_month=12; year=$((year - 1)); }
        local prev_month_str=$(printf "%02d" "${prev_month}")
        case "${prev_month}" in
            2)
                if is_leap_year "${year}"; then
                    [ "${target_day}" -gt 29 ] && target_day=29
                else
                    [ "${target_day}" -gt 28 ] && target_day=28
                fi
                ;;
            4|6|9|11) [ "${target_day}" -gt 30 ] && target_day=30 ;;
        esac
        period_start_ts=$(date -u -j -f "%Y-%m-%d %H:%M:%S" "${year}-${prev_month_str}-${target_day} 00:00:00" '+%s' 2>/dev/null || echo "${now_ts}")
    fi
    echo "${period_start_ts}"
}

calc_monthly_traffic() {
    local current_rx="${1:-0}"
    local current_tx="${2:-0}"
    local reset_day="${RESET_DAY:-1}"
    local now_ts
    now_ts=$(date '+%s')
    
    mkdir -p "${CONFIG_DIR}" 2>/dev/null || true
    
    local saved_rx_prev=0 saved_tx_prev=0 saved_rx_period=0 saved_tx_period=0 saved_last_check=0 saved_period_start=0 saved_interface=""
    if [ -f "${TRAFFIC_DATA_FILE}" ]; then
        local tmp_rx_prev tmp_tx_prev tmp_rx_period tmp_tx_period tmp_last_check tmp_period_start tmp_interface
        while IFS='=' read -r key value; do
            case "$key" in
                RX_PREV) tmp_rx_prev="${value:-0}" ;;
                TX_PREV) tmp_tx_prev="${value:-0}" ;;
                RX_PERIOD) tmp_rx_period="${value:-0}" ;;
                TX_PERIOD) tmp_tx_period="${value:-0}" ;;
                LAST_CHECK) tmp_last_check="${value:-0}" ;;
                PERIOD_START) tmp_period_start="${value:-0}" ;;
                INTERFACE) tmp_interface="${value:-}" ;;
            esac
        done < "${TRAFFIC_DATA_FILE}"
        saved_rx_prev=${tmp_rx_prev:-0}; saved_tx_prev=${tmp_tx_prev:-0}
        saved_rx_period=${tmp_rx_period:-0}; saved_tx_period=${tmp_tx_period:-0}
        saved_last_check=${tmp_last_check:-0}; saved_period_start=${tmp_period_start:-0}
        saved_interface=${tmp_interface:-}
    fi

    if [ "${saved_interface}" != "${INTERFACE:-}" ]; then
        saved_rx_prev=0; saved_tx_prev=0
        saved_rx_period=0; saved_tx_period=0
        saved_last_check=0; saved_period_start=0
    fi
    
    local period_start_ts
    period_start_ts=$(get_period_start_ts "${reset_day}" "${now_ts}")
    case "${period_start_ts}" in ''|*[!0-9]*) period_start_ts=0 ;; esac
    
    local rx_delta=0 tx_delta=0
    if [ "${saved_last_check}" -ne 0 ]; then
        if [ "${current_rx}" -lt "${saved_rx_prev}" ] || [ "${current_tx}" -lt "${saved_tx_prev}" ]; then
            rx_delta=0; tx_delta=0
        else
            rx_delta=$((current_rx - saved_rx_prev))
            tx_delta=$((current_tx - saved_tx_prev))
        fi
        
        if [ "${period_start_ts}" -ne 0 ] && [ "${period_start_ts}" -ne "${saved_period_start}" ] && [ "${saved_period_start}" -ne 0 ]; then
            saved_rx_period="${rx_delta}"; saved_tx_period="${tx_delta}"
        else
            saved_rx_period=$((saved_rx_period + rx_delta))
            saved_tx_period=$((saved_tx_period + tx_delta))
        fi
    else
        saved_rx_period=0
        saved_tx_period=0
    fi
    
    cat > "${TRAFFIC_DATA_FILE}.tmp" << EOF
RX_PREV=${current_rx}
TX_PREV=${current_tx}
RX_PERIOD=${saved_rx_period}
TX_PERIOD=${saved_tx_period}
LAST_CHECK=${now_ts}
PERIOD_START=${period_start_ts}
INTERFACE=${INTERFACE:-}
EOF
    mv "${TRAFFIC_DATA_FILE}.tmp" "${TRAFFIC_DATA_FILE}" 2>/dev/null || true
    
    echo "${saved_rx_period} ${saved_tx_period}"
}

get_cpu_stat() {
    local ticks user nice sys intr idle total delta
    ticks=$(sysctl -n kern.cp_time 2>/dev/null || true)
    if [ -n "$ticks" ]; then
        read -r user nice sys intr idle <<EOF
$ticks
EOF
        total=$((user + nice + sys + intr + idle))
        delta=$((total - PREV_CPU_TOTAL))
        CPU="0.00"
        if [ "$delta" -gt 0 ]; then
            printf -v CPU '%.2f' "$(((delta - idle + PREV_CPU_IDLE) * 100 / delta))"
        fi
        PREV_CPU_TOTAL=$total
        PREV_CPU_IDLE=$idle
    else
        CPU=$(top -l 1 -n 0 2>/dev/null | awk '/CPU usage/ {printf "%.2f", $3 + $5; exit}')
        CPU=${CPU:-0.00}
    fi
}

get_memory_stats() {
    vm_stat 2>/dev/null | awk -v total="$MEM_TOTAL_BYTES" -v page="$PAGE_SIZE" '
        /page size of/ && !page { page=$8 }
        /^Pages (free|inactive|speculative):/ { available+=$3 }
        END {
            used=total-available*(page ? page : 4096)
            print int((used>0 ? used : 0)/1048576)
        }
    '
}

get_swap_stats() {
    sysctl vm.swapusage 2>/dev/null | awk '
        function mb(value) { return value * (value ~ /G$/ ? 1024 : 1) }
        {
            for (i=1; i<=NF-2; i++) {
                if ($i == "total") total=mb($(i+2))
                if ($i == "used") used=mb($(i+2))
            }
        }
        END { printf "%.0f %.0f\n", total, used }
    '
}

get_gpu_metrics() {
    local gpu_usage="null"
    local gpu_names="$GPU_NAMES"
    local gpu_info_array=null
    local gpu_count=0

    if [ -n "${gpu_names}" ]; then
        if [ "$(id -u)" = "0" ] && command -v powermetrics >/dev/null 2>&1; then
            local pm_output=""
            
            pm_output=$(powermetrics --samplers=gpu_power -i1 -n1 2>/dev/null || true)
            if [ -n "${pm_output}" ]; then
                gpu_usage=$(echo "${pm_output}" | awk '/gpu_active|GPU active|active percentage|utilization|active%/ {for(i=1;i<=NF;i++) if($i ~ /^[0-9]+%?$/) {sub(/%/,"",$i); print $i; exit}}' || true)
            fi

            if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
                pm_output=$(powermetrics --samplers=gpu -i1 -n1 2>/dev/null || true)
                if [ -n "${pm_output}" ]; then
                    gpu_usage=$(echo "${pm_output}" | awk '/gpu_active|GPU active|active percentage|utilization|active%/ {for(i=1;i<=NF;i++) if($i ~ /^[0-9]+%?$/) {sub(/%/,"",$i); print $i; exit}}' || true)
                fi
            fi

            if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
                pm_output=$(powermetrics --samplers=power -i1 -n1 2>/dev/null || true)
                if [ -n "${pm_output}" ]; then
                    gpu_usage=$(echo "${pm_output}" | awk '/gpu_active|GPU active|active percentage|utilization|active%/ {for(i=1;i<=NF;i++) if($i ~ /^[0-9]+%?$/) {sub(/%/,"",$i); print $i; exit}}' || true)
                fi
            fi

            if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
                pm_output=$(powermetrics -i1 -n1 2>/dev/null || true)
                if [ -n "${pm_output}" ]; then
                    gpu_usage=$(echo "${pm_output}" | awk '/gpu_active|GPU active|active percentage|utilization|active%/ {for(i=1;i<=NF;i++) if($i ~ /^[0-9]+%?$/) {sub(/%/,"",$i); print $i; exit}}' || true)
                fi
            fi

            if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
                pm_output=$(powermetrics --samplers=gpu_power -i1 -n1 2>/dev/null || true)
                if [ -n "${pm_output}" ]; then
                    gpu_usage=$(echo "${pm_output}" | grep -oE '[0-9]+%' | head -1 | tr -d '%' || true)
                fi
            fi

            if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
                pm_output=$(powermetrics --samplers=gpu_power -i1 -n1 2>/dev/null || true)
                if [ -n "${pm_output}" ]; then
                    gpu_usage=$(echo "${pm_output}" | grep -oE '[0-9]+' | head -1 || true)
                fi
            fi
        fi

        if [ -z "${gpu_usage}" ] || ! echo "${gpu_usage}" | grep -qE '^[0-9]+$'; then
            gpu_usage="null"
        else
            gpu_usage=$((10#${gpu_usage}))
        fi

        local midx=0
        while IFS= read -r gpu_name; do
            [ -z "${gpu_name}" ] && continue
            local gpu_name_escaped
            gpu_name_escaped=$(escape_json "${gpu_name}")
            if [ "${gpu_info_array}" != "null" ]; then
                gpu_info_array="${gpu_info_array},{\"name\":\"${gpu_name_escaped}\",\"info\":${gpu_usage},\"id\":\"${midx}\"}"
            else
                gpu_info_array="{\"name\":\"${gpu_name_escaped}\",\"info\":${gpu_usage},\"id\":\"${midx}\"}"
            fi
            midx=$((midx + 1))
            gpu_count=$((gpu_count + 1))
        done <<EOF
${gpu_names}
EOF
    fi

    if [ "${gpu_count}" -gt 0 ]; then
        printf '[%s]' "${gpu_info_array}"
    else
        printf 'null'
    fi
}

json_string_or_null() {
    local val="${1:-}"
    if [ -z "${val}" ]; then
        echo "null"
    else
        echo "\"$(escape_json "${val}")\""
    fi
}

get_time_ms() {
    local ts
    ts=$(date +%s%3N 2>/dev/null || true)
    case "${ts}" in
        ''|*[!0-9]*) ;;
        ?????????????) echo "${ts}"; return 0 ;;
        ??????????????*) echo "${ts:0:13}"; return 0 ;;
    esac

    ts=$(date +%s%N 2>/dev/null || true)
    case "${ts}" in
        ''|*[!0-9]*) ;;
        ???????????????????) echo "${ts:0:13}"; return 0 ;;
    esac

    if command -v perl >/dev/null 2>&1; then
        perl -MTime::HiRes=time -e 'printf "%.0f\n", time() * 1000' 2>/dev/null && return 0
    fi
    return 1
}

has_nc_zero_io() {
    command -v nc >/dev/null 2>&1 || return 1
    nc -h 2>&1 | grep -q -e '-z' || return 1
    nc -h 2>&1 | grep -q -e '-w' || return 1
}

get_tcp_ping_nc() {
    local host="${1:-}"
    local port="${2:-443}"
    local start end ms

    start=$(get_time_ms) || return 1
    if nc -z -w 2 "${host}" "${port}" >/dev/null 2>&1; then
        end=$(get_time_ms) || return 1
        ms=$((end - start))
        [ "${ms}" -lt 1 ] && ms=1
        echo "${ms}"
        return 0
    fi
    return 1
}

split_probe_target() {
    local target="${1:-}"
    local default_port="${2:-443}"
    local probe_host="$target"
    local probe_port="$default_port"

    case "$target" in
        ''|*[!A-Za-z0-9._:-]*) return 1 ;;
        *:*)
            case "${target#*:}" in *:*) return 1 ;; esac
            probe_host="${target%:*}"
            probe_port="${target##*:}"
            ;;
    esac

    case "$probe_host" in ''|-*) return 1 ;; esac
    case "$probe_port" in ''|*[!0-9]*|??????*) return 1 ;; esac
    [ "$probe_port" -ge 1 ] && [ "$probe_port" -le 65535 ] || return 1

    echo "${probe_host} ${probe_port}"
    return 0
}

get_probe() {
    local target="${1:-}"
    local count="${2:-4}"
    local port="${3:-443}"

    if [ -z "$target" ]; then
        echo "null 100"
        return
    fi

    local host probe_target
    if ! probe_target=$(split_probe_target "$target" "$port"); then
        echo "null 100"
        return
    fi
    host="${probe_target% *}"
    port="${probe_target##* }"

    if has_nc_zero_io && get_time_ms >/dev/null 2>&1; then
        local ok=0 values="" i=1 rtt
        while [ "$i" -le "$count" ]; do
            rtt=$(get_tcp_ping_nc "$host" "$port" 2>/dev/null)
            if [ -n "$rtt" ]; then
                ok=$((ok + 1))
                values="$values $rtt"
            fi
            i=$((i + 1))
        done
        if [ "$ok" -gt 0 ]; then
            local sorted median_val n=$ok
            sorted=$(echo "$values" | tr ' ' '\n' | grep -v '^$' | sort -n)
            if [ $((n % 2)) -eq 1 ]; then
                median_val=$(echo "$sorted" | sed -n "$(( (n + 1) / 2 ))p")
            else
                local a b
                a=$(echo "$sorted" | sed -n "$(( n / 2 ))p")
                b=$(echo "$sorted" | sed -n "$(( n / 2 + 1 ))p")
                median_val=$(( (a + b) / 2 ))
            fi
            echo "$median_val $(( (count - ok) * 100 / count ))"
        else
            echo "null 100"
        fi
        return
    fi

    local icmp_out
    icmp_out=$(ping -c "$count" -W 2000 "$host" 2>/dev/null)
    local avg_rtt loss
    avg_rtt=$(echo "$icmp_out" | awk -F'[/ ]' '/^rtt/{print $8}' | cut -d. -f1)
    loss=$(echo "$icmp_out" | awk '/packet loss/{for(i=1;i<=NF;i++) if($i~/[0-9]+%/){gsub(/%/,"",$i);printf "%d",$i;exit}}')
    [ -z "$avg_rtt" ] && avg_rtt="null"
    [ -z "$loss" ] && loss=100
    echo "$avg_rtt $loss"
}

CT_NODE="${CT_NODE:-}"
CU_NODE="${CU_NODE:-}"
CM_NODE="${CM_NODE:-}"
BD_NODE="${BD_NODE:-}"

write_probe_result() {
    local dest="${1:-}"
    shift
    local tmp="${dest}.tmp"
    rm -f "${tmp}"
    "$@" > "${tmp}" 2>/dev/null || true
    if [ -s "${tmp}" ]; then
        mv "${tmp}" "${dest}"
    else
        rm -f "${tmp}" "${dest}"
    fi
}

get_cf_trace_ip() {
    local curl_family="$1"
    local ip_value
    ip_value=$(curl "$curl_family" --noproxy cloudflare.com -s -m 5 --connect-timeout 5 https://cloudflare.com/cdn-cgi/trace 2>/dev/null | awk -F= '$1 == "ip" { print $2; exit }') || ip_value=""
    if [ -n "${ip_value}" ]; then
        printf '%s\n' "${ip_value}"
    else
        printf '0\n'
    fi
}

refresh_probe_async() {
    [ -n "${CT_NODE:-}" ] && write_probe_result "${TEMP_DIR}/.cf_probe_ct" get_probe "${CT_NODE}" 4 443 &
    [ -n "${CU_NODE:-}" ] && write_probe_result "${TEMP_DIR}/.cf_probe_cu" get_probe "${CU_NODE}" 4 443 &
    [ -n "${CM_NODE:-}" ] && write_probe_result "${TEMP_DIR}/.cf_probe_cm" get_probe "${CM_NODE}" 4 443 &
    [ -n "${BD_NODE:-}" ] && write_probe_result "${TEMP_DIR}/.cf_probe_bd" get_probe "${BD_NODE}" 4 443 &
    wait
}

run_network_worker() {
    set -u
    local last_ip=0
    local last_probe=0
    local probe_interval="${REPORT_INTERVAL:-60}"
    case "${probe_interval}" in ''|*[!0-9]*) probe_interval=60 ;; esac
    [ "${probe_interval}" -lt 30 ] && probe_interval=30
    [ "${probe_interval}" -gt 60 ] && probe_interval=60

    while true; do
        local now; now=$(date +%s)

        if [ $((now - last_ip)) -ge 600 ] || [ "${last_ip}" -eq 0 ]; then
            get_cf_trace_ip "-4" > "${TEMP_DIR}/.cf_ipv4.tmp" && mv "${TEMP_DIR}/.cf_ipv4.tmp" "${TEMP_DIR}/.cf_ipv4" || true
            (if route -n get -inet6 default >/dev/null 2>&1; then get_cf_trace_ip "-6"; else echo "0"; fi) > "${TEMP_DIR}/.cf_ipv6.tmp" && mv "${TEMP_DIR}/.cf_ipv6.tmp" "${TEMP_DIR}/.cf_ipv6" || true
            last_ip="${now}"
        fi

        if [ $((now - last_probe)) -ge "${probe_interval}" ] || [ "${last_probe}" -eq 0 ]; then
            refresh_probe_async
            last_probe="${now}"
        fi
        sleep 5
    done
}

wait_for_network() {
    local max_wait=30
    local wait_step=2
    local waited=0
    while [ "${waited}" -lt "${max_wait}" ]; do
        if ping -c 1 -t 1 8.8.8.8 2>/dev/null | grep -q "64 bytes"; then
            return 0
        fi
        sleep "${wait_step}"
        waited=$((waited + wait_step))
    done
    return 0
}

echo "[INFO] CF-Server-Monitor Probe Engine Starting..."
echo "[INFO] Waiting for network availability..."
wait_for_network
echo "[INFO] Network ready, proceeding with initialization..."

NET_STAT=$(get_net_bytes)
RX_PREV=${NET_STAT%% *}; RX_PREV=${RX_PREV:-0}
TX_PREV=${NET_STAT##* }; TX_PREV=${TX_PREV:-0}

PREV_LOOP_CS=0
PREV_CPU_TOTAL=0
PREV_CPU_IDLE=0

# 缓存间隔定义
DISK_CHECK_INTERVAL=120          # 硬盘检测：2分钟
LAST_DISK_CHECK=0
# 状态检测：固定60秒
STATUS_CHECK_INTERVAL=60
LAST_STATUS_CHECK=0

# set -u 安全初始化：所有缓存变量在循环前初始化为默认值
DISK_TOTAL=0; DISK_USED=0
OS=""; ARCH=""; KERNEL_VERSION=""; BOOT_TIME=0; CPU_INFO=""; CPU_CORES=1
GPU_INFO_VALUE="null"; LOAD_AVG="0 0 0"; PROCESSES=0; TCP_CONN=0; UDP_CONN=0
RX_MONTHLY=0; TX_MONTHLY=0

echo "[INFO] CF-Server-Monitor Probe Engine Started Successfully."

run_network_worker &
WORKER_PID=$!

# 上报连接/总超时（秒）；校正确认和更新下载各有独立预算。
REPORT_CONNECT_TIMEOUT=3
REPORT_TOTAL_TIMEOUT=8
MAX_SAMPLES=300
MAX_SAMPLE_BYTES=65536
MAX_SAMPLE_AGE=900
DROPPED_SAMPLES=0
NEXT_DROP_LOG_CS=0
STATIC_REFRESH_INTERVAL=3600

# 采样、退避和缓存按单调时钟计时，只有线上时间戳使用 Unix 时间。
read_clock() {
    NOW_CS=$(/usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC \
        -e 'print int(clock_gettime(CLOCK_MONOTONIC)*100)' 2>/dev/null) || NOW_CS=$((SECONDS * 100))
}

wait_for_sample() {
    local period delay
    read_clock
    period=$((ACTIVE_INTERVAL * 100))
    [ "$period" -gt 0 ] || period=100
    NEXT_SAMPLE_CS=$((NEXT_SAMPLE_CS + period))
    # 跳过已错过的节拍；兼容仅支持整数 sleep 的 BusyBox。
    if [ "$NEXT_SAMPLE_CS" -le "$NOW_CS" ]; then
        NEXT_SAMPLE_CS=$((NEXT_SAMPLE_CS + ((NOW_CS - NEXT_SAMPLE_CS) / period + 1) * period))
    elif [ $((NEXT_SAMPLE_CS - NOW_CS)) -gt "$period" ]; then
        NEXT_SAMPLE_CS=$((NOW_CS + period))
        NEXT_REPORT_CS=$NEXT_SAMPLE_CS
        RETRY_AFTER_CS=0
    fi
    delay=$((NEXT_SAMPLE_CS - NOW_CS))
    [ "$delay" -lt 10 ] && delay=10
    sleep "$((delay / 100)).$((delay / 10 % 10))$((delay % 10))" 2>/dev/null ||
        sleep "$(((delay + 99) / 100))"
}

reset_samples() {
    SAMPLES_JSON=""
    SAMPLE_TIMES=""
    SAMPLE_COUNT=0
    RETRY_AFTER_CS=0
    RETRY_DELAY=5
}

append_sample() {
    # 队列只保存固定结构的数值指标，分隔符不会出现在指标值中。
    local LC_ALL=C separator='}},' dropped=0 oldest
    SAMPLES_JSON="${SAMPLES_JSON}${SAMPLES_JSON:+,}$1"
    SAMPLE_TIMES="${SAMPLE_TIMES}${SAMPLE_TIMES:+ }$LOOP_START_CS"
    SAMPLE_COUNT=$((SAMPLE_COUNT + 1))
    while [ "$SAMPLE_COUNT" -gt 0 ]; do
        oldest=${SAMPLE_TIMES%% *}
        if [ "$SAMPLE_COUNT" -le "$MAX_SAMPLES" ] &&
           [ $((${#SAMPLES_JSON} + 2)) -le "$MAX_SAMPLE_BYTES" ] &&
           [ $((LOOP_START_CS - oldest)) -le $((MAX_SAMPLE_AGE * 100)) ]; then
            break
        fi
        SAMPLE_COUNT=$((SAMPLE_COUNT - 1))
        dropped=$((dropped + 1))
        if [ "$SAMPLE_COUNT" -eq 0 ]; then
            SAMPLES_JSON=""
            SAMPLE_TIMES=""
        else
            SAMPLES_JSON=${SAMPLES_JSON#*"$separator"}
            SAMPLE_TIMES=${SAMPLE_TIMES#* }
        fi
    done
    DROPPED_SAMPLES=$((DROPPED_SAMPLES + dropped))
    if [ "$DROPPED_SAMPLES" -gt 0 ] && [ "$LOOP_START_CS" -ge "$NEXT_DROP_LOG_CS" ]; then
        echo "[WARN] Sample limit reached: dropped=$DROPPED_SAMPLES pending=$SAMPLE_COUNT" >&2
        DROPPED_SAMPLES=0
        NEXT_DROP_LOG_CS=$((LOOP_START_CS + 6000))
    fi
}

defer_report() {
    # 只在正常采样点合并重投，指数退避 + 抖动；ash 无 RANDOM 时用进程号和时钟。
    local jitter next_batch period
    read_clock
    jitter=$(((${RANDOM:-$$} + NOW_CS) % (RETRY_DELAY / 2 + 1)))
    RETRY_AFTER_CS=$((NOW_CS + (RETRY_DELAY + jitter) * 100))
    period=$((REPORT_INTERVAL * 100))
    next_batch=$((NEXT_REPORT_CS + ((LOOP_START_CS - NEXT_REPORT_CS) / period + 1) * period))
    [ "$RETRY_AFTER_CS" -lt "$next_batch" ] && RETRY_AFTER_CS=$next_batch
    RETRY_DELAY=$((RETRY_DELAY * 2))
    [ "$RETRY_DELAY" -gt 200 ] && RETRY_DELAY=200
    echo "[WARN] Report failed: http=$REPORT_HTTP_CODE pending=$SAMPLE_COUNT" >&2
}

reset_samples
RAM_TOTAL=0
NEXT_STATIC_CS=0
read_clock
NEXT_SAMPLE_CS=$NOW_CS
NEXT_REPORT_CS=$NOW_CS

while true; do
    read_clock
    LOOP_START_CS=$NOW_CS
    LOOP_START_TIME=$((LOOP_START_CS / 100))
    SAMPLE_TS=$(date +%s)000
    rotate_log_if_needed "$PROBE_LOG_FILE"

    if ! kill -0 "${WORKER_PID}" 2>/dev/null; then
        run_network_worker &
        WORKER_PID=$!
    fi
    
    if [ "$LOOP_START_CS" -ge "$NEXT_STATIC_CS" ]; then
        OS="$(sw_vers -productName 2>/dev/null || echo "macOS") $(sw_vers -productVersion 2>/dev/null || echo "")"
        ARCH=$(uname -m)
        KERNEL_VERSION=$(uname -r 2>/dev/null || echo "")
        CPU_INFO=$(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo "")
        if [ -z "${CPU_INFO:-}" ] || [ "${CPU_INFO}" = "unknown" ]; then
            CPU_INFO=$(system_profiler SPHardwareDataType 2>/dev/null | grep "Chip:" | awk -F': ' '{print $2}' | xargs || echo "")
        fi
        [ -z "${CPU_INFO:-}" ] && CPU_INFO="${ARCH}"
        CPU_CORES=$(sysctl -n hw.ncpu 2>/dev/null || echo "1")
        # BOOT_TIME（静态信息，开机后不会变化）
        BOOT_TIME=""
        boot_time_raw=$(sysctl kern.boottime 2>/dev/null || echo "")
        if [ -n "${boot_time_raw:-}" ]; then
            BOOT_TIME=$(echo "${boot_time_raw}" | awk '
                {
                    for (i=1; i<=NF; i++) {
                        if ($i == "sec") {
                            val = $(i+2);
                            gsub(/,/, "", val);
                            print val;
                            exit;
                        }
                    }
                }
            ')
            BOOT_TIME=${BOOT_TIME:-0}
            BOOT_TIME=$((BOOT_TIME * 1000))
        else
            BOOT_TIME=0
        fi
        EOS=$(escape_json "${OS}")
        EARCH=$(escape_json "${ARCH}")
        ECPU=$(escape_json "${CPU_INFO}")
        EKERNEL=$(escape_json "${KERNEL_VERSION}")
        GPU_NAMES=$(system_profiler SPDisplaysDataType 2>/dev/null | awk -F': ' '/Chipset Model/ && $2 {print $2}')
        MEM_TOTAL_BYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
        RAM_TOTAL=$((MEM_TOTAL_BYTES / 1048576))
        PAGE_SIZE=$(sysctl -n hw.pagesize 2>/dev/null || echo 0)
        NEXT_STATIC_CS=$((LOOP_START_CS + STATIC_REFRESH_INTERVAL * 100))
    fi
    RAM_USED=$(get_memory_stats)
    SWAP_STATS=$(get_swap_stats)
    SWAP_TOTAL=${SWAP_STATS%% *}
    SWAP_USED=${SWAP_STATS##* }

    # 统计本地数据分区的总容量和使用量（缓存机制：每2分钟检测一次）
    if [ $((LOOP_START_TIME - LAST_DISK_CHECK)) -ge "${DISK_CHECK_INTERVAL}" ] || [ "${LAST_DISK_CHECK}" -eq 0 ]; then
        DISK_TOTAL=0; DISK_USED=0
        DISK_STATS=$(df -kP 2>/dev/null | awk '
            NR>1 &&
            $1 ~ /^\/dev\/disk/ &&
            $1 !~ /devfs/ &&
            $1 !~ /tmpfs/ &&
            $1 !~ /^map/ &&
            $1 !~ /automount/ &&
            $2 ~ /^[0-9]+$/ &&
            $3 ~ /^[0-9]+$/ &&
            $2 + 0 > 0 &&
            $NF !~ /\/Volumes\// &&
            !seen[$1]++ {
                total+=$2; used+=$3
            } 
            END {print total, used}
        ')

        if [ -n "${DISK_STATS:-}" ]; then
            DISK_TOTAL=$(echo "${DISK_STATS}" | awk '{print int($1/1024)}')
            DISK_USED=$(echo "${DISK_STATS}" | awk '{print int($2/1024)}')
        fi

        LAST_DISK_CHECK="${LOOP_START_TIME}"
    fi

    get_cpu_stat

    # 获取网络字节数（网速计算需要每次执行，流量统计也需要）
    NET_STAT=$(get_net_bytes)
    RX_NOW=${NET_STAT%% *}; RX_NOW=${RX_NOW:-0}
    TX_NOW=${NET_STAT##* }; TX_NOW=${TX_NOW:-0}

    # 状态检测缓存：进程数、连接数、GPU使用率、负载、当月累计流量（每STATUS_CHECK_INTERVAL检测一次）
    if [ $((LOOP_START_TIME - LAST_STATUS_CHECK)) -ge "${STATUS_CHECK_INTERVAL}" ] || [ "${LAST_STATUS_CHECK}" -eq 0 ]; then
        GPU_INFO_VALUE=$(get_gpu_metrics)
        [ -z "${GPU_INFO_VALUE:-}" ] && GPU_INFO_VALUE="null"

        LOAD_AVG=""
        loadavg_raw=$(sysctl vm.loadavg 2>/dev/null || echo "")
        if [ -n "${loadavg_raw:-}" ]; then
            LOAD_AVG=$(echo "${loadavg_raw}" | sed 's/[{}]//g' | awk '{print $1, $2, $3}')
        fi
        LOAD_AVG=${LOAD_AVG:-"0 0 0"}

        PROCESSES=$(ps -e 2>/dev/null | wc -l || echo 0)
        PROCESSES=$(printf "%d" "${PROCESSES}")

        TCP_CONN=""
        TCP_CONN=$(netstat -an -p tcp 2>/dev/null | grep ESTABLISHED | wc -l || echo 0)
        TCP_CONN=${TCP_CONN:-0}
        TCP_CONN=$(printf "%d" "${TCP_CONN}")

        UDP_CONN=""
        UDP_CONN=$(netstat -an -p udp 2>/dev/null | grep -v "^Active" | grep -v "^Proto" | wc -l || echo 0)
        UDP_CONN=${UDP_CONN:-0}
        UDP_CONN=$(printf "%d" "${UDP_CONN}")

        # 计算当月累计流量
        MONTHLY_TRAFFIC=$(calc_monthly_traffic "${RX_NOW}" "${TX_NOW}")
        RX_MONTHLY=$(echo "${MONTHLY_TRAFFIC}" | awk '{print $1}')
        TX_MONTHLY=$(echo "${MONTHLY_TRAFFIC}" | awk '{print $2}')

        LAST_STATUS_CHECK="${LOOP_START_TIME}"
    fi
    
    TIME_DELTA_CS=$((LOOP_START_CS - PREV_LOOP_CS))
    if [ "$PREV_LOOP_CS" -eq 0 ] || [ "$TIME_DELTA_CS" -le 0 ]; then
        TIME_DELTA_CS=$((ACTIVE_INTERVAL * 100))
    fi
    
    RX_DELTA=$((RX_NOW - RX_PREV))
    TX_DELTA=$((TX_NOW - TX_PREV))
    [ "${RX_DELTA}" -lt 0 ] && RX_DELTA=0
    [ "${TX_DELTA}" -lt 0 ] && TX_DELTA=0
    
    RX_SPEED=$((RX_DELTA * 100 / TIME_DELTA_CS))
    TX_SPEED=$((TX_DELTA * 100 / TIME_DELTA_CS))
    
    RX_PREV="${RX_NOW}"
    TX_PREV="${TX_NOW}"
    PREV_LOOP_CS=$LOOP_START_CS

    SAMPLE_METRICS_JSON="{\"cpu\":\"${CPU}\",\"ram_total\":\"${RAM_TOTAL}\",\"ram_used\":\"${RAM_USED}\",\"swap_total\":\"${SWAP_TOTAL}\",\"swap_used\":\"${SWAP_USED}\",\"net_in_speed\":\"${RX_SPEED}\",\"net_out_speed\":\"${TX_SPEED}\"}"
    append_sample "{\"ts\":$SAMPLE_TS,\"metrics\":$SAMPLE_METRICS_JSON}"
    if [ "$LOOP_START_CS" -lt "$NEXT_REPORT_CS" ] || [ "$LOOP_START_CS" -lt "$RETRY_AFTER_CS" ]; then
        wait_for_sample
        continue
    fi

    [ -f "${TEMP_DIR}/.cf_ipv4" ] && IPV4=$(cat "${TEMP_DIR}/.cf_ipv4") || IPV4="0"
    [ -f "${TEMP_DIR}/.cf_ipv6" ] && IPV6=$(cat "${TEMP_DIR}/.cf_ipv6") || IPV6="0"
    if [ -f "${TEMP_DIR}/.cf_probe_ct" ]; then _p=$(cat "${TEMP_DIR}/.cf_probe_ct"); PING_CT=${_p%% *}; LOSS_CT=${_p##* }; else PING_CT=""; LOSS_CT=""; fi
    if [ -f "${TEMP_DIR}/.cf_probe_cu" ]; then _p=$(cat "${TEMP_DIR}/.cf_probe_cu"); PING_CU=${_p%% *}; LOSS_CU=${_p##* }; else PING_CU=""; LOSS_CU=""; fi
    if [ -f "${TEMP_DIR}/.cf_probe_cm" ]; then _p=$(cat "${TEMP_DIR}/.cf_probe_cm"); PING_CM=${_p%% *}; LOSS_CM=${_p##* }; else PING_CM=""; LOSS_CM=""; fi
    if [ -f "${TEMP_DIR}/.cf_probe_bd" ]; then _p=$(cat "${TEMP_DIR}/.cf_probe_bd"); PING_BD=${_p%% *}; LOSS_BD=${_p##* }; else PING_BD=""; LOSS_BD=""; fi

    ELOAD=$(escape_json "${LOAD_AVG}")
    PING_CT_JSON=$(json_probe_value "$CT_NODE" "$PING_CT")
    PING_CU_JSON=$(json_probe_value "$CU_NODE" "$PING_CU")
    PING_CM_JSON=$(json_probe_value "$CM_NODE" "$PING_CM")
    PING_BD_JSON=$(json_probe_value "$BD_NODE" "$PING_BD")
    LOSS_CT_JSON=$(json_probe_value "$CT_NODE" "$LOSS_CT")
    LOSS_CU_JSON=$(json_probe_value "$CU_NODE" "$LOSS_CU")
    LOSS_CM_JSON=$(json_probe_value "$CM_NODE" "$LOSS_CM")
    LOSS_BD_JSON=$(json_probe_value "$BD_NODE" "$LOSS_BD")
    
    # 单点首发与失败补报使用同一采样秒。
    METRICS_JSON=$(cat <<EOF
{"timestamp":$SAMPLE_TS,"cpu":"${CPU}","ram_total":"${RAM_TOTAL}","ram_used":"${RAM_USED}","swap_total":"${SWAP_TOTAL}","swap_used":"${SWAP_USED}","disk_total":"${DISK_TOTAL}","disk_used":"${DISK_USED}","load_avg":"${ELOAD}","boot_time":"${BOOT_TIME}","net_rx":"${RX_NOW}","net_tx":"${TX_NOW}","net_rx_monthly":"${RX_MONTHLY}","net_tx_monthly":"${TX_MONTHLY}","net_in_speed":"${RX_SPEED}","net_out_speed":"${TX_SPEED}","os":"${EOS}","arch":"${EARCH}","kernel_version":"${EKERNEL}","cpu_info":"${ECPU}","cpu_cores":"${CPU_CORES}","gpu_info":${GPU_INFO_VALUE},"processes":"${PROCESSES}","tcp_conn":"${TCP_CONN}","udp_conn":"${UDP_CONN}","ip_v4":"${IPV4}","ip_v6":"${IPV6}","ping_ct":${PING_CT_JSON},"ping_cu":${PING_CU_JSON},"ping_cm":${PING_CM_JSON},"ping_bd":${PING_BD_JSON},"loss_ct":${LOSS_CT_JSON},"loss_cu":${LOSS_CU_JSON},"loss_cm":${LOSS_CM_JSON},"loss_bd":${LOSS_BD_JSON}}
EOF
)
    # 关闭独立采样时保持原有单点格式，只在补报历史时追加 samples。
    if [ "$COLLECT_INTERVAL" -gt 0 ] || [ "$SAMPLE_COUNT" -gt 1 ]; then
        PAYLOAD=$(cat <<EOF
{"id":"${SERVER_ID}","secret":"${SECRET}","metrics":${METRICS_JSON},"samples":[${SAMPLES_JSON}],"collect_interval":${COLLECT_INTERVAL},"report_interval":${REPORT_INTERVAL}}
EOF
)
    else
        PAYLOAD=$(cat <<EOF
{"id":"${SERVER_ID}","secret":"${SECRET}","metrics":${METRICS_JSON},"collect_interval":${COLLECT_INTERVAL},"report_interval":${REPORT_INTERVAL}}
EOF
)
    fi
    REPORT_RESPONSE_FILE="${TEMP_DIR}/.cf_probe_response.$$"
    REPORT_HEADER_FILE="${TEMP_DIR}/.cf_probe_headers.$$"
    REPORT_HTTP_CODE=$(printf '%s' "$PAYLOAD" | curl -skS -D "$REPORT_HEADER_FILE" -o "$REPORT_RESPONSE_FILE" -w "%{http_code}" -X POST \
        -H "Content-Type: application/json" \
        -H "X-Agent-Config-Schema: 3" \
        -H "X-Agent-Version: ${AGENT_VERSION}" \
        -H "X-Agent-Config-Md5: ${CONFIG_MD5:-none}" \
        --data-binary @- --max-time "$REPORT_TOTAL_TIMEOUT" --connect-timeout "$REPORT_CONNECT_TIMEOUT" "$WORKER_URL" 2>/dev/null) || REPORT_HTTP_CODE=000
    PAYLOAD=""
    case "$REPORT_HTTP_CODE" in
        2[0-9][0-9])
            reset_samples
            if [ "$REPORT_HTTP_CODE" = 200 ]; then
                apply_remote_config "$REPORT_RESPONSE_FILE" "$REPORT_HEADER_FILE" || true
            fi
            ;;
        *) defer_report ;;
    esac
    rm -f "$REPORT_RESPONSE_FILE" "$REPORT_HEADER_FILE" 2>/dev/null || true
    # 单独维护下个计划点；失败只推迟重试，保留原样本。
    if [ "$RETRY_AFTER_CS" -eq 0 ]; then
        report_period=$((REPORT_INTERVAL * 100))
        NEXT_REPORT_CS=$((NEXT_REPORT_CS + ((LOOP_START_CS - NEXT_REPORT_CS) / report_period + 1) * report_period))
    fi
    wait_for_sample
done
PROBE_EOF
    then
        rm -f "$staged"
        error "生成探针失败，已保留旧版本"
    fi
    if ! [ -s "$staged" ] || ! /bin/bash -n "$staged" ||
       [ "$(tail -n 1 "$staged")" != done ] ||
       ! chmod 755 "$staged" || ! chown root:wheel "$staged" || ! mv -f "$staged" "$SCRIPT_FILE"; then
        rm -f "$staged"
        error "探针校验或替换失败，已保留旧版本"
    fi
    info "探针脚本注入完成: ${SCRIPT_FILE}"
}

create_service() {
    step "构建 launchd 守护配置..."
    
    cat > "${LAUNCHD_FILE}" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.cf.probe</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${SCRIPT_FILE}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>UserName</key>
    <string>root</string>
    <key>GroupName</key>
    <string>wheel</string>
    <key>StandardOutPath</key>
    <string>${LOG_FILE}</string>
    <key>StandardErrorPath</key>
    <string>${LOG_FILE}</string>
    <key>Nice</key>
    <integer>19</integer>
    <key>WorkingDirectory</key>
    <string>/usr/local/bin</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
</dict>
</plist>
EOF

    chown root:wheel "${LAUNCHD_FILE}"
    chmod 644 "${LAUNCHD_FILE}"
    info "launchd 守护配置文件生成成功: ${LAUNCHD_FILE}"
}

start_service() {
    step "加载 launchd 服务并激活监控探针..."
    
    if ! launchctl bootstrap system "${LAUNCHD_FILE}" 2>/dev/null; then
        error "探针服务配置加载失败。请执行命令排查原因: launchctl bootstrap system ${LAUNCHD_FILE}"
    fi
    
    sleep 2
    if launchctl print "${LAUNCHD_LABEL}" 2>/dev/null | grep -q "com.cf.probe"; then
        if pgrep -f "${SERVICE_NAME}.sh" >/dev/null 2>&1; then
            info "探针监控引擎已进入平稳运行状态。"
        else
            warn "探针服务配置已加载，进程未启动，执行强制启动..."
            launchctl kickstart -k "${LAUNCHD_LABEL}" 2>/dev/null || true
            sleep 2
            if pgrep -f "${SERVICE_NAME}.sh" >/dev/null 2>&1; then
                info "探针服务强制启动成功。"
            else
                error "探针服务未能启动成功。请执行命令排查原因: tail -50 ${LOG_FILE}"
            fi
        fi
    else
        error "探针服务配置加载失败。请执行命令排查原因: launchctl print ${LAUNCHD_LABEL}"
    fi
}

verify_install() {
    step "执行安装后自检..."
    
    local all_pass=1
    
    step "1. 验证 plist 文件格式..."
    if plutil -lint "${LAUNCHD_FILE}" 2>/dev/null; then
        info "plist 文件格式验证通过"
    else
        warn "plist 文件格式验证失败"
        all_pass=0
    fi
    
    step "2. 验证 launchd 服务状态..."
    if launchctl print "${LAUNCHD_LABEL}" 2>/dev/null | grep -q "com.cf.probe"; then
        info "launchd 服务配置已加载"
    else
        warn "launchd 服务配置未加载"
        all_pass=0
    fi
    
    step "3. 验证探针进程..."
    if pgrep -f "${SERVICE_NAME}.sh" >/dev/null 2>&1; then
        info "探针进程运行正常"
    else
        warn "探针进程未检测到"
        all_pass=0
    fi
    
    if [ "${all_pass}" -eq 1 ]; then
        info "安装后自检全部通过"
    else
        warn "安装后自检存在问题，请检查日志: tail -50 ${LOG_FILE}"
    fi
}

install_probe() {
    SERVER_ID=""
    SECRET=""
    WORKER_URL=""
    COLLECT_INTERVAL=""
    REPORT_INTERVAL=""
    CT_NODE=""
    CU_NODE=""
    CM_NODE=""
    BD_NODE=""
    INTERFACE=""
    RESET_DAY=""
    AUTO_UPDATE=""
    RX_CORRECTION=""
    TX_CORRECTION=""

    for arg in "$@"; do
        case "$arg" in
            -id=*) SERVER_ID="${arg#-id=}" ;;
            -secret=*) SECRET="${arg#-secret=}" ;;
            -url=*) WORKER_URL="${arg#-url=}" ;;
            -collect_interval=*|-collect=*) COLLECT_INTERVAL="${arg#*=}" ;;
            -interval=*) REPORT_INTERVAL="${arg#-interval=}" ;;
            -ct=*) CT_NODE="${arg#-ct=}" ;;
            -cu=*) CU_NODE="${arg#-cu=}" ;;
            -cm=*) CM_NODE="${arg#-cm=}" ;;
            -bd=*) BD_NODE="${arg#-bd=}" ;;
            -interface=*|-interfaces=*|-iface=*) INTERFACE="${arg#*=}" ;;
            -reset_day=*) RESET_DAY="${arg#-reset_day=}" ;;
            -auto_update=*|-auto-update=*) AUTO_UPDATE=$(normalize_binary_value "${arg#*=}") || error "auto_update 参数非法，仅支持 0 或 1" ;;
            -rx_correction=*) RX_CORRECTION="${arg#-rx_correction=}" ;;
            -tx_correction=*) TX_CORRECTION="${arg#-tx_correction=}" ;;
        esac
    done

    print_banner
    check_root
    detect_macos
    check_dependencies

    if [ -f "${CONFIG_FILE}" ]; then
        step "检测到已有配置文件，执行二次安装..."

        if [ -n "${SERVER_ID}" ] && [ -n "${SECRET}" ] && [ -n "${WORKER_URL}" ]; then
            COLLECT_INTERVAL=${COLLECT_INTERVAL:-0}
            REPORT_INTERVAL=${REPORT_INTERVAL:-60}
            [ -z "${RESET_DAY}" ] && RESET_DAY=1
            AUTO_UPDATE=$(normalize_binary_value "$AUTO_UPDATE" 0) || error "auto_update 参数非法，仅支持 0 或 1"

            step "更新配置文件..."
            INTERFACE=$(normalize_interface_list "${INTERFACE:-}") || error "interface parameter is invalid; use comma-separated interface names"
            cat > "${CONFIG_FILE}" << EOF
SERVER_ID="${SERVER_ID}"
SECRET="${SECRET}"
WORKER_URL="${WORKER_URL}"
COLLECT_INTERVAL="${COLLECT_INTERVAL}"
REPORT_INTERVAL="${REPORT_INTERVAL}"
CT_NODE="${CT_NODE:-}"
CU_NODE="${CU_NODE:-}"
CM_NODE="${CM_NODE:-}"
BD_NODE="${BD_NODE:-}"
INTERFACE="${INTERFACE:-}"
RESET_DAY="${RESET_DAY}"
AUTO_UPDATE="${AUTO_UPDATE}"
CONFIG_MD5="none"
EOF
            chown root:wheel "${CONFIG_FILE}" 2>/dev/null || true
            chmod 600 "${CONFIG_FILE}" 2>/dev/null || true
            info "配置文件已更新: ${CONFIG_FILE}"
        else
            step "从配置文件读取参数..."
            while IFS='=' read -r key value; do
                case "$key" in
                    SERVER_ID) SERVER_ID="${value%\"}"; SERVER_ID="${SERVER_ID#\"}" ;;
                    SECRET) SECRET="${value%\"}"; SECRET="${SECRET#\"}" ;;
                    WORKER_URL) WORKER_URL="${value%\"}"; WORKER_URL="${WORKER_URL#\"}" ;;
                    COLLECT_INTERVAL) COLLECT_INTERVAL="${value%\"}"; COLLECT_INTERVAL="${COLLECT_INTERVAL#\"}" ;;
                    REPORT_INTERVAL) REPORT_INTERVAL="${value%\"}"; REPORT_INTERVAL="${REPORT_INTERVAL#\"}" ;;
                    CT_NODE) CT_NODE="${value%\"}"; CT_NODE="${CT_NODE#\"}" ;;
                    CU_NODE) CU_NODE="${value%\"}"; CU_NODE="${CU_NODE#\"}" ;;
                    CM_NODE) CM_NODE="${value%\"}"; CM_NODE="${CM_NODE#\"}" ;;
                    BD_NODE) BD_NODE="${value%\"}"; BD_NODE="${BD_NODE#\"}" ;;
                    INTERFACE) INTERFACE="${value%\"}"; INTERFACE="${INTERFACE#\"}" ;;
                    RESET_DAY) RESET_DAY="${value%\"}"; RESET_DAY="${RESET_DAY#\"}" ;;
                    AUTO_UPDATE) AUTO_UPDATE="${value%\"}"; AUTO_UPDATE="${AUTO_UPDATE#\"}" ;;
                esac
            done < "${CONFIG_FILE}"
        fi
    else
        if [ -z "${SERVER_ID}" ] || [ -z "${SECRET}" ] || [ -z "${WORKER_URL}" ]; then
            print_usage
        fi

        COLLECT_INTERVAL=${COLLECT_INTERVAL:-0}
        REPORT_INTERVAL=${REPORT_INTERVAL:-60}
        [ -z "${RESET_DAY}" ] && RESET_DAY=1
        AUTO_UPDATE=$(normalize_binary_value "$AUTO_UPDATE" 0) || error "auto_update 参数非法，仅支持 0 或 1"

        step "创建配置目录..."
        mkdir -p "${CONFIG_DIR}" 2>/dev/null || true
        chown root:wheel "${CONFIG_DIR}" 2>/dev/null || true
        chmod 700 "${CONFIG_DIR}" 2>/dev/null || true

        if [ ! -f "${TRAFFIC_DATA_FILE}" ]; then
            touch "${TRAFFIC_DATA_FILE}" 2>/dev/null || true
            info "创建新流量数据文件"
        fi

        step "生成配置文件..."
        INTERFACE=$(normalize_interface_list "${INTERFACE:-}") || error "interface parameter is invalid; use comma-separated interface names"
        cat > "${CONFIG_FILE}" << EOF
SERVER_ID="${SERVER_ID}"
SECRET="${SECRET}"
WORKER_URL="${WORKER_URL}"
COLLECT_INTERVAL="${COLLECT_INTERVAL}"
REPORT_INTERVAL="${REPORT_INTERVAL}"
CT_NODE="${CT_NODE:-}"
CU_NODE="${CU_NODE:-}"
CM_NODE="${CM_NODE:-}"
BD_NODE="${BD_NODE:-}"
INTERFACE="${INTERFACE:-}"
RESET_DAY="${RESET_DAY}"
AUTO_UPDATE="${AUTO_UPDATE}"
CONFIG_MD5="none"
EOF
        chown root:wheel "${CONFIG_FILE}" 2>/dev/null || true
        chmod 600 "${CONFIG_FILE}" 2>/dev/null || true
        info "配置文件已生成: ${CONFIG_FILE}"
    fi

    COLLECT_INTERVAL=${COLLECT_INTERVAL:-0}
    REPORT_INTERVAL=${REPORT_INTERVAL:-60}
    AUTO_UPDATE=$(normalize_binary_value "$AUTO_UPDATE" 0) || error "auto_update 参数非法，仅支持 0 或 1"

    INTERFACE=$(normalize_interface_list "${INTERFACE:-}") || error "interface parameter is invalid; use comma-separated interface names"

    if [ -n "${RX_CORRECTION}" ] || [ -n "${TX_CORRECTION}" ]; then
        step "应用流量校正..."
        
        mkdir -p "${CONFIG_DIR}" 2>/dev/null || true
        chown root:wheel "${CONFIG_DIR}" 2>/dev/null || true
        chmod 700 "${CONFIG_DIR}" 2>/dev/null || true
        local now_ts=$(date '+%s')
        local rx_correction_bytes=0 tx_correction_bytes=0
        local net_stat
        net_stat=$(get_configured_net_bytes "${INTERFACE:-}")
        local current_rx=$(echo "${net_stat}" | awk '{print $1}')
        local current_tx=$(echo "${net_stat}" | awk '{print $2}')
        [ -n "${RX_CORRECTION}" ] && rx_correction_bytes=$(echo "${RX_CORRECTION}" | awk '{printf "%.0f", $1 * 1024 * 1024 * 1024}')
        [ -n "${TX_CORRECTION}" ] && tx_correction_bytes=$(echo "${TX_CORRECTION}" | awk '{printf "%.0f", $1 * 1024 * 1024 * 1024}')
        [ -n "${RX_CORRECTION}" ] && info "下行流量校正: ${RX_CORRECTION}GB"
        [ -n "${TX_CORRECTION}" ] && info "上行流量校正: ${TX_CORRECTION}GB"
        
        cat > "${TRAFFIC_DATA_FILE}" << EOF
RX_PREV=${current_rx}
TX_PREV=${current_tx}
RX_PERIOD=${rx_correction_bytes}
TX_PERIOD=${tx_correction_bytes}
LAST_CHECK=${now_ts}
PERIOD_START=0
INTERFACE=${INTERFACE:-}
EOF
    fi

    create_script
    stop_old_service
    create_service
    start_service
    verify_install

    echo -e "\n${GREEN}============================================="
    echo -e "         CF-Server-Monitor ${AGENT_VERSION} 安装成功"
    echo -e "=============================================${NC}"
    echo -e "  服务状态 : ${GREEN}Active (Running)${NC}"
    echo -e "  配置参数 :"
    echo -e "    ● Server ID   : ${SERVER_ID}"
    echo -e "    ● Secret      : ********"
    echo -e "    ● Worker URL  : ${WORKER_URL}"
    echo -e "    ● 上报间隔    : ${REPORT_INTERVAL}秒"
    printf  '    ● 采样间隔    : %s秒\n' "${COLLECT_INTERVAL}"
    echo -e "    ● 自动更新    : ${AUTO_UPDATE}"
    [ -n "${RX_CORRECTION}" ] && echo -e "    ● 下行校正    : ${RX_CORRECTION}GB"
    [ -n "${TX_CORRECTION}" ] && echo -e "    ● 上行校正    : ${TX_CORRECTION}GB"
    echo -e "    Interface   : ${INTERFACE:-auto}"
    if [ "${RESET_DAY}" = "0" ]; then
        echo -e "    ● 流量重置日  : 不重置"
    else
        echo -e "    ● 流量重置日  : ${RESET_DAY}号"
    fi
    [ -n "${CT_NODE}" ] && echo -e "    ● CT节点      : ${CT_NODE}"
    [ -n "${CU_NODE}" ] && echo -e "    ● CU节点      : ${CU_NODE}"
    [ -n "${CM_NODE}" ] && echo -e "    ● CM节点      : ${CM_NODE}"
    [ -n "${BD_NODE}" ] && echo -e "    ● BD节点      : ${BD_NODE}"
    echo -e "  管理指令 :"
    echo -e "    ● 查看实时日志 : tail -f ${LOG_FILE}"
    echo -e "    ● 查看运行状态 : launchctl print ${LAUNCHD_LABEL}"
    echo -e "    ● 停止探针服务 : sudo launchctl bootout ${LAUNCHD_LABEL}"
    echo -e "    ● 重启探针服务 : sudo launchctl kickstart -k ${LAUNCHD_LABEL}"
    echo -e "=============================================\n"
}

uninstall_probe() {
    print_banner
    echo -e "${YELLOW}[!] 开始执行无残留深度卸载清理方案...${NC}\n"
    check_root

    step "停用并撤销 launchd 守护进程..."
    launchctl bootout system "${LAUNCHD_FILE}" 2>/dev/null || \
        launchctl bootout "${LAUNCHD_LABEL}" 2>/dev/null || true

    step "清理服务描述性系统文件..."
    rm -f "${LAUNCHD_FILE}" 2>/dev/null || true

    step "销毁探针物理可执行代码文件..."
    rm -f "${SCRIPT_FILE}" 2>/dev/null || true

    step "抹除临时缓存区..."
    rm -rf "${TEMP_DIR}" 2>/dev/null || true

    step "抹除流量追踪数据..."
    rm -rf "${CONFIG_DIR}" 2>/dev/null || true

    step "清理日志文件..."
    rm -f "${LOG_FILE}" 2>/dev/null || true

    step "根除孤儿或僵尸状态的探测残留进程..."
    if pgrep -f "${SERVICE_NAME}.sh" >/dev/null 2>&1; then
        pkill -9 -f "${SERVICE_NAME}.sh" 2>/dev/null || true
    fi

    echo -e "\n${GREEN}╔══════════════════════════════════════════╗"
    echo -e "║     ✓ 卸载完毕！系统环境无任何残留。     ║"
    echo -e "╚══════════════════════════════════════════╝${NC}\n"
}

case "${1:-install}" in
    install)
        shift 1 2>/dev/null || true
        install_probe "$@"
        ;;
    uninstall|remove|delete|purge)
        uninstall_probe
        ;;
    *)
        echo "未知指令. 可选命令: install | uninstall"
        exit 1
        ;;
esac

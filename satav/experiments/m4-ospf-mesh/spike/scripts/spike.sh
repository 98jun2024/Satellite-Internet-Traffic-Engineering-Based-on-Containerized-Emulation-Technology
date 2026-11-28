#!/usr/bin/env bash
# M4 可行性 spike：OSPF over Docker bridge + 链路故障切换/回切计时。
# 只做机制验证，不是 M4 正式验收；产物写到 ../out/。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SPIKE_DIR="$(cd "$HERE/.." && pwd)"
OUT="$SPIKE_DIR/out"
mkdir -p "$OUT"
rm -f "$OUT"/*
COMPOSE=(docker compose -p m4spike -f "$SPIKE_DIR/docker-compose.yml")

cleanup() {
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { log "FAIL: $*"; exit 1; }
dex() { local c="$1"; shift; docker exec "m4spike-$c" "$@"; }

iface_by_ip() {
  local c="$1" addr="$2"
  dex "$c" ip -o -4 addr show | awk -v a="$addr" '$4 ~ ("^" a "/") {print $2; exit}'
}

# r2 上到 sender 网段的路由（via 地址）。故障前后应分别为 10.99.12.2 / 10.99.23.3
route_via() {
  dex "$1" ip route show 10.99.1.0/24 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="via") {print $(i+1); exit}}'
}

full_count() {
  dex "$1" vtysh -c 'show ip ospf neighbor' 2>/dev/null | awk '/Full\// {n++} END {print n+0}'
}

# 每个 router 期望 2 个 Full 邻居（三角）
wait_full() {
  local want="$1" timeout="${2:-40}"
  local start=$(date +%s%N)
  while :; do
    local ok=1
    for r in r1 r2 r3; do
      [ "$(full_count "$r")" -ge "$want" ] || ok=0
    done
    [ "$ok" = 1 ] && return 0
    [ $(( ($(date +%s%N) - start) / 1000000 )) -ge $((timeout * 1000)) ] && return 1
    sleep 0.5
  done
}

wait_route_via() {
  local c="$1" want="$2" timeout="${3:-15}"
  local start=$(date +%s%N) via
  while :; do
    via=$(route_via "$c")
    if [ "$via" = "$want" ]; then
      echo $(( ($(date +%s%N) - start) / 1000000 ))
      return 0
    fi
    [ $(( ($(date +%s%N) - start) / 1000000 )) -ge $((timeout * 1000)) ] && return 1
    sleep 0.1
  done
}

probe_ping_until_ok() {
  local timeout="${1:-15}"
  local start=$(date +%s%N)
  while :; do
    if dex sender ping -c 1 -W 1 10.99.2.10 >/dev/null 2>&1; then
      echo $(( ($(date +%s%N) - start) / 1000000 ))
      return 0
    fi
    [ $(( ($(date +%s%N) - start) / 1000000 )) -ge $((timeout * 1000)) ] && return 1
    sleep 0.1
  done
}

configure_ospf_if() {
  local c="$1" addr="$2" ifi
  ifi=$(iface_by_ip "$c" "$addr")
  [ -n "$ifi" ] || die "找不到 $c 的 $addr 接口"
  # 每条链路恰好两个 router：用 point-to-point，跳过 broadcast 的 DR 选举/40s Wait。
  dex "$c" vtysh -c 'configure terminal' \
    -c "interface $ifi" \
    -c 'ip ospf network point-to-point' \
    -c 'ip ospf dead-interval minimal hello-multiplier 4' >/dev/null \
    || die "配置 $c $ifi OSPF 失败"
  log "  $c $addr -> $ifi，p2p hello=250ms dead=1s"
}

log "启动 5 个容器"
"${COMPOSE[@]}" up -d

# 等 FRR daemon 起来再 vtysh，避免容器已 running 但 ospfd 尚未就绪。
for r in r1 r2 r3; do
  for _ in $(seq 1 50); do
    dex "$r" vtysh -c 'show daemons' 2>/dev/null | rg -q ospfd && break
    sleep 0.2
  done
done

# 关键：不让 Docker 默认网关把流量从宿主机旁路掉（M1/M2 也强调过显式路由）。
for c in r1 r2 r3 sender receiver; do
  dex "$c" ip route del default >/dev/null 2>&1 || true
done

dex sender ip route replace 10.99.2.0/24 via 10.99.1.2
dex receiver ip route replace 10.99.1.0/24 via 10.99.2.2
# traceroute 的中间跳回包源地址在 10.99.12/13/23 网段；端点也要有回程路由，
# 否则 traceroute 只能看到第一跳（M2 的 sender/receiver 路由表就是这么做的）。
for dst in 10.99.12.0/24 10.99.13.0/24 10.99.23.0/24; do
  dex sender ip route replace "$dst" via 10.99.1.2
  dex receiver ip route replace "$dst" via 10.99.2.2
done

log "立即配置 p2p + hello 250ms / dead 1s（避免 broadcast DR 选举的 40s Wait）"
configure_ospf_if r1 10.99.12.2
configure_ospf_if r1 10.99.13.2
configure_ospf_if r2 10.99.12.3
configure_ospf_if r2 10.99.23.2
configure_ospf_if r3 10.99.13.3
configure_ospf_if r3 10.99.23.3

log "等待 OSPF 邻居 Full"
wait_full 2 30 || die "OSPF 邻居未全部建立（见下方证据）"
dex r1 vtysh -c 'show ip ospf neighbor' | tee "$OUT/ospf-neighbors-full.txt"
dex r1 ip route show | tee "$OUT/r1-routes-full.txt"
dex r1 vtysh -c 'show ip ospf interface' | tee "$OUT/ospf-interface-timers.txt" | rg -i 'hello|dead|point-to-point' || true

log "基线路径（应经 r1 -> r2）"
dex sender traceroute -n -I -m 6 -w 1 -q 1 10.99.2.10 | tee "$OUT/traceroute-baseline.txt"
dex sender ping -c 3 -W 1 10.99.2.10 | tee "$OUT/ping-baseline.txt"
dex r2 ip route show 10.99.1.0/24 | tee "$OUT/r2-route-baseline.txt"

R1_IF12=$(iface_by_ip r1 10.99.12.2)
[ -n "$R1_IF12" ] || die "找不到 r1 的 link-12 接口"
log "r1 link-12 接口 = $R1_IF12"

log "开始持续 ping（后台，20s，结果在 out/ping-failover.log）"
dex sender timeout 20 ping -D -i 0.2 -W 1 10.99.2.10 > "$OUT/ping-failover.log" 2>&1 &
PING_JOB=$!
sleep 2

log "故障注入：r1 $R1_IF12 down"
T_DOWN=$(date +%s%N)
dex r1 ip link set "$R1_IF12" down
MS_ROUTE=$(wait_route_via r2 10.99.23.3 15) || die "r2 未在 15s 内切换到 r3"
MS_PING=$(probe_ping_until_ok 15) || die "故障后 ping 未恢复"
log "r2 路由切换用时 ${MS_ROUTE}ms；端到端 ping 恢复用时 ${MS_PING}ms（含等待切换）"

sleep 1
dex sender traceroute -n -I -m 6 -w 1 -q 1 10.99.2.10 | tee "$OUT/traceroute-after-down.txt"
dex r1 ip route show | tee "$OUT/r1-routes-after-down.txt"
dex r2 ip route show | tee "$OUT/r2-routes-after-down.txt"
dex r1 vtysh -c 'show ip ospf neighbor' | tee "$OUT/r1-neighbors-after-down.txt"
dex r2 vtysh -c 'show ip ospf neighbor' | tee "$OUT/r2-neighbors-after-down.txt"

log "恢复链路：r1 $R1_IF12 up"
dex r1 ip link set "$R1_IF12" up
MS_BACK=$(wait_route_via r2 10.99.12.2 15) || die "r2 未在 15s 内回切直连"
log "r2 回切直连用时 ${MS_BACK}ms"
sleep 1
dex sender traceroute -n -I -m 6 -w 1 -q 1 10.99.2.10 | tee "$OUT/traceroute-after-up.txt"

wait "$PING_JOB" 2>/dev/null || true

awk -v tdown="$T_DOWN" '
  /^\[/ {
    ts=$1; gsub(/[\[\]]/, "", ts)
    if (ts+0 > tdown/1000000000 && $0 ~ /bytes from/) {
      first=ts+0
      printf "first success after down: %.3fs\n", first - tdown/1000000000
      exit
    }
  }
' "$OUT/ping-failover.log" | tee "$OUT/ping-recovery.txt"

log "结果：OSPF OK，故障切换 ${MS_ROUTE}ms（r2 控制面）/ ${MS_PING}ms（端到端），回切 ${MS_BACK}ms"
log "证据目录：$OUT"

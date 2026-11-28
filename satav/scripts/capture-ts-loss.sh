#!/usr/bin/env bash
set -euo pipefail

# 用法：bash scripts/capture-ts-loss.sh [时长秒=70] [输出pcap=./rx_时间戳.pcap]
# 作用：在接收端（ns-receiver / satav-receiver 容器）抓 UDP 5000，抓完跑 TS 连续性统计。
# 环境变量：LINK_BACKEND=netns|docker（默认 netns），IFACE 可覆盖抓包接口。

DURATION=${1:-70}
OUT=${2:-"$(pwd)/rx_$(date +%s).pcap"}
PORT=${PORT:-5000}
LINK_BACKEND=${LINK_BACKEND:-netns}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 分析阶段在宿主机上跑，两种模式都需要宿主机的 tcpdump（读 pcap）与 python3
command -v tcpdump >/dev/null || { echo "缺少 tcpdump（宿主机读 pcap 用）" >&2; exit 1; }
command -v python3 >/dev/null || { echo "缺少 python3" >&2; exit 1; }

if [ "$LINK_BACKEND" = "docker" ]; then
  RECEIVER=satav-receiver
  IFACE=${IFACE:-eth0}
  command -v docker >/dev/null || { echo "缺少 docker" >&2; exit 1; }
  docker ps --format "{{.Names}}" | grep -qw "$RECEIVER" || {
    echo "找不到容器 $RECEIVER，请先 docker compose up -d" >&2; exit 1; }
  docker exec "$RECEIVER" ip link show "$IFACE" >/dev/null 2>&1 || {
    echo "容器 $RECEIVER 里找不到接口 $IFACE" >&2; exit 1; }
else
  RECEIVER=ns-receiver
  IFACE=${IFACE:-veth1}
  ip netns list | grep -qw "$RECEIVER" || {
    echo "找不到 $RECEIVER，请先 sudo bash scripts/setup-topology.sh" >&2; exit 1; }
  ip netns exec "$RECEIVER" ip link show "$IFACE" >/dev/null 2>&1 || {
    echo "$RECEIVER 里找不到接口 $IFACE" >&2; exit 1; }
fi

echo "==> 现在去浏览器点“开始/推流”；接下来抓 ${RECEIVER}/${IFACE} ${DURATION}s"
echo "    udp port ${PORT} -> ${OUT}"

INTERRUPTED=0
if [ "$LINK_BACKEND" = "docker" ]; then
  # -w - 把 pcap 写到 stdout 再重定向到宿主机文件；结束用 pkill -INT 让 tcpdump 干净收尾
  docker exec "$RECEIVER" tcpdump -i "$IFACE" -n -s 0 -U -w - "udp port ${PORT}" > "$OUT" &
  CAP_PID=$!
  cleanup() {
    docker exec "$RECEIVER" pkill -INT tcpdump 2>/dev/null || true
    wait "$CAP_PID" 2>/dev/null || true
  }
else
  ip netns exec "$RECEIVER" tcpdump -i "$IFACE" -n -s 0 -U -w "$OUT" "udp port ${PORT}" &
  CAP_PID=$!
  cleanup() {
    kill -INT "$CAP_PID" 2>/dev/null || true
    wait "$CAP_PID" 2>/dev/null || true
  }
fi
trap cleanup EXIT
trap 'INTERRUPTED=1' INT

sleep "$DURATION" &
SLEEP_PID=$!
wait "$SLEEP_PID" || true
cleanup
trap - EXIT INT

if [ "$INTERRUPTED" -eq 1 ]; then
  echo "==> 抓包被 Ctrl-C 提前结束，继续分析已抓到的包"
fi

PKTS=$(tcpdump -r "$OUT" 2>/dev/null | wc -l)
if [ "$PKTS" -eq 0 ]; then
  echo "==> 警告：抓包期间没有 UDP ${PORT} 流量，TS 统计没有意义" >&2
  echo "    先确认 server 已启动、浏览器已点开始" >&2
  exit 0
fi

echo "==> TS 连续性统计"
TS_TMP="$(mktemp /tmp/rx_ts_XXXXXX.ts)"
trap 'rm -f "$TS_TMP"' EXIT
python3 "${SCRIPT_DIR}/pcap2ts.py" "$OUT" "$PORT" > "$TS_TMP"
python3 "${SCRIPT_DIR}/ts_cc_report.py" "$TS_TMP"

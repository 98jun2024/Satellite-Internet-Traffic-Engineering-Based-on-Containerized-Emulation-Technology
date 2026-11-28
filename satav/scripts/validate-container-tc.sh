#!/usr/bin/env bash
set -euo pipefail

# 第 1 步验收：验证「容器内 tc 能否对 bridge 流量加损伤」
# 前置：docker compose up -d 已执行（第 0 步）
# 用法：bash scripts/validate-container-tc.sh

SENDER=${SENDER:-satav-sender}
RECEIVER=${RECEIVER:-satav-receiver}
PEER_IP=${PEER_IP:-10.0.0.2}
IFACE=${IFACE:-eth0}

echo "==> 前置检查"
docker exec "$SENDER" true || { echo "[FAIL] 容器 $SENDER 不在，先 docker compose up -d"; exit 1; }
docker exec "$RECEIVER" true || { echo "[FAIL] 容器 $RECEIVER 不在"; exit 1; }
docker exec "$SENDER" ping -c 2 -W 2 "$PEER_IP" >/dev/null 2>&1 \
  && echo "[PASS] $SENDER -> $PEER_IP 连通" \
  || { echo "[FAIL] ping 不通，检查 compose 网络"; exit 1; }

cleanup() { docker exec "$SENDER" tc qdisc del dev "$IFACE" root 2>/dev/null || true; }
trap cleanup EXIT

echo ""
echo "==> 时延损伤：加 100ms，期望 ping 平均 ~100ms"
docker exec "$SENDER" tc qdisc add dev "$IFACE" root netem delay 100ms
docker exec "$SENDER" ping -c 5 "$PEER_IP" | tail -n 1
docker exec "$SENDER" tc qdisc del dev "$IFACE" root

echo ""
echo "==> 丢包损伤：加 20%，期望 ~20% packet loss"
docker exec "$SENDER" tc qdisc add dev "$IFACE" root netem loss 20%
docker exec "$SENDER" ping -c 20 "$PEER_IP" | grep -i "packet loss"
docker exec "$SENDER" tc qdisc del dev "$IFACE" root

echo ""
echo "==> 清空确认：下面应无 netem 规则"
docker exec "$SENDER" tc qdisc show dev "$IFACE"

echo ""
echo "==> 验收：平均时延应接近 100ms、丢包率应接近 20%，且最后 qdisc show 无 netem 残留"

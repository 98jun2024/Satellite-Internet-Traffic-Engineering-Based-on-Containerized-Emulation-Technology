#!/usr/bin/env bash
set -euo pipefail

# 卫星音视频仿真系统 - Linux 网络拓扑
# 两个命名空间 + 一对 veth 直连（比三节点更简单，数据在 veth pair 内部转发）：
#   ns-sender (10.0.0.1, veth0) <-> ns-receiver (10.0.0.2, veth1)
# 损伤加在出口 egress：A→B 加 veth0，B→A 加 veth1。

NS_SENDER=${NS_SENDER:-ns-sender}
NS_RECEIVER=${NS_RECEIVER:-ns-receiver}
VETH0=${VETH0:-veth0}
VETH1=${VETH1:-veth1}
IP_SENDER=${IP_SENDER:-10.0.0.1}
IP_RECEIVER=${IP_RECEIVER:-10.0.0.2}

if [ "$(id -u)" -ne 0 ]; then
  echo "需要 root 权限，请用 sudo 运行" >&2
  exit 1
fi

echo "==> 清理旧拓扑"
ip netns del "$NS_SENDER" 2>/dev/null || true
ip netns del "$NS_RECEIVER" 2>/dev/null || true

echo "==> 创建命名空间"
ip netns add "$NS_SENDER"
ip netns add "$NS_RECEIVER"

echo "==> 创建 veth pair"
ip link add "$VETH0" type veth peer name "$VETH1"

echo "==> 将 veth 移入命名空间"
ip link set "$VETH0" netns "$NS_SENDER"
ip link set "$VETH1" netns "$NS_RECEIVER"

echo "==> 配置 IP 并启用"
ip netns exec "$NS_SENDER" ip addr add "${IP_SENDER}/24" dev "$VETH0"
ip netns exec "$NS_SENDER" ip link set "$VETH0" up
ip netns exec "$NS_SENDER" ip link set lo up
ip netns exec "$NS_RECEIVER" ip addr add "${IP_RECEIVER}/24" dev "$VETH1"
ip netns exec "$NS_RECEIVER" ip link set "$VETH1" up
ip netns exec "$NS_RECEIVER" ip link set lo up

echo "==> 拓扑创建完成"
echo "    ns-sender:  ${IP_SENDER} (veth0)"
echo "    ns-receiver: ${IP_RECEIVER} (veth1)"
echo "    验证：ip netns exec ns-sender ping ${IP_RECEIVER}"

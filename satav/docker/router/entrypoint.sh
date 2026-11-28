#!/bin/sh
# 路由器容器入口：确保 IPv4 转发开启。
# 不依赖 procps/sysctl，直接读写 /proc，镜像可以更小。
set -e

if [ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null || echo 0)" != "1" ]; then
  echo 1 > /proc/sys/net/ipv4/ip_forward 2>/dev/null || {
    echo "[router] 无法开启 ip_forward：检查 cap_add NET_ADMIN / sysctls" >&2
    exit 1
  }
fi

echo "[router] ip_forward=$(cat /proc/sys/net/ipv4/ip_forward)"
exec "$@"

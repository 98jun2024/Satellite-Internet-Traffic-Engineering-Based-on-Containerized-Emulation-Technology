#!/usr/bin/env bash
# 容器模式冒烟测试（W5）
# 前置：docker compose up -d 已执行；当前用户已加入 docker 组并重新登录。
# 用法：bash scripts/smoke-docker.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FAIL=0
ok(){ printf '[PASS] %s\n' "$*"; }
warn(){ printf '[WARN] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; FAIL=1; }

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 && ok "docker: $(docker --version)" || { fail "未找到 docker"; exit 1; }
docker compose version >/dev/null 2>&1 && ok "compose: $(docker compose version)" || fail "docker compose 不可用（缺 docker-compose-plugin？）"
docker compose -f docker-compose.yml config -q && ok "docker-compose.yml 解析通过" || fail "docker-compose.yml 解析失败"

if ! docker ps >/dev/null 2>&1; then
  fail "无法访问 docker daemon：当前用户可能不在 docker 组，请重新登录 SSH"
  exit 1
fi

NAMES="$(docker ps --format '{{.Names}}')"
for c in satav-sender satav-receiver; do
  if echo "$NAMES" | grep -qx "$c"; then ok "容器运行中：$c"; else fail "容器未运行：$c（先 docker compose up -d）"; fi
done
if [ "$FAIL" -ne 0 ]; then
  echo "== 冒烟中止：容器未就绪 =="
  exit 1
fi

echo "== 1. 容器内工具版本 =="
printf 'sender ffmpeg   : '; docker exec satav-sender ffmpeg -version 2>/dev/null | head -1 || echo "缺失"
printf 'receiver ffmpeg : '; docker exec satav-receiver ffmpeg -version 2>/dev/null | head -1 || echo "缺失"
printf 'sender tc       : '; docker exec satav-sender tc -V 2>&1 | head -1
printf 'receiver tc     : '; docker exec satav-receiver tc -V 2>&1 | head -1
printf 'receiver tcpdump: '; docker exec satav-receiver tcpdump --version 2>&1 | head -1

echo "== 2. 容器网络连通性 =="
if docker exec satav-sender ping -c 1 -W 2 10.0.0.2 >/dev/null 2>&1; then
  ok "satav-sender -> 10.0.0.2 可达"
else
  fail "satav-sender -> 10.0.0.2 不可达"
fi

echo "== 3. 共享卷挂载 =="
for c in satav-sender satav-receiver; do
  if docker exec "$c" test -d /sim/server/recordings && docker exec "$c" test -d /sim/public/hls; then
    ok "$c 能看到 /sim/server/recordings 与 /sim/public/hls"
  else
    fail "$c 看不到共享卷"
  fi
done

echo "== 4. 容器内 tc 损伤冒烟 =="
IFACE=${IFACE:-eth0}
cleanup(){ docker exec satav-sender tc qdisc del dev "$IFACE" root >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
if docker exec satav-sender tc qdisc add dev "$IFACE" root netem delay 50ms 2>/dev/null; then
  if docker exec satav-sender tc qdisc show dev "$IFACE" | grep -q 'netem'; then
    ok "容器内 tc netem 规则可下发并读回"
  else
    fail "tc 规则读回失败"
  fi
else
  fail "容器内 tc qdisc add 失败（检查 NET_ADMIN）"
fi
cleanup
trap - EXIT

echo
if [ "$FAIL" -eq 0 ]; then
  echo "[OK] 容器模式冒烟通过"
else
  echo "[FAIL] 容器模式存在失败项，见上"
fi
exit "$FAIL"

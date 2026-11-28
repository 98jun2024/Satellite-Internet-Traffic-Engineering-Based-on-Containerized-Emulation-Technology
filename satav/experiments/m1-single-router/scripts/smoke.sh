#!/usr/bin/env bash
# 容器模式冒烟测试（M1：sender + r1 + receiver）
# 前置：docker compose up -d 已执行；当前用户已加入 docker 组并重新登录。
# 用法：bash experiments/m1-single-router/scripts/smoke.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"
export TOPOLOGY=${TOPOLOGY:-chain-1}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose 2>/dev/null)}"

FAIL=0
ok(){ printf '[PASS] %s\n' "$*"; }
warn(){ printf '[WARN] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; FAIL=1; }

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 && ok "docker: $(docker --version)" || { fail "未找到 docker"; exit 1; }
docker compose version >/dev/null 2>&1 && ok "compose: $(docker compose version)" || fail "docker compose 不可用（缺 docker-compose-plugin？）"
if [ -z "$COMPOSE_FILE" ]; then fail "找不到 TOPOLOGY=$TOPOLOGY 对应的 compose"; exit 1; fi
docker compose -f "$COMPOSE_FILE" config -q && ok "compose 解析通过（$COMPOSE_FILE）" || fail "compose 解析失败"
if node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict; then ok "compose 与 topology 一致"; else fail "compose 与 topology 不一致"; fi

if ! docker ps >/dev/null 2>&1; then
  fail "无法访问 docker daemon：当前用户可能不在 docker 组，请重新登录 SSH"
  exit 1
fi

NAMES="$(docker ps --format '{{.Names}}')"
for c in satav-sender r1 satav-receiver; do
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
printf 'receiver tcpdump: '; docker exec satav-receiver tcpdump --version 2>&1 | head -1
printf 'r1 tc           : '; docker exec r1 tc -V 2>&1 | head -1
printf 'r1 tcpdump      : '; docker exec r1 tcpdump --version 2>&1 | head -1
printf 'r1 traceroute   : '; docker exec r1 traceroute --version 2>&1 | head -1

echo "== 2. 应用并验证 topology =="
# chain-1：sender 10.10.1.10 -- link-a -- r1 -- link-b -- receiver 10.10.2.10
# 该步骤会幂等写入 sender/receiver 静态路由，检查 r1 ip_forward，并跑 ping/traceroute。
if node scripts/topology-apply.js; then
  ok "topology 就绪（路由 / ip_forward / 连通性 / traceroute）"
else
  fail "topology 未就绪（见上面的 [FAIL] 项）"
fi

echo "== 3. 共享卷挂载 =="
for c in satav-sender satav-receiver; do
  if docker exec "$c" test -d /sim/server/recordings && docker exec "$c" test -d /sim/public/hls; then
    ok "$c 能看到 /sim/server/recordings 与 /sim/public/hls"
  else
    fail "$c 看不到共享卷"
  fi
done
if docker exec r1 test -d /sim/server/recordings; then
  ok "r1 能看到 /sim/server/recordings（逐跳证据 pcap）"
else
  fail "r1 看不到 /sim/server/recordings"
fi

echo "== 4. 路由器 tc 损伤冒烟 =="
IFACE="$(node -e 'process.env.TOPOLOGY=process.env.TOPOLOGY||"chain-1"; const t=require("./server/topology"); const x=t.resolveImpairIface("a_to_b"); process.stdout.write(x?x.iface:"")')"
if [ -z "$IFACE" ]; then
  fail "无法按 IP 解析 r1 的注入接口（检查 topology 与容器网络）"
else
  ok "a_to_b 注入接口解析为 r1/$IFACE"
fi

cleanup(){ node scripts/link-ctl.js reset >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
if [ -n "$IFACE" ]; then
  if node scripts/link-ctl.js apply a_to_b '{"delay_ms":50}' >/dev/null 2>&1; then
    if docker exec r1 tc qdisc show dev "$IFACE" | grep -q 'netem'; then
      ok "r1 $IFACE 上 netem 规则可下发并读回"
    else
      fail "r1 $IFACE 上 netem 读回失败"
    fi
    if docker exec satav-sender ping -c 3 -W 2 10.10.2.10 >/dev/null 2>&1; then
      ok "加损伤后 sender -> 10.10.2.10 仍可达"
    else
      fail "加损伤后 sender -> 10.10.2.10 不可达"
    fi
  else
    fail "link-ctl apply 失败（检查 NET_ADMIN 与 topology 注入点）"
  fi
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

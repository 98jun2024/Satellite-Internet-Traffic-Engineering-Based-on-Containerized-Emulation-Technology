#!/usr/bin/env bash
# M2 容器冒烟测试（sender + r1 + r2 + r3 + receiver）
# 前置：docker compose up -d 已执行；当前用户已加入 docker 组。
# 用法：bash experiments/m2-three-router/scripts/smoke.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"
export TOPOLOGY=${TOPOLOGY:-chain-3}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose 2>/dev/null)}"

FAIL=0
ok(){ printf '[PASS] %s\n' "$*"; }
warn(){ printf '[WARN] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; FAIL=1; }

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 && ok "docker: $(docker --version)" || { fail "未找到 docker"; exit 1; }
docker compose version >/dev/null 2>&1 && ok "compose: $(docker compose version)" || fail "docker compose 不可用"
if [ -z "$COMPOSE_FILE" ]; then fail "找不到 TOPOLOGY=$TOPOLOGY 对应的 compose"; exit 1; fi
docker compose -f "$COMPOSE_FILE" config -q && ok "compose 解析通过（$COMPOSE_FILE）" || fail "compose 解析失败"
if node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict; then ok "compose 与 topology 一致"; else fail "compose 与 topology 不一致"; fi

if ! docker ps >/dev/null 2>&1; then
  fail "无法访问 docker daemon：当前用户可能不在 docker 组"
  exit 1
fi

NAMES="$(docker ps --format '{{.Names}}')"
for c in m2-satav-sender m2-r1 m2-r2 m2-r3 m2-satav-receiver; do
  if echo "$NAMES" | grep -qx "$c"; then ok "容器运行中：$c"; else fail "容器未运行：$c（先 docker compose up -d）"; fi
done
if [ "$FAIL" -ne 0 ]; then
  echo "== 冒烟中止：容器未就绪 =="
  exit 1
fi

echo "== 1. 容器内工具版本 =="
printf 'sender ffmpeg   : '; docker exec m2-satav-sender ffmpeg -version 2>/dev/null | head -1 || echo "缺失"
printf 'receiver ffmpeg : '; docker exec m2-satav-receiver ffmpeg -version 2>/dev/null | head -1 || echo "缺失"
printf 'sender tc       : '; docker exec m2-satav-sender tc -V 2>&1 | head -1
printf 'receiver tcpdump: '; docker exec m2-satav-receiver tcpdump --version 2>&1 | head -1
printf 'r2 tc           : '; docker exec m2-r2 tc -V 2>&1 | head -1
printf 'r2 tcpdump      : '; docker exec m2-r2 tcpdump --version 2>&1 | head -1
printf 'r2 traceroute   : '; docker exec m2-r2 traceroute --version 2>&1 | head -1

echo "== 2. 应用并验证 topology =="
if node scripts/topology-apply.js; then
  ok "topology 就绪（3 router / 路由 / ip_forward / traceroute）"
else
  fail "topology 未就绪（见上面的 [FAIL] 项）"
fi

echo "== 3. 共享卷挂载 =="
for c in m2-satav-sender m2-satav-receiver; do
  if docker exec "$c" test -d /sim/server/recordings && docker exec "$c" test -d /sim/public/hls; then
    ok "$c 能看到 /sim/server/recordings 与 /sim/public/hls"
  else
    fail "$c 看不到共享卷"
  fi
done
for c in m2-r1 m2-r2 m2-r3; do
  if docker exec "$c" test -d /sim/server/recordings; then
    ok "$c 能看到 /sim/server/recordings（逐跳证据 pcap）"
  else
    fail "$c 看不到 /sim/server/recordings"
  fi
done

echo "== 4. r2 注入点 tc 冒烟 =="
IFACE="$(TOPOLOGY="$TOPOLOGY" node -e 'const t=require("./server/topology"); const x=t.resolveImpairIface("a_to_b"); process.stdout.write(x?x.iface:"")')"
if [ -z "$IFACE" ]; then
  fail "无法按 IP 解析 r2 的注入接口"
else
  ok "a_to_b 注入接口解析为 r2/$IFACE"
fi

cleanup(){ node scripts/link-ctl.js reset >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
if [ -n "$IFACE" ]; then
  if node scripts/link-ctl.js apply a_to_b '{"delay_ms":50}' >/dev/null 2>&1; then
    if docker exec m2-r2 tc qdisc show dev "$IFACE" | grep -q 'netem'; then
      ok "r2 $IFACE 上 netem 规则可下发并读回"
    else
      fail "r2 $IFACE 上 netem 读回失败"
    fi
    if docker exec m2-satav-sender ping -c 3 -W 2 10.10.4.10 >/dev/null 2>&1; then
      ok "加损伤后 sender -> 10.10.4.10 仍可达"
    else
      fail "加损伤后 sender -> 10.10.4.10 不可达"
    fi
  else
    fail "link-ctl apply 失败（检查 NET_ADMIN 与 topology 注入点）"
  fi
fi
cleanup
trap - EXIT

echo
if [ "$FAIL" -eq 0 ]; then
  echo "[OK] M2 容器模式冒烟通过"
else
  echo "[FAIL] M2 容器模式存在失败项，见上"
fi
exit "$FAIL"

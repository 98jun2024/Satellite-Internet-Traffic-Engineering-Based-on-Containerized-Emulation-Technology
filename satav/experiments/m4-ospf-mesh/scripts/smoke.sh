#!/usr/bin/env bash
# M4 容器冒烟：容器/工具/OSPF 邻居/主路径/故障 down-up。
# 前置：docker compose up -d 已执行；当前用户已加入 docker 组。
# 用法：bash experiments/m4-ospf-mesh/scripts/smoke.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

export TOPOLOGY=${TOPOLOGY:-ospf-mesh}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose 2>/dev/null)}"
FAIL=0
ok(){ printf '[PASS] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; FAIL=1; }

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 && ok "docker: $(docker --version)" || { fail "未找到 docker"; exit 1; }
if [ -z "$COMPOSE_FILE" ]; then fail "找不到 TOPOLOGY=$TOPOLOGY 对应的 compose"; exit 1; fi
docker compose -f "$COMPOSE_FILE" config -q && ok "compose 解析通过" || fail "compose 解析失败"
node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict && ok "compose 与 topology 一致" || fail "compose 与 topology 不一致"

NAMES="$(docker ps --format '{{.Names}}')"
for c in m4-satav-sender m4-r1 m4-r2 m4-r3 m4-r4 m4-r5 m4-satav-receiver; do
  if printf '%s\n' "$NAMES" | grep -qx "$c"; then ok "容器运行中：$c"; else fail "容器未运行：$c"; fi
done
if [ "$FAIL" -ne 0 ]; then
  echo "== 冒烟中止：容器未就绪 =="
  exit 1
fi

echo "== 1. FRR router 工具 =="
for tool in vtysh tc traceroute ping; do
  if docker exec m4-r1 sh -c "command -v $tool" >/dev/null 2>&1; then
    ok "m4-r1 有 $tool"
  else
    fail "m4-r1 缺少 $tool"
  fi
done

echo "== 2. 应用 topology =="
if node scripts/topology-apply.js; then ok "topology 就绪"; else fail "topology 未就绪"; fi

echo "== 3. OSPF 邻居 =="
if docker exec m4-r1 vtysh -c 'show ip ospf neighbor' | grep -q 'Full'; then
  ok "m4-r1 存在 Full 邻居"
else
  fail "m4-r1 没有 Full 邻居"
fi

echo "== 4. 故障 down/up =="
cleanup(){ node scripts/fault-ctl.js reset >/dev/null 2>&1 || true; }
trap cleanup EXIT
node scripts/fault-ctl.js down >/dev/null 2>&1 && ok "故障下发" || fail "故障下发失败"
sleep 2
if node scripts/fault-ctl.js status | grep -q '"down": true'; then
  ok "故障状态为 down"
else
  fail "故障状态异常"
fi
node scripts/fault-ctl.js up >/dev/null 2>&1 && ok "故障恢复" || fail "故障恢复失败"
cleanup
trap - EXIT

echo
if [ "$FAIL" -eq 0 ]; then
  echo "[OK] M4 容器模式冒烟通过"
else
  echo "[FAIL] M4 容器模式存在失败项，见上"
fi
exit "$FAIL"

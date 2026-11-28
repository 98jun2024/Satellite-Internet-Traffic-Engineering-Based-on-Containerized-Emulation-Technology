#!/usr/bin/env bash
# M1 单路由器验收入口（每步都脚本化）：
#   0. 启动/确认容器
#   1. 应用并验证 topology（节点 / 接口映射 / ip_forward / 静态路由 / ping / traceroute）
#   2. 执行验收项（损伤、RTT、tc 计数、报告证据采集）
#   3. 清理 tc
#
# 用法（从仓库根目录执行）：
#   bash experiments/m1-single-router/scripts/acceptance.sh
#   BUILD=1 bash experiments/m1-single-router/scripts/acceptance.sh
#   SKIP_UP=1 bash experiments/m1-single-router/scripts/acceptance.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

SKIP_UP=${SKIP_UP:-0}
BUILD=${BUILD:-0}
export TOPOLOGY=${TOPOLOGY:-chain-1}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose 2>/dev/null)}"

ok(){ printf '[PASS] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; }

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 || { fail "未找到 docker"; exit 1; }
ok "docker: $(docker --version)"
command -v node >/dev/null 2>&1 || { fail "未找到 node"; exit 1; }
ok "node: $(node --version)"
if [ -z "$COMPOSE_FILE" ]; then
  fail "找不到 TOPOLOGY=$TOPOLOGY 对应的实验（检查 experiments/*/experiment.json）"
  exit 1
fi
ok "compose: $COMPOSE_FILE"
docker compose -f "$COMPOSE_FILE" config -q || { fail "compose 解析失败"; exit 1; }
ok "compose 解析通过"
if node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict; then
  ok "compose 与 topology 一致"
else
  fail "compose 与 topology 地址/网段不一致"
  exit 1
fi

if [ "$SKIP_UP" != "1" ]; then
  echo ""
  echo "== 1. 启动容器（M1: sender + r1 + receiver）=="
  bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
  if [ "$BUILD" = "1" ]; then
    docker compose -f "$COMPOSE_FILE" up -d --build || { fail "docker compose up --build 失败"; exit 1; }
  else
    docker compose -f "$COMPOSE_FILE" up -d || { fail "docker compose up 失败"; exit 1; }
  fi
  # 旧镜像可能没有 traceroute（M1 新增），自动补建，避免验收项 1 假失败
  if ! docker exec satav-sender sh -c 'command -v traceroute' >/dev/null 2>&1; then
    echo "== satav-node 镜像缺少 traceroute，重建 sender/receiver =="
    docker compose -f "$COMPOSE_FILE" build satav-sender satav-receiver || { fail "重建 satav-node 失败"; exit 1; }
    docker compose -f "$COMPOSE_FILE" up -d || { fail "重建后启动失败"; exit 1; }
  fi
  ok "容器已启动"
else
  echo ""
  echo "== 1. 跳过 compose up（SKIP_UP=1）=="
fi

echo ""
echo "== 2. 应用并验证 topology =="
node scripts/topology-apply.js
APPLY_RC=$?
if [ "$APPLY_RC" -ne 0 ]; then
  fail "topology 未就绪（继续执行验收以输出更完整的失败项）"
fi

echo ""
echo "== 3. 执行 M1 验收 =="
node "$EXP_DIR/scripts/acceptance.js"
ACC_RC=$?

echo ""
echo "== 4. 清理 tc =="
node scripts/link-ctl.js reset >/dev/null 2>&1 || true
ok "tc 已清理"

if [ "$APPLY_RC" -ne 0 ] || [ "$ACC_RC" -ne 0 ]; then
  fail "M1 验收未通过（topology-apply=$APPLY_RC, acceptance=$ACC_RC）"
  exit 1
fi
ok "M1 验收通过"

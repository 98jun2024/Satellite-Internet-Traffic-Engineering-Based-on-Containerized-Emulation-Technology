#!/usr/bin/env bash
# M2 三路由器验收入口：
#   0. 切换实验并启动容器
#   1. 应用/验证 topology（3 个 router、4 条链路、静态路由、ip_forward、traceroute）
#   2. 执行验收（r2 80ms/0.5%、RTT、tc -s、路径证据）
#   3. 清理 tc
#
# 用法（从仓库根目录执行）：
#   bash experiments/m2-three-router/scripts/acceptance.sh
#   BUILD=1 bash experiments/m2-three-router/scripts/acceptance.sh
#   SKIP_UP=1 bash experiments/m2-three-router/scripts/acceptance.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

SKIP_UP=${SKIP_UP:-0}
BUILD=${BUILD:-0}
export TOPOLOGY=${TOPOLOGY:-chain-3}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose 2>/dev/null)}"

ok(){ printf '[PASS] %s\n' "$*"; }
fail(){ printf '[FAIL] %s\n' "$*"; }

SENDER_CONTAINER="$(TOPOLOGY="$TOPOLOGY" node -e 'const t=require("./server/topology"); const d=t.get().doc; process.stdout.write(d.nodes[d.paths.a_to_b.from].container)')"
RECEIVER_CONTAINER="$(TOPOLOGY="$TOPOLOGY" node -e 'const t=require("./server/topology"); const d=t.get().doc; process.stdout.write(d.nodes[d.paths.a_to_b.to].container)')"

echo "== 0. 前置检查 =="
command -v docker >/dev/null 2>&1 || { fail "未找到 docker"; exit 1; }
ok "docker: $(docker --version)"
command -v node >/dev/null 2>&1 || { fail "未找到 node"; exit 1; }
ok "node: $(node --version)"
if [ -z "$COMPOSE_FILE" ]; then
  fail "找不到 TOPOLOGY=$TOPOLOGY 对应的实验"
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
  echo "== 1. 切换实验并启动容器（M2: sender + r1 + r2 + r3 + receiver）=="
  bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
  if [ "$BUILD" = "1" ]; then
    docker compose -f "$COMPOSE_FILE" up -d --build || { fail "docker compose up --build 失败"; exit 1; }
  else
    docker compose -f "$COMPOSE_FILE" up -d || { fail "docker compose up 失败"; exit 1; }
  fi
  if ! docker exec "$SENDER_CONTAINER" sh -c 'command -v traceroute' >/dev/null 2>&1; then
    echo "== satav-node 镜像缺少 traceroute，重建端点 =="
    docker compose -f "$COMPOSE_FILE" build "$SENDER_CONTAINER" "$RECEIVER_CONTAINER" || { fail "重建 satav-node 失败"; exit 1; }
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
echo "== 3. 执行 M2 验收 =="
node "$EXP_DIR/scripts/acceptance.js"
ACC_RC=$?

echo ""
echo "== 4. 清理 tc =="
node scripts/link-ctl.js reset >/dev/null 2>&1 || true
ok "tc 已清理"

if [ "$APPLY_RC" -ne 0 ] || [ "$ACC_RC" -ne 0 ]; then
  fail "M2 验收未通过（topology-apply=$APPLY_RC, acceptance=$ACC_RC）"
  exit 1
fi
ok "M2 验收通过"

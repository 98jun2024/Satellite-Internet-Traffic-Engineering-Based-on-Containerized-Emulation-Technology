#!/usr/bin/env bash
# M4 OSPF 验收入口：
#   0. 切换实验、启动容器、构建 FRR 镜像（缺失时）
#   1. 应用/验证 topology（OSPF 邻居、主路径、端点路由）
#   2. 断主链路、切备路径、恢复链路
#   3. 清理故障
#
# 用法（从仓库根目录执行）：
#   bash experiments/m4-ospf-mesh/scripts/acceptance.sh
#   BUILD=1 bash experiments/m4-ospf-mesh/scripts/acceptance.sh
#   SKIP_UP=1 bash experiments/m4-ospf-mesh/scripts/acceptance.sh
set -uo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

export TOPOLOGY=${TOPOLOGY:-ospf-mesh}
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

if ! docker image inspect satav-frr:latest >/dev/null 2>&1; then
  echo "== 构建 satav-frr 镜像 =="
  docker build -t satav-frr:latest "$REPO_ROOT/docker/frr-router" || {
    fail "satav-frr 镜像构建失败"
    exit 1
  }
  ok "satav-frr 镜像已构建"
fi

if [ "${SKIP_UP:-0}" != "1" ]; then
  echo ""
  echo "== 1. 切换实验并启动容器（M4: sender + r1..r5 + receiver）=="
  bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
  if [ "${BUILD:-0}" = "1" ]; then
    docker compose -f "$COMPOSE_FILE" up -d --build || { fail "docker compose up --build 失败"; exit 1; }
  else
    docker compose -f "$COMPOSE_FILE" up -d || { fail "docker compose up 失败"; exit 1; }
  fi
  ok "容器已启动"
else
  echo ""
  echo "== 1. 跳过 compose up（SKIP_UP=1）=="
fi

echo ""
echo "== 2. 应用并验证 topology（OSPF）=="
APPLY_RC=1
for attempt in 1 2 3; do
  if node scripts/topology-apply.js; then
    APPLY_RC=0
    break
  fi
  echo "    第 ${attempt} 次 topology 检查未通过，2 秒后重试" >&2
  sleep 2
done
if [ "$APPLY_RC" -ne 0 ]; then
  fail "topology 未就绪（继续执行验收以输出更完整的失败项）"
fi

echo ""
echo "== 3. 执行 M4 验收 =="
node "$EXP_DIR/scripts/acceptance.js"
ACC_RC=$?

echo ""
echo "== 4. 清理故障 =="
node scripts/fault-ctl.js reset >/dev/null 2>&1 || true
ok "fault 已清理"

if [ "$APPLY_RC" -ne 0 ] || [ "$ACC_RC" -ne 0 ]; then
  fail "M4 验收未通过（topology-apply=$APPLY_RC, acceptance=$ACC_RC）"
  exit 1
fi
ok "M4 验收通过"

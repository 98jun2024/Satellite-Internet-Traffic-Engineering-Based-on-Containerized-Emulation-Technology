#!/usr/bin/env bash
# M2 端到端实验入口：切换/启动 chain-3 -> 应用 topology -> 推送媒体 -> 校验逐跳报告。
# 用法（从仓库根目录执行）：
#   bash experiments/m2-three-router/scripts/e2e.sh
#   bash experiments/m2-three-router/scripts/e2e.sh --file /tmp/test.mp4
#   SKIP_UP=1 bash experiments/m2-three-router/scripts/e2e.sh --reuse-server
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"
export TOPOLOGY=${TOPOLOGY:-chain-3}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose)}"

SENDER_CONTAINER="$(TOPOLOGY="$TOPOLOGY" node -e 'const t=require("./server/topology"); const d=t.get().doc; process.stdout.write(d.nodes[d.paths.a_to_b.from].container)')"
RECEIVER_CONTAINER="$(TOPOLOGY="$TOPOLOGY" node -e 'const t=require("./server/topology"); const d=t.get().doc; process.stdout.write(d.nodes[d.paths.a_to_b.to].container)')"

if [ "${SKIP_UP:-0}" != "1" ]; then
  echo "== 切换实验并确保容器已启动 =="
  bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
  docker compose -f "$COMPOSE_FILE" up -d
  node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict
  if ! docker exec "$SENDER_CONTAINER" sh -c 'command -v traceroute' >/dev/null 2>&1; then
    echo "== satav-node 镜像缺少 traceroute，重建端点 =="
    docker compose -f "$COMPOSE_FILE" build "$SENDER_CONTAINER" "$RECEIVER_CONTAINER"
    docker compose -f "$COMPOSE_FILE" up -d
  fi
fi

exec node "$EXP_DIR/scripts/e2e.js" "$@"

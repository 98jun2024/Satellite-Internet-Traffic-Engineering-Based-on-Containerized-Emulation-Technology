#!/usr/bin/env bash
# M1 端到端实验入口：确保容器 -> 应用 topology -> 推送媒体 -> 校验报告。
# 用法（从仓库根目录执行）：
#   bash experiments/m1-single-router/scripts/e2e.sh
#   bash experiments/m1-single-router/scripts/e2e.sh --file /tmp/test.mp4
#   SKIP_UP=1 bash experiments/m1-single-router/scripts/e2e.sh --reuse-server
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"
export TOPOLOGY=${TOPOLOGY:-chain-1}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose)}"

if [ "${SKIP_UP:-0}" != "1" ]; then
  echo "== 切换实验并确保容器已启动 =="
  bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
  docker compose -f "$COMPOSE_FILE" up -d
  node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict
  # 旧镜像可能没有 traceroute（M1 新增），报告路径证据需要它
  if ! docker exec satav-sender sh -c 'command -v traceroute' >/dev/null 2>&1; then
    echo "== satav-node 镜像缺少 traceroute，重建 sender/receiver =="
    docker compose -f "$COMPOSE_FILE" build satav-sender satav-receiver
    docker compose -f "$COMPOSE_FILE" up -d
  fi
fi

exec node "$EXP_DIR/scripts/e2e.js" "$@"

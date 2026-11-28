#!/usr/bin/env bash
# M4 端到端：启动容器，跑媒体 run，期间 fault down/up，校验报告 3.3。
# 用法（从仓库根目录执行）：
#   bash experiments/m4-ospf-mesh/scripts/e2e.sh
#   bash experiments/m4-ospf-mesh/scripts/e2e.sh --file /tmp/test.mp4
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

export TOPOLOGY=${TOPOLOGY:-ospf-mesh}
export LINK_BACKEND=${LINK_BACKEND:-docker}
COMPOSE_FILE="${COMPOSE_FILE:-$(node "$REPO_ROOT/scripts/experiment-info.js" "$TOPOLOGY" --field compose)}"

if ! docker image inspect satav-frr:latest >/dev/null 2>&1; then
  docker build -t satav-frr:latest "$REPO_ROOT/docker/frr-router"
fi

bash "$REPO_ROOT/scripts/switch-experiment.sh" "$TOPOLOGY"
docker compose -f "$COMPOSE_FILE" up -d
node scripts/topology-apply.js
node "$EXP_DIR/scripts/e2e.js" "$@"

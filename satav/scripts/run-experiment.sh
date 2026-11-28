#!/usr/bin/env bash
# 统一实验入口：按 topology id 找到 experiments/<name>/ 并执行其脚本。
#
# 用法：
#   bash scripts/run-experiment.sh chain-1 acceptance
#   bash scripts/run-experiment.sh chain-1 e2e --file /tmp/test.mp4
#   bash scripts/run-experiment.sh chain-1 all
#   bash scripts/run-experiment.sh chain-1 smoke
#   bash scripts/run-experiment.sh chain-1 validate-tc
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ID=${1:-}
STEP=${2:-}
if [ -z "$ID" ] || [ -z "$STEP" ]; then
  echo "用法：bash scripts/run-experiment.sh <topology-id> <acceptance|e2e|all|smoke|validate-tc> [args...]" >&2
  exit 1
fi

EXP_DIR="$(node "$ROOT/scripts/experiment-info.js" "$ID" --field dir)" || {
  echo "找不到实验：$ID" >&2
  exit 1
}
SCRIPT="$EXP_DIR/scripts/$STEP.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "实验 $ID 没有脚本：$SCRIPT" >&2
  echo "可用：$(ls "$EXP_DIR/scripts" 2>/dev/null | tr '\n' ' ')" >&2
  exit 1
fi

export TOPOLOGY="$ID"
bash "$ROOT/scripts/switch-experiment.sh" "$ID"
shift 2
exec bash "$SCRIPT" "$@"

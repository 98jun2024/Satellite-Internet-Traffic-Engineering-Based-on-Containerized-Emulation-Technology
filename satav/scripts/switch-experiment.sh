#!/usr/bin/env bash
# 切换实验：停止其他 experiments/*/ 的 compose 项目，避免 10.10.x 网段冲突。
# 只 down 其他实验，不启动目标；启动由 restart.sh / 实验脚本负责。
#
# 用法：
#   bash scripts/switch-experiment.sh chain-3
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TARGET=${1:-}
if [ -z "$TARGET" ]; then
  echo "用法：bash scripts/switch-experiment.sh <topology-id>" >&2
  exit 1
fi

TARGET_COMPOSE="$(node "$ROOT/scripts/experiment-info.js" "$TARGET" --field compose)" || {
  echo "找不到实验：$TARGET" >&2
  exit 1
}

echo "==> 切换到实验 $TARGET，停止其他实验项目"
while IFS= read -r compose; do
  [ -n "$compose" ] || continue
  if [ "$compose" = "$TARGET_COMPOSE" ]; then
    continue
  fi
  echo "    down: $compose"
  docker compose -f "$compose" down --remove-orphans >/dev/null 2>&1 || true
done < <(node "$ROOT/scripts/experiment-info.js" --list --field compose)

echo "[OK] 其他实验已停止；目标 compose: $TARGET_COMPOSE"

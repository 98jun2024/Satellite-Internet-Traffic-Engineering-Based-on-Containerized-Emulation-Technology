#!/usr/bin/env bash
# M2 全流程：语法 -> 单测 -> 拓扑/tc/RTT 验收 -> 端到端逐跳报告。
# 用法（从仓库根目录执行）：
#   bash experiments/m2-three-router/scripts/all.sh
#   bash experiments/m2-three-router/scripts/all.sh --file /tmp/test.mp4
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

echo "=============================================="
echo " 1/4 语法检查"
echo "=============================================="
bash scripts/syntax-check.sh

echo ""
echo "=============================================="
echo " 2/4 单元测试"
echo "=============================================="
bash scripts/test.sh

echo ""
echo "=============================================="
echo " 3/4 M2 拓扑 / tc / RTT / 证据验收"
echo "=============================================="
bash "$EXP_DIR/scripts/acceptance.sh"

echo ""
echo "=============================================="
echo " 4/4 端到端媒体 run + 逐跳报告校验"
echo "=============================================="
bash "$EXP_DIR/scripts/e2e.sh" "$@"

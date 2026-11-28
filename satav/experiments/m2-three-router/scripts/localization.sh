#!/usr/bin/env bash
# M2 劣化点定位：两阶段媒体 run
#   阶段 A：无损伤 -> 逐跳丢包应接近 0
#   阶段 B：r2/link-c 80ms/0.5% -> r2 行应最高，其他行接近 0
# 两次 run 各自启动/停止后端，约 2 分钟。
#
# 用法：bash experiments/m2-three-router/scripts/localization.sh [--file /tmp/test.mp4]
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"
export TOPOLOGY=${TOPOLOGY:-chain-3}

echo "=============================================="
echo " 阶段 A：无损伤基线"
echo "=============================================="
TC_DELAY_MS=0 TC_LOSS_PCT=0 TC_RATE_KBPS=0 \
  bash "$EXP_DIR/scripts/e2e.sh" "$@"

echo ""
echo "=============================================="
echo " 阶段 B：r2/link-c 80ms / 0.5%"
echo "=============================================="
TC_DELAY_MS=80 TC_LOSS_PCT=0.5 TC_RATE_KBPS=2000 \
  bash "$EXP_DIR/scripts/e2e.sh" "$@"

echo ""
echo "[OK] localization 两阶段完成；请对比两份报告的 7.1 逐跳表。"

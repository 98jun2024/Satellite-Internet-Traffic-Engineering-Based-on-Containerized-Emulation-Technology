#!/usr/bin/env bash
# M1 全流程脚本（按顺序）：
#   1. 语法检查（node --check）
#   2. 单元测试（topology / topology-runtime / metrics-hub / pcap-metrics / report-topology）
#   3. 拓扑与 tc/RTT/证据采集验收
#   4. 端到端媒体 run + 报告路径章节校验
#
# 用法（从仓库根目录执行）：
#   BUILD=1 bash experiments/m1-single-router/scripts/all.sh
#   bash experiments/m1-single-router/scripts/all.sh --file /tmp/test.mp4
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
echo " 3/4 M1 拓扑 / tc / RTT / 证据验收"
echo "=============================================="
bash "$EXP_DIR/scripts/acceptance.sh"

echo ""
echo "=============================================="
echo " 4/4 端到端媒体 run + 报告校验"
echo "=============================================="
bash "$EXP_DIR/scripts/e2e.sh" "$@"

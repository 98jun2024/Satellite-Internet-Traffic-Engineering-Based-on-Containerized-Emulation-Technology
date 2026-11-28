#!/usr/bin/env bash
# M4 全流程：语法 -> 单测 -> OSPF 验收 -> 端到端故障报告。
# 用法（从仓库根目录执行）：
#   bash experiments/m4-ospf-mesh/scripts/all.sh
#   BUILD=1 bash experiments/m4-ospf-mesh/scripts/all.sh
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

echo "=============================================="
echo " 1/5 语法检查"
echo "=============================================="
bash scripts/syntax-check.sh

echo ""
echo "=============================================="
echo " 2/5 单元测试"
echo "=============================================="
bash scripts/test.sh

echo ""
echo "=============================================="
echo " 3/5 M4 OSPF 验收（link down）"
echo "=============================================="
bash "$EXP_DIR/scripts/acceptance.sh"

echo ""
echo "=============================================="
echo " 4/5 M4 静默黑洞（tc loss 100%）"
echo "=============================================="
bash "$EXP_DIR/scripts/blackhole.sh"

echo ""
echo "=============================================="
echo " 5/5 M4 端到端媒体 + 故障切换报告"
echo "=============================================="
bash "$EXP_DIR/scripts/e2e.sh"

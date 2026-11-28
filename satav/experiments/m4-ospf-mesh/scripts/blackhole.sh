#!/usr/bin/env bash
# M4 静默黑洞用例：两端口 tc loss 100%，OSPF dead timer 切换，清理后回切。
# 用法（从仓库根目录执行）：
#   bash experiments/m4-ospf-mesh/scripts/blackhole.sh
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$EXP_DIR/../.." && pwd)"
cd "$REPO_ROOT"

export TOPOLOGY=${TOPOLOGY:-ospf-mesh}
export LINK_BACKEND=${LINK_BACKEND:-docker}
node "$EXP_DIR/scripts/blackhole.js"

#!/usr/bin/env bash
# 兼容入口：M1 起 tc 注入点已从端点搬到 r1 出口。
# 旧的“在 satav-sender eth0 上试 tc”脚本已不适用，改执行完整 M1 验收。
set -euo pipefail

EXP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "提示：M1 的 tc 注入点在 r1 出口，本脚本转执行 experiments/m1-single-router/scripts/acceptance.sh"
exec bash "$EXP_DIR/scripts/acceptance.sh" "$@"

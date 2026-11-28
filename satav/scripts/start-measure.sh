#!/usr/bin/env bash
set -euo pipefail

# 测量模式：只录 raw TS，不生成 HLS，不使用 discardcorrupt
# 转发给 restart.sh，自动继承 LINK_BACKEND（netns/docker）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export MEASURE_RAW=1
exec bash "${SCRIPT_DIR}/restart.sh"

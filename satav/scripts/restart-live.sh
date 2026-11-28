#!/usr/bin/env bash
set -euo pipefail

# 实时画面 + 后台 raw pcap 抓包：
# HLS 正常播放，停止后从 veth1 pcap 计算 raw 帧丢失率。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export MEASURE_RAW=0
exec bash "${SCRIPT_DIR}/restart.sh"

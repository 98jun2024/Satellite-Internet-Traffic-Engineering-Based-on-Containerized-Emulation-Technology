#!/usr/bin/env bash
set -euo pipefail

# 重启后端：杀残留进程 +（docker 模式）确保容器已起 + 启动 server.js
# 用法：
#   bash scripts/restart.sh                          # netns 模式（默认，需先 setup-topology.sh）
#   LINK_BACKEND=docker bash scripts/restart.sh      # 容器模式（自动 docker compose up -d）
# 默认 normal（出 HLS）；测量模式：MEASURE_RAW=1 bash scripts/restart.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR/server"
LINK_BACKEND=${LINK_BACKEND:-netns}
MEASURE_RAW=${MEASURE_RAW:-0}
TOPOLOGY=${TOPOLOGY:-chain-1}

echo "==> 链路后端：${LINK_BACKEND}（TOPOLOGY=${TOPOLOGY}）"

if [ "$LINK_BACKEND" = "docker" ]; then
  COMPOSE_FILE="$(node "$REPO_DIR/scripts/experiment-info.js" "$TOPOLOGY" --field compose)" || {
    echo "找不到 TOPOLOGY=$TOPOLOGY 对应的实验（检查 experiments/*/experiment.json）" >&2
    exit 1
  }

  echo "==> 切换实验（停止其他实验项目）"
  bash "$REPO_DIR/scripts/switch-experiment.sh" "$TOPOLOGY"

  echo "==> 确保容器已启动（compose: ${COMPOSE_FILE}）"
  (cd "$REPO_DIR" && docker compose -f "$COMPOSE_FILE" up -d)

  echo "==> 检查 compose 与 topology 一致性"
  if ! (cd "$REPO_DIR" && TOPOLOGY="$TOPOLOGY" node scripts/check-topology.js --compose "$COMPOSE_FILE" --strict); then
    echo "compose 与 topology 的地址/网段不一致，终止启动" >&2
    exit 1
  fi

  echo "==> 应用 topology（节点/接口/ip_forward/静态路由/连通性）"
  TOPOLOGY_OK=0
  for attempt in 1 2 3; do
    if (cd "$REPO_DIR" && TOPOLOGY="$TOPOLOGY" node scripts/topology-apply.js --no-traceroute); then
      TOPOLOGY_OK=1
      break
    fi
    echo "    第 ${attempt} 次 topology 检查未通过，2 秒后重试" >&2
    sleep 2
  done
  if [ "$TOPOLOGY_OK" != "1" ]; then
    echo "topology 未就绪，终止启动（先修好 scripts/topology-apply.js 的失败项）" >&2
    exit 1
  fi
fi

echo "==> 清理残留进程"
if [ "$LINK_BACKEND" = "docker" ]; then
  pkill -f "node server.js" 2>/dev/null || true
  if [ -n "${COMPOSE_FILE:-}" ]; then
    while IFS= read -r cid; do
      [ -n "$cid" ] || continue
      docker exec "$cid" pkill ffmpeg 2>/dev/null || true
      docker exec "$cid" pkill tcpdump 2>/dev/null || true
    done < <(docker compose -f "$COMPOSE_FILE" ps -q 2>/dev/null)
  fi
else
  sudo pkill -f "node server.js" 2>/dev/null || true
  sudo pkill -f ffmpeg 2>/dev/null || true
fi
sleep 1

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "未找到 node，请先安装 Node.js" >&2
  exit 1
fi

echo "==> 启动后端（LINK_BACKEND=${LINK_BACKEND}，MEASURE_RAW=${MEASURE_RAW}，Ctrl+C 停止）"
if [ "$LINK_BACKEND" = "docker" ]; then
  env LINK_BACKEND="$LINK_BACKEND" TOPOLOGY="$TOPOLOGY" MEASURE_RAW="$MEASURE_RAW" "$NODE_BIN" server.js
else
  sudo env LINK_BACKEND="$LINK_BACKEND" TOPOLOGY="$TOPOLOGY" MEASURE_RAW="$MEASURE_RAW" "$NODE_BIN" server.js
fi

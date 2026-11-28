#!/usr/bin/env bash
# 停止实验残留：宿主机 node server + 所有实验容器内的 ffmpeg/tcpdump。
# 不停止容器本身，不动网络和路由。适用于 M1/M2 任意当前拓扑。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== 停止宿主机 node server =="
pkill -f "node server.js" 2>/dev/null || true

echo "== 停止实验容器内残留进程 =="
while IFS= read -r compose; do
  [ -n "$compose" ] || continue
  while IFS= read -r cid; do
    [ -n "$cid" ] || continue
    docker exec "$cid" pkill ffmpeg 2>/dev/null || true
    docker exec "$cid" pkill tcpdump 2>/dev/null || true
  done < <(docker compose -f "$compose" ps -q 2>/dev/null)
done < <(node "$ROOT/scripts/experiment-info.js" --list --field compose 2>/dev/null)

echo "[OK] 已清理（容器保持运行）"

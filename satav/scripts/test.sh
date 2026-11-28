#!/usr/bin/env bash
# 单元测试入口：依次运行 tests/*.test.js（纯 Node，不需要 docker）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v node >/dev/null 2>&1 || { echo "未找到 node" >&2; exit 1; }

for file in tests/*.test.js; do
  echo "==> ${file}"
  node "$file"
done

echo "[OK] 全部单元测试通过"

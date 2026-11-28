#!/usr/bin/env bash
# 语法检查：server/scripts/tests/experiments 下的 .js 用 node --check，
# scripts/experiments/docker 下的 .sh 用 bash -n。
# 单独成脚本是为了让权限规则只需允许 `bash scripts/:*`，不用为 for 循环/复合命令额外授权。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v node >/dev/null 2>&1 || { echo "未找到 node" >&2; exit 1; }

JS_FILES=()
while IFS= read -r file; do
  JS_FILES+=("$file")
done < <(
  find server scripts tests experiments -type f -name '*.js' \
    -not -path '*/node_modules/*' | sort
)

SH_FILES=()
while IFS= read -r file; do
  SH_FILES+=("$file")
done < <(
  find scripts experiments docker -type f -name '*.sh' \
    -not -path '*/node_modules/*' | sort
)

if [ "${#JS_FILES[@]}" -eq 0 ] && [ "${#SH_FILES[@]}" -eq 0 ]; then
  echo "没有找到需要检查的 .js / .sh 文件" >&2
  exit 1
fi

for file in "${JS_FILES[@]}"; do
  node --check "$file"
done

for file in "${SH_FILES[@]}"; do
  bash -n "$file"
done

echo "[OK] 语法检查通过：${#JS_FILES[@]} 个 JS + ${#SH_FILES[@]} 个 SH"

#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if [[ ${EUID} -ne 0 ]]; then echo 'sudo bash run_v4.sh [stable|switch|integration]'; exit 1; fi
stamp="v4_$(date +%Y%m%d_%H%M%S)_$$"
stable() { python3 experiments/m5-srv6/run.py run --duration 30 --scenario E1 --strategy D --no-background --out "runs/${stamp}_stable"; }
smoke() { python3 experiments/m5-srv6/run.py run --duration 10 --scenario E1 --strategy D --no-background --smoke --out "runs/${stamp}_smoke"; }
switch_case() { python3 experiments/m5-srv6/run.py run --duration 120 --scenario E3 --strategy D --fail-install --out "runs/${stamp}_switch_recovery"; }
case "${1:-stable}" in
  smoke) smoke ;;
  stable) stable ;;
  switch) switch_case ;;
  integration)
    stable
    switch_case
    python3 experiments/m5-srv6/check.py runs --prefix "$stamp"
    ;;
  *) echo 'mode must be smoke, stable, switch, integration'; exit 1 ;;
esac

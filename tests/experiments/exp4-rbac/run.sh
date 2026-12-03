#!/usr/bin/env bash
# Experiment 4: role-based access control (see test_rbac.py), report in results/exp4.txt.
set -euo pipefail
. "$(dirname "$0")/../../../scripts/lib.sh"
mkdir -p tests/experiments/results
python3 -m pytest -v -s tests/experiments/exp4-rbac | tee tests/experiments/results/exp4.txt

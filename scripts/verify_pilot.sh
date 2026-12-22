#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
export BANJIANG_GEMINI_PYTHON="${BANJIANG_GEMINI_PYTHON:-$PWD/.venv/bin/python}"
unset GOOGLE_APPLICATION_CREDENTIALS GOOGLE_API_KEY GEMINI_API_KEY GOOGLE_VERTEX_BASE_URL
./scripts/verify_gemini_backend.sh
for test in scripts/test_print_pilot.py scripts/test_order_bench.py; do
  "$BANJIANG_GEMINI_PYTHON" -E -P -B -W error::DeprecationWarning "$test" -v
done
npm --prefix app run build
npm --prefix app test

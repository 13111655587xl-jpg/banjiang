#!/usr/bin/env bash
# Offline tests only. No cloud credentials or Photoshop needed.
set -euo pipefail
cd "$(dirname "$0")/.."
export BANJIANG_GEMINI_PYTHON="${BANJIANG_GEMINI_PYTHON:-$PWD/.venv/bin/python}"
if [[ ! -x "$BANJIANG_GEMINI_PYTHON" || "$BANJIANG_GEMINI_PYTHON" != /* ]]; then
  echo '请按 README 创建 .venv，或设置 BANJIANG_GEMINI_PYTHON 为绝对路径。' >&2
  exit 1
fi
unset GOOGLE_APPLICATION_CREDENTIALS GOOGLE_API_KEY GEMINI_API_KEY GOOGLE_VERTEX_BASE_URL GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_LOCATION
"$BANJIANG_GEMINI_PYTHON" -E -P -B -W error::DeprecationWarning specs/gemini-engine/test_gemini_worker.py -v
cargo test --manifest-path app/src-tauri/Cargo.toml --locked --offline --lib

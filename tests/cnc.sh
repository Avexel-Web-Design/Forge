#!/usr/bin/env bash
# Local integration fixture only. Never use the team's machine settings.
set -euo pipefail
cd "$(dirname "$0")/.."
BAYWATCH_DATA="$(mktemp -d)"
export BAYWATCH_DATA
unset BAYWATCH_BUDGET
export BAYWATCH_HOSTED=0
if [[ -z "${TEST_DRAFT:-}" ]]; then
python - <<'PY'
import machine_settings as machine
values = {k: 1 if k.endswith(('_verified', '_reviewed', '_z')) else v
          for k, v in machine.DEFAULTS.items()}
machine.settings(dict(revision=0, values=values))
PY
fi
gunicorn --bind 127.0.0.1:7791 frc_cam_gui_app:app &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true; rm -rf -- "$BAYWATCH_DATA"' EXIT
for attempt in {1..50}; do
    kill -0 "$pid"
    if curl -fsS -o /dev/null http://127.0.0.1:7791/ 2>/dev/null; then break; fi
    sleep .2
done
node tests/cnc.mjs

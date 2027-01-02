#!/bin/bash
# After a pull or merge: rebuild gitignored settings.json from settings.base.json
# plus optional local/settings.overlay.json (never fails a merge).
ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
command -v node >/dev/null 2>&1 || exit 0
[ -f "$ROOT/scripts/build-settings.mjs" ] && node "$ROOT/scripts/build-settings.mjs" --quiet
exit 0

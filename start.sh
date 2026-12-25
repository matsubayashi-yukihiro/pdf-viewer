#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
# WSL terminals may not have the Codex CLI bundled with VS Code on PATH.
if [ -z "${FOLIO_CODEX_BIN:-}" ] && ! command -v codex >/dev/null; then
    for cli in "$HOME"/.vscode-server/extensions/openai.chatgpt-*/bin/linux-"$(uname -m)"/codex; do
        if [ -x "$cli" ] && [ "$cli" -nt "${FOLIO_CODEX_BIN:-}" ]; then
            export FOLIO_CODEX_BIN="$cli"
        fi
    done
fi
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    npm ci --no-audit --no-fund
fi
if [ ! -f dist/index.html ] || [ ! -d dist/pdf/cmaps ] || \
    [ -n "$(find src index.html vite.config.ts tsconfig.json package-lock.json -newer dist/index.html -print -quit)" ]; then
    npm run build
fi
exec uv run --frozen python -m uvicorn folio.app:app --host 127.0.0.1 --port "${FOLIO_PORT:-8765}" --no-access-log

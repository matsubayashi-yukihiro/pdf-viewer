#!/usr/bin/env bash
set -eu
cd -P "$(dirname "$0")"
port=${FOLIO_PORT:-8765}
server=(-m uvicorn folio.app:app --host 127.0.0.1 --port "$port" --no-access-log)

# VS Code can also find a server launched by another terminal or Codex.
check_folio_server() {
    local listener cmd
    folio_pid=""
    [[ $port =~ ^[0-9]+$ ]] || { echo "FOLIO_PORT の値を確認してください。" >&2; exit 1; }
    echo "llm-doc-viewer  http://127.0.0.1:$port"
    echo "起動フォルダー  $PWD"
    listener=$(ss -H -ltnp "src 127.0.0.1 and sport = :$port")
    if [[ -z $listener ]]; then
        echo "停止中"
        return
    fi
    # A port number alone must never authorize stopping another application.
    if [[ ! $listener =~ pid=([0-9]+), ]]; then
        echo "ポート $port の使用元を確認できません。" >&2
        exit 1
    fi
    folio_pid=${BASH_REMATCH[1]}
    mapfile -d '' -t cmd < "/proc/$folio_pid/cmdline"
    if [[ $(readlink "/proc/$folio_pid/cwd") != "$PWD" ||
          ${cmd[0]} != "$PWD"/.venv/bin/python* || ${cmd[*]:1} != "${server[*]}" ]]; then
        echo "ポート $port は別のプロセスが使用しています。変更せずに終了します。" >&2
        exit 1
    fi
    echo "稼働中  PID $folio_pid  起動時刻 $(ps -p "$folio_pid" -o lstart=)"
}

case ${1:-} in
    --status) check_folio_server; exit 0 ;;
    --restart|"") ;;
    *) echo "使い方  ./start.sh [--status | --restart]" >&2; exit 1 ;;
esac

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
    [ -n "$(find src public index.html vite.config.ts tsconfig.json package-lock.json -newer dist/index.html -print -quit)" ]; then
    npm run build
fi
if [[ ${1:-} == --restart ]]; then
    check_folio_server
    if [[ -n $folio_pid ]]; then
        echo "llm-doc-viewer の終了を待っています…"
        kill -TERM "$folio_pid"
        while kill -0 "$folio_pid" 2>/dev/null; do sleep 0.2; done
    fi
fi
exec uv run --frozen python "${server[@]}"

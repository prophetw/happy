#!/usr/bin/env bash
set -euo pipefail

cmd="${1:-}"
shift || true

case "$cmd" in
  home)
    printf '%s' "$HOME"
    ;;
  unpack)
    wsl_base="$1"
    wsl_state="$2"
    wsl_runtime="$3"
    archive_path="$4"
    umask 077
    mkdir -p "$wsl_base" "$wsl_state"
    chmod 700 "$wsl_base" "$wsl_state"
    rm -rf "$wsl_runtime"
    mkdir -p "$wsl_runtime"
    tar -xzf "$archive_path" -C "$wsl_runtime"
    ;;
  start-worker)
    wsl_state="$1"
    wsl_runtime="$2"
    wsl_cfg="$3"
    ca_path="${4:-}"
    mkdir -p "$wsl_state/logs"
    pidfile="$wsl_state/worker.pid"
    if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      echo "ALREADY_RUNNING:$(cat "$pidfile")"
      exit 0
    fi
    if [ -n "$ca_path" ]; then
      export NODE_EXTRA_CA_CERTS="$ca_path"
    fi
    rm -f "$pidfile"
    setsid -f /bin/bash -c 'echo $$ > "$1"; exec "$2" "$3" run --config "$4"' _ \
      "$pidfile" "$wsl_runtime/node/bin/node" "$wsl_runtime/worker-bootstrap.mjs" "$wsl_cfg" \
      > "$wsl_state/logs/worker.out.log" 2> "$wsl_state/logs/worker.err.log" < /dev/null
    wp=""
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if [ -s "$pidfile" ]; then
        wp="$(cat "$pidfile" 2>/dev/null || true)"
        if [ -n "$wp" ] && kill -0 "$wp" 2>/dev/null; then
          break
        fi
      fi
      sleep 0.2
    done
    if [ -z "$wp" ] || ! kill -0 "$wp" 2>/dev/null; then
      echo "FAILED_TO_START_WORKER" >&2
      tail -n 20 "$wsl_state/logs/worker.err.log" >&2 2>/dev/null || true
      exit 1
    fi
    echo "STARTED:$wp"
    ;;
  stop-worker)
    wsl_state="$1"
    pidfile="$wsl_state/worker.pid"
    if [ -f "$pidfile" ]; then
      wp="$(cat "$pidfile" 2>/dev/null || true)"
      if [ -n "$wp" ]; then
        kill -TERM -"$wp" 2>/dev/null || kill -TERM "$wp" 2>/dev/null || true
        sleep 1
        kill -KILL -"$wp" 2>/dev/null || kill -KILL "$wp" 2>/dev/null || true
      fi
      rm -f "$pidfile"
      echo "STOPPED_WORKER:${wp:-unknown}"
    else
      echo "NO_WORKER_PID"
    fi
    ;;
  worker-status)
    wsl_state="$1"
    pidfile="$wsl_state/worker.pid"
    if [ -f "$pidfile" ]; then
      wp="$(cat "$pidfile" 2>/dev/null || true)"
      if [ -n "$wp" ] && kill -0 "$wp" 2>/dev/null; then
        echo "RUNNING:PID=$wp"
        exit 0
      fi
    fi
    echo "STOPPED"
    ;;
  set-model-key)
    wsl_runtime="$1"
    wsl_cfg="$2"
    umask 077
    tmpfile="$(mktemp /tmp/happy-win-model-key.XXXXXX.json)"
    trap 'rm -f "$tmpfile"' EXIT
    cat > "$tmpfile"
    chmod 0600 "$tmpfile"
    "$wsl_runtime/node/bin/node" "$wsl_runtime/worker-bootstrap.mjs" set-model-key --config "$wsl_cfg" --key-file "$tmpfile"
    ;;
  provider-cmd)
    subcmd="$1"
    wsl_runtime="$2"
    wsl_cfg="$3"
    ca_path="${4:-}"
    case "$subcmd" in
      save-provider|bind-provider|delete-provider|test-provider) ;;
      *) echo "Unsupported provider-cmd: $subcmd" >&2; exit 2 ;;
    esac
    umask 077
    tmpfile="$(mktemp /tmp/happy-win-provider.XXXXXX.json)"
    trap 'rm -f "$tmpfile"' EXIT
    cat > "$tmpfile"
    chmod 0600 "$tmpfile"
    if [ -n "$ca_path" ]; then
      export NODE_EXTRA_CA_CERTS="$ca_path"
    fi
    "$wsl_runtime/node/bin/node" "$wsl_runtime/worker-bootstrap.mjs" "$subcmd" --config "$wsl_cfg" --payload-file "$tmpfile"
    ;;
  *)
    echo "Unknown wsl-ops command: $cmd" >&2
    exit 2
    ;;
esac

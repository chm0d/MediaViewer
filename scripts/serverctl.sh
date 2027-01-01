#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$ROOT_DIR/.server.pid"
LOG_FILE="$ROOT_DIR/server.log"
HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-3000}"
MEDIA_ROOT="${MEDIA_ROOT:-$HOME}"

usage() {
  echo "Usage: scripts/serverctl.sh {start|stop|restart|status}"
}

pid_alive() {
  local pid="$1"
  [[ -n "$pid" ]] && kill -0 "$pid" > /dev/null 2>&1
}

# After a reboot another program can have the remembered number, so look at what it is.
is_server() {
  local pid="$1" cwd
  pid_alive "$pid" || return 1
  [[ "$(ps -o command= -p "$pid" 2>/dev/null)" =~ node(\ .*)?\ ([^\ ]*/)?server\.js ]] || return 1
  cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
  [[ -z "$cwd" || "$cwd" == "$ROOT_DIR" ]]
}

pid_from_file() {
  if [[ -f "$PID_FILE" ]]; then
    cat "$PID_FILE"
  fi
}

listener_pid() {
  lsof -t -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true
}

is_running() {
  local file_pid
  local port_pid

  file_pid="$(pid_from_file || true)"
  if is_server "$file_pid"; then
    return 0
  fi

  port_pid="$(listener_pid)"
  if [[ -n "$port_pid" ]]; then
    return 0
  fi

  return 1
}

cleanup_stale_pid_file() {
  local file_pid
  file_pid="$(pid_from_file || true)"
  if [[ -n "$file_pid" ]] && ! is_server "$file_pid"; then
    rm -f "$PID_FILE"
  fi
}

kill_pid_gracefully() {
  local pid="$1"
  [[ -z "$pid" ]] && return 0
  if ! pid_alive "$pid"; then
    return 0
  fi

  kill "$pid" >/dev/null 2>&1 || true
  for _ in {1..20}; do
    if pid_alive "$pid"; then
      sleep 0.2
    else
      break
    fi
  done

  if pid_alive "$pid"; then
    kill -9 "$pid" >/dev/null 2>&1 || true
  fi
}

start_server() {
  cleanup_stale_pid_file
  if is_running; then
    local running_pid
    running_pid="$(listener_pid)"
    if [[ -n "$running_pid" ]] && ! is_server "$running_pid"; then
      echo "Port ${PORT} is used by another program (pid $running_pid). Choose another port, for example PORT=3001."
      exit 1
    fi
    if [[ -z "$running_pid" ]]; then
      running_pid="$(pid_from_file || true)"
    fi
    echo "Server already running (pid ${running_pid:-unknown}) on port ${PORT}."
    return 0
  fi

  echo "Starting server on ${HOST}:${PORT} with MEDIA_ROOT=${MEDIA_ROOT}"
  (
    cd "$ROOT_DIR"
    HOST="$HOST" PORT="$PORT" MEDIA_ROOT="$MEDIA_ROOT" node server.js >> "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
  )

  sleep 0.3
  local started_pid
  started_pid="$(listener_pid)"
  if [[ -n "$started_pid" ]]; then
    echo "$started_pid" > "$PID_FILE"
    echo "Server started (pid $started_pid). Logs: $LOG_FILE"
  else
    echo "Server failed to start. Check logs: $LOG_FILE"
    exit 1
  fi
}

stop_server() {
  cleanup_stale_pid_file
  local file_pid
  local port_pid
  file_pid="$(pid_from_file || true)"
  port_pid="$(listener_pid)"

  if [[ -z "$file_pid" && -z "$port_pid" ]]; then
    rm -f "$PID_FILE"
    echo "Server is not running."
    return 0
  fi

  if [[ -n "$file_pid" ]]; then
    echo "Stopping server pid from file: $file_pid"
    kill_pid_gracefully "$file_pid"
  fi

  port_pid="$(listener_pid)"
  if [[ -n "$port_pid" ]] && ! is_server "$port_pid"; then
    echo "Port ${PORT} is used by another program (pid $port_pid); leaving it alone."
    rm -f "$PID_FILE"
    return 0
  fi
  if [[ -n "$port_pid" ]] && [[ "$port_pid" != "$file_pid" ]]; then
    echo "Stopping process listening on port ${PORT}: $port_pid"
    kill_pid_gracefully "$port_pid"
  fi

  rm -f "$PID_FILE"
  port_pid="$(listener_pid)"
  if [[ -n "$port_pid" ]]; then
    echo "Failed to stop listener on port ${PORT} (pid $port_pid)."
    echo "Use: kill -9 $port_pid"
    exit 1
  fi

  echo "Server stopped."
}

status_server() {
  cleanup_stale_pid_file
  local file_pid
  local port_pid
  file_pid="$(pid_from_file || true)"
  port_pid="$(listener_pid)"

  if is_running; then
    if [[ -n "$port_pid" ]]; then
      echo "Server is running (listener pid $port_pid on port ${PORT})."
    else
      echo "Server is running (pid ${file_pid:-unknown})."
    fi
  else
    echo "Server is stopped."
  fi
}

main() {
  if [[ $# -ne 1 ]]; then
    usage
    exit 1
  fi

  case "$1" in
    start)
      start_server
      ;;
    stop)
      stop_server
      ;;
    restart)
      stop_server
      start_server
      ;;
    status)
      status_server
      ;;
    *)
      usage
      exit 1
      ;;
  esac
}

main "$@"

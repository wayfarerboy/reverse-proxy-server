#!/bin/bash
#=============================================================================
# pm2-reboot-setup.sh
#
# One-time, run-it-yourself migration so the pm2 reverse-proxy 'server'
# auto-starts at machine BOOT via a system LaunchDaemon (no GUI login needed).
#
#   bash /Users/alpagan/reverse-proxy-server/scripts/pm2-reboot-setup.sh
#
# WHAT IT DOES (each step is safe to re-run):
#   A) Relocate the LIVE pm2 registration from the old ~/Documents path to
#      the new home-root path (deletes the old registration, starts from the
#      new path, saves dump.pm2).  <<< brief proxy restart (~seconds) >>>
#   B) Reinstall the LaunchDaemon at /Library/LaunchDaemons from the new path
#      and load it. (sudo - prompts for your password)
#   C) Disable the obsolete GUI-only LaunchAgent that only worked on login.
#
# You control when this runs, so run it in a maintenance window (it briefly
# restarts the proxy in step A).
#
# SENSITIVE NOTE: this script touches the live server. It is intentionally
# NOT silent about what it does. Read the output as it runs.
#=============================================================================
set -euo pipefail

H="${HOME:-/Users/alpagan}"
REPO=/Users/alpagan/reverse-proxy-server
PM2="$H/Library/pnpm/bin/pm2"
OLD_AGENT="$H/Library/LaunchAgents/pm2.alpagan.plist"
OLD_AGENT_DISABLED="$OLD_AGENT.disabled"
OLD_GUI_LABEL=com.PM2          # label of the obsolete LaunchAgent
DAEMON_LABEL=com.pm2.alpagan   # label of the new LaunchDaemon
BOOT_LOG_DIR="$H/.pm2/logs"
PORT=443

# --------------------------------------------------------------------------
# Make pm2 runnable regardless of the calling shell: pm2 is a pnpm shim that
# needs a real `node` on PATH. Resolve a working nvm node (first match wins).
# --------------------------------------------------------------------------
NODEBIN=
for d in \
  "$H/.nvm/versions/node/v22.17.1/bin" \
  "$H/.nvm/versions/node/v22.23.2/bin" \
  "$H/.nvm/versions/node/v23.1.0/bin"
do
  if [ -x "$d/node" ]; then NODEBIN=$d; break; fi
done
[ -n "$NODEBIN" ] && PATH="$NODEBIN:$PATH"
export PATH="${PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOME="$H"
export PM2_HOME="$H/.pm2"

log()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32mOK   \033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARN \033[0m %s\n' "$*"; }
step() { printf '\n\033[1;44m[%s]\033[0m %s\n' "$1" "$2"; }

server_listening() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | grep -q node
}

usage() {
  cat <<EOF
Usage: bash $0 [all|A|B|C]
  all  (default)  A + B + C
  A    relocate live pm2 registration to the new path (brief proxy restart)
  B    reinstall + load the boot LaunchDaemon (sudo, prompts password)
  C    disable the obsolete GUI-only LaunchAgent
EOF
}

#=============================================================================
# STEP A - relocate the live pm2 registration
#=============================================================================
do_A() {
  step A "Relocate live pm2 'server' registration to $REPO"
  command -v node >/dev/null || { echo "ERROR: no node found"; exit 1; }
  echo "using node: $(command -v node) ($(node -v))"
  echo "pm2: $("$PM2" -v 2>/dev/null || echo '?')"

  # Sanity: confirm repo actually lives at the new path.
  [ -f "$REPO/server.mjs" ] || { echo "ERROR: $REPO/server.mjs not found (move repo first)."; exit 1; }

  local was_listening=false
  if server_listening; then
    was_listening=true
    echo "server currently listening on :$PORT"
  fi

  local running_pid
  running_pid="$("$PM2" pid server 2>/dev/null || true)"
  if [ -n "$running_pid" ] && [ "$running_pid" -gt 0 ] 2>/dev/null; then
    echo "removing old registration (pid $running_pid) so it is re-created from the new path..."
    "$PM2" delete server
  else
    warn "no running 'server' found to delete"
  fi

  echo "starting 'server' from: $REPO/server.mjs"
  ( cd "$REPO" && "$PM2" start server.mjs --name server )
  "$PM2" save
  ok "dump.pm2 re-saved (now points at $REPO)"

  # Wait for the proxy to come back up on 443 (was the pre-existing state).
  if $was_listening; then
    echo "waiting for proxy to listen on :$PORT..."
    for _ in $(seq 1 20); do
      server_listening && break
      sleep 1
    done
    if server_listening; then
      ok "server online, listening on :$PORT"
      "$PM2" ls
    else
      warn "server not listening yet on :$PORT — check: pm2 ls ; tail -f ~/.pm2/logs/server-error.log"
    fi
  else
    warn "proxy was not listening before; started it — verify: pm2 ls"
  fi
}

#=============================================================================
# STEP B - reinstall + load the system LaunchDaemon (sudo)
#=============================================================================
do_B() {
  step B "Reinstall + load system LaunchDaemon '$DAEMON_LABEL' (from $REPO)"
  local installer="$REPO/scripts/pm2-install-launchdaemon.sh"
  [ -f "$installer" ] || { echo "ERROR: missing $installer"; exit 1; }
  sudo "$installer" || { echo "ERROR: LaunchDaemon install failed."; exit 1; }
  ok "LaunchDaemon installed/loaded"

  echo "--- recent boot log (stdout) ---"
  sleep 1
  if [ -f "$BOOT_LOG_DIR/pm2-boot.out.log" ]; then tail -n 15 "$BOOT_LOG_DIR/pm2-boot.out.log"; else warn "no $BOOT_LOG_DIR/pm2-boot.out.log yet"; fi
  echo "--- recent boot log (stderr, if any) ---"
  [ -f "$BOOT_LOG_DIR/pm2-boot.err.log" ] && tail -n 15 "$BOOT_LOG_DIR/pm2-boot.err.log"
}

#=============================================================================
# STEP C - disable the obsolete GUI-only LaunchAgent
#=============================================================================
do_C() {
  step C "Disable obsolete GUI LaunchAgent (label '$OLD_GUI_LABEL')"
  # Boot it out of the current GUI session (uid 501 = alpagan). Fails cleanly
  # if it isn't loaded (e.g. over SSH with no GUI session), which is fine.
  if launchctl bootout "gui/501/$OLD_GUI_LABEL" 2>/dev/null; then
    ok "booted '$OLD_GUI_LABEL' out of gui/501"
  else
    warn "'$OLD_GUI_LABEL' not loaded in this session (expected over SSH with no GUI login) — continuing"
  fi

  if [ -f "$OLD_AGENT" ]; then
    mv "$OLD_AGENT" "$OLD_AGENT_DISABLED"
    ok "moved obsolete agent to $OLD_AGENT_DISABLED"
  else
    ok "no $OLD_AGENT present (already disabled?)"
  fi
}

#=============================================================================
# Final verification
#=============================================================================
verify() {
  step VERIFY "Boot auto-start setup"
  echo "--- launchd: new LaunchDaemon ---"
  launchctl print "system/$DAEMON_LABEL" 2>/dev/null | grep -E 'state|path|program =' | head -6 \
    || echo "(not loaded — did you run B with sudo?)"
  echo "--- launchd: old GUI LaunchAgent should be gone ---"
  ls -l "$H/Library/LaunchAgents/pm2.alpagan.plist" 2>&1
  echo "--- pm2 ---"
  "$PM2" ls 2>&1 | sed -n '1,20p'
  echo "--- listener on :$PORT ---"
  if server_listening; then ok "node is LISTENING on :$PORT"; else warn "NOT listening on :$PORT"; fi
}

#=============================================================================
MODE="${1:-all}"
case "$MODE" in
  all)  do_A; do_B; do_C; verify ;;
  A|a)  do_A ;;
  B|b)  do_B ;;
  C|c)  do_C ;;
  verify|v) verify ;;
  -h|--help|help) usage ;;
  *) echo "Unknown mode: $MODE"; usage; exit 1 ;;
esac

echo
ok "Done. IMPORTANT: the real proof is the next reboot (no GUI login)."
echo "If you reboot now, then check (over SSH, before any GUI login):"
echo "   pm2 ls   &&   lsof -iTCP:443 -sTCP:LISTEN   &&   tail ~/.pm2/logs/pm2-boot.out.log"

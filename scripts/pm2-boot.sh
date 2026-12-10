#!/bin/bash
# pm2-boot.sh
#
# Bring the pm2 reverse-proxy 'server' up automatically at machine boot.
# Installed as a launchd LaunchDaemon (com.pm2.alpagan) so it runs when the
# Mac boots -- no GUI login required. Runs as user 'alpagan'.
#
# WHY: server.mjs was previously auto-started by a LaunchAgent
# (~/Library/LaunchAgents/pm2.alpagan.plist). LaunchAgents only fire AFTER a
# GUI login into the user's session. On an SSH-only Mac (no GUI login after
# boot) that agent never ran, so the proxy was down after every reboot until
# someone started it by hand. A LaunchDaemon in the system domain runs at boot.
set -euo pipefail

H=/Users/alpagan
REPO=/Users/alpagan/reverse-proxy-server
PM2=/Users/alpagan/Library/pnpm/bin/pm2

export HOME=$H
export PM2_HOME=$H/.pm2

# pm2's pnpm shim needs `node` on PATH. Resolve a working node from known nvm
# installs (first match wins), else fall back to whatever is already on PATH.
NODEBIN=
for d in \
  "$H/.nvm/versions/node/v22.17.1/bin" \
  "$H/.nvm/versions/node/v22.23.2/bin" \
  "$H/.nvm/versions/node/v23.1.0/bin"
do
  if [ -x "$d/node" ]; then NODEBIN=$d; break; fi
done
if [ -n "$NODEBIN" ]; then
  PATH="$NODEBIN:$PATH"
fi
export PATH="${PATH}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

log() { printf '%s\n' "[pm2-boot $(date '+%Y-%m-%d %H:%M:%S %Z')] $*"; }

log "begin (node=$(command -v node))"

# 1) Bring up the pm2 daemon and restore everything saved in dump.pm2
#    (reverse-proxy 'server' + pm2-logrotate module). On a fresh boot the
#    daemon is not running, so resurrect spawns it and restores the apps.
#    Do not abort if it is non-zero (e.g. daemon already up) -- keep going.
"$PM2" resurrect || log "resurrect returned $? (continuing)"

# 2) Belt-and-braces: mirror the manual ritual in case dump.pm2 is missing or
#    stale. This is a no-op when 'server' is already online, so there is never
#    a double restart.
#
#    Port 443 first: port 443 is also owned by the LaunchAgent
#    org.bikeworcester.reverse-proxy (~/Library/LaunchAgents, KeepAlive), which
#    starts before this job on a normal GUI login. Starting 'server' under pm2
#    while that agent already holds 443 crash-looped pm2 (EADDRINUSE, 30+
#    restarts) and left an untracked node process as the real listener. Whoever
#    owns 443 wins; pm2 only takes over when nothing else is serving.
if lsof -nP -iTCP:443 -sTCP:LISTEN >/dev/null 2>&1; then
  log "443 already served (launchd agent) -> not starting server under pm2"
elif ! "$PM2" pid server >/dev/null 2>&1; then
  log "server not running after resurrect -> starting by path"
  ( cd "$REPO" && "$PM2" start server.mjs --name server )
  "$PM2" save
else
  log "server online (pid $("$PM2" pid server))"
fi

log "done"

#!/bin/bash
# pm2-install-launchdaemon.sh
#
# One-time installer for the pm2 boot LaunchDaemon. Requires root.
#
#   sudo /Users/alpagan/reverse-proxy-server/scripts/pm2-install-launchdaemon.sh
#
# What it does:
#   1. Copies scripts/com.pm2.alpagan.plist -> /Library/LaunchDaemons/
#   2. Boots out any previously-loaded instance (ignore errors)
#   3. Bootstraps it into the system domain (this is exactly what launchd does
#      at machine boot, so the same path is exercised immediately)
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run with sudo:"
  echo "  sudo /Users/alpagan/reverse-proxy-server/scripts/pm2-install-launchdaemon.sh"
  exit 1
fi

SRC=/Users/alpagan/reverse-proxy-server/scripts/com.pm2.alpagan.plist
DST=/Library/LaunchDaemons/com.pm2.alpagan.plist
LABEL=com.pm2.alpagan

echo "== [1/3] writing plist =="
[ -f "$SRC" ] || { echo "ERROR: missing $SRC"; exit 1; }
chmod 755 /Users/alpagan/reverse-proxy-server/scripts/pm2-boot.sh
install -m 644 -o root -g wheel "$SRC" "$DST"
echo "installed $DST"

echo "== [2/3] booting out any existing instance (if present) =="
launchctl bootout "system/$LABEL" 2>/dev/null || echo "(nothing to boot out)"

echo "== [3/3] bootstrapping into system domain =="
launchctl bootstrap system "$DST"
launchctl enable "system/$LABEL"
echo "load state:"
launchctl print "system/$LABEL" 2>/dev/null | sed -n '1,15p'
echo
echo "DONE."
echo "Verify after the next reboot:  launchctl print system/com.pm2.alpagan"
echo "Check the boot log:            tail ~/.pm2/logs/pm2-boot.out.log"
echo
echo "NOTE: the old GUI-login LaunchAgent (~/Library/LaunchAgents/pm2.alpagan.plist)"
echo "should be removed so pm2 is not started twice on the rare GUI login."

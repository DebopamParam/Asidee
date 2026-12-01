#!/bin/sh
# Run as root in an Ubuntu sandbox (`asd exec NAME --user root -- sh < install.sh`). Installs a virtual display, VNC
# with a browser viewer, input automation, the openbox desktop pieces theme.sh configures, and Playwright's Chromium,
# because Ubuntu's chromium is a snap and snaps do not run in a container. Tested on Ubuntu 26.04 (arm64) on 2026-11-30.
# Other distros: see the package table in ../desktop.md.
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# Display, viewer and automation.
apt-get install -y -qq --no-install-recommends xvfb x11vnc xdotool openbox novnc websockify imagemagick
# The Mint-like look (182 MB, 86 MB of it the Mint-Y icons).
apt-get install -y -qq --no-install-recommends tint2 jgmenu hsetroot mint-y-icons arc-theme fonts-ubuntu lxterminal \
  pcmanfm gtk2-engines-murrine dbus-x11

# Chromium for arm64 Linux; Chrome for Testing has no linux-arm64 build.
cd /tmp && npx -y playwright@1.49.1 install --with-deps chromium
rm -rf /opt/ms-playwright && cp -r /root/.cache/ms-playwright /opt/ && chmod -R a+rX /opt/ms-playwright
CHROME=$(ls -d /opt/ms-playwright/chromium-*/chrome-linux)/chrome

cat > /usr/share/applications/chromium-pw.desktop <<EOF
[Desktop Entry]
Type=Application
Name=Chromium
Exec=$CHROME --no-first-run --user-data-dir=/home/agent/.config/chromium-pw %U
Icon=chromium
Categories=Network;WebBrowser;
EOF
# The panel's menu button. No Mint logo: a generic icon.
cat > /usr/share/applications/jgmenu-start.desktop <<EOF
[Desktop Entry]
Type=Application
Name=Menu
Exec=jgmenu_run
Icon=applications-other
NoDisplay=true
EOF

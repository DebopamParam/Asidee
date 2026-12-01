#!/bin/sh
# Run as the desktop user. Starts display :1 (1280x800), the openbox session (its autostart runs the wallpaper and
# panel that theme.sh set up) and VNC with the noVNC viewer on the sandbox's loopback port 6080. Then, on the Mac:
#   asd forward add NAME --port 6080 --local-port 16080   and open http://127.0.0.1:16080/vnc.html
# Nothing restarts these after the sandbox stops.
export DISPLAY=:1
nohup Xvfb :1 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
sleep 2
nohup dbus-launch openbox-session >/tmp/openbox.log 2>&1 &
# No password: it listens on the sandbox's loopback only, but a forward makes it reachable by anything on the Mac.
nohup x11vnc -display :1 -localhost -forever -shared -nopw -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
nohup websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
sleep 2
echo "desktop on DISPLAY=:1, viewer on 127.0.0.1:6080"

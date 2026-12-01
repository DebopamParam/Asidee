# A desktop in a sandbox, for computer-use agents

Spike, not a feature. The question: can a sandbox give an agent its own small graphical desktop that the agent drives
with mouse, keyboard and screenshots, and that a person can watch? Tested by hand on 2026-11-30 in the sandbox
`gui-test` (template `agent`, Ubuntu 26.04 arm64, 2 CPUs, 4 GB, OrbStack with gVisor) on an Apple-silicon Mac. Nothing
here is wired into `asd` yet.

## Result

Yes, with the current engine and no change to the sandbox's checks:

- **Display.** Xvfb at 1280×800 with the openbox window manager runs under gVisor.
- **Agent control.** `xdotool` typed into a terminal window, pressed keys, moved and clicked the mouse; ImageMagick's
  `import -window root` took full-screen screenshots ([plain](../images/desktop-plain.png)).
- **Browser.** A visible Playwright Chromium opened, took a URL typed with `xdotool` and loaded it
  ([screenshot](../images/desktop-chromium.png)). Chrome's own sandbox worked; `--no-sandbox` was not needed.
- **Watching.** x11vnc on the sandbox's loopback, noVNC through websockify on port 6080, and
  `asd forward add gui-test --port 6080 --local-port 16080`; `http://127.0.0.1:16080/vnc.html` answered 200 and showed
  the desktop.
- **A nicer look, still light.** A Mint-like desktop on the same openbox: tint2 bottom panel (menu button, launchers,
  task list, clock), jgmenu start menu, Arc GTK theme, Mint-Y icons, Mint-coloured window borders and a gradient
  wallpaper ([screenshot](../images/desktop-mint.png)). No Cinnamon, no Mint logo.

## Measurements

| What | Value |
|---|---|
| Resident memory, desktop only (Xvfb, openbox, x11vnc, websockify) | about 170 MB |
| Chromium with one page | about 1 GB more (sum of RSS over-counts shared pages) |
| Disk added by the Mint-like look | 182 MB, of which Mint-Y icons 86 MB (all colours and sizes) |
| Playwright Chromium download | 103 MiB (plus its headless shell, which is not needed) |

A 4 GB sandbox is enough for the desktop and one browser.

## Recipe

The scripts in [desktop/](desktop/) are exactly what was run, tidied into files:

```sh
asd create gui-test --cpus 2 --memory 4
asd exec gui-test --user root -- sh < docs/design/desktop/install.sh   # packages + Chromium (as root)
asd exec gui-test --stdin -- sh < docs/design/desktop/theme.sh         # the Mint-like look (as the user)
asd exec gui-test --stdin -- sh < docs/design/desktop/start.sh         # display, session, VNC, viewer
asd forward add gui-test --port 6080 --local-port 16080                # then open http://127.0.0.1:16080/vnc.html
```

`install.sh` was run as separate commands during the spike, not as one file; run it once before relying on it.

An agent inside the sandbox then works the desktop like this:

```sh
export DISPLAY=:1
xdotool search --class lxterminal windowactivate --sync type --delay 30 "echo hello"; xdotool key Return
xdotool mousemove 640 400 click 1
import -window root /tmp/screen.png        # look at it, decide, act again
```

## Things that went wrong, so they are not repeated

- `apt-get` as the `agent` user fails and `sudo -n` asks for a password; use `asd exec NAME --user root`.
- `pkill -f PATTERN` inside `asd exec ... sh -c '...'` kills that same shell when its own command line contains the
  pattern. Use `pkill -x NAME`.
- Ubuntu's `chromium` and `firefox` are snap stubs and do not run in a container. Chrome for Testing has no
  linux-arm64 build. Playwright's Chromium (`npx playwright install --with-deps chromium`) does.
- `xdotool search` before a window exists prints `XGetWindowProperty[_NET_WM_DESKTOP] failed`; wait for the window.
- `asd exec --stream -- cat FILE > local` returns binary files intact; a zip piped through plain `exec` output was
  corrupted.
- Chromium logs harmless errors in gVisor: no `/proc/sys/fs/inotify/max_user_watches`, no system D-Bus. It shows a
  "Google API keys are missing" bar.

## Other images

The desktop is packages plus configuration, so it can go on top of most images that have a package manager. Package
availability for arm64 was checked with `docker run --platform linux/arm64` on 2026-11-30; only Ubuntu was installed
and run.

| Image | Available | Missing, and the stand-in |
|---|---|---|
| Ubuntu 26.04 | everything (tested) | `chromium` is a snap: use Playwright's |
| Debian 13 | every package, including a real `chromium` (156) and `mint-y-icons` | nothing |
| Fedora 43 | Xvfb, x11vnc, xdotool, openbox, jgmenu, hsetroot, noVNC, websockify, `chromium` (158), Arc, Mint-Y, lxterminal, pcmanfm | `tint2`: `lxpanel`, `xfce4-panel` or `polybar` |
| Alpine 3.22 | Xvfb, x11vnc, xdotool, openbox, tint2, jgmenu, noVNC with `websockify`, `chromium` (142), lxterminal, pcmanfm, `feh`, Papirus | `hsetroot`: `feh`; Arc and Mint-Y: GitHub releases or Papirus; musl, so Playwright's Chromium will not run |
| Arch | — | the official image is amd64 only |

Images without a package manager (distroless, `scratch`, busybox) cannot take it. Whether `asd create --image` accepts
Fedora or Alpine (an `agent` user, tools Asidee expects) was not checked.

## Limits

- Linux desktop only, arm64 on a Mac: amd64-only apps do not run. A macOS desktop needs a macOS VM (see the Tart
  section below); Asidee does not make those.
- No GPU: software rendering. Fine for browsing and ordinary apps, slow for heavy graphics.
- Nothing restarts the desktop after the sandbox stops.
- VNC has no password. It listens on the sandbox's loopback only, but a forward lets any process on the Mac connect,
  and on OrbStack whatever the engine relays to its loopback.
- The sandbox's internet access is open, as for every sandbox.

## Proposed shape (not decided)

1. A `desktop` template from `asd template prepare desktop --script` built on the scripts above, with the icon set
   trimmed to one colour and the sizes used (estimated 20 to 30 MB instead of 86 MB).
2. An extension or command that starts the desktop, adds the viewer forward and writes a short guide for agents in
   the sandbox (`DISPLAY=:1`, `xdotool`, screenshots).
3. A check that proves it, in Asidee's style: start the display, take a screenshot, fail loudly otherwise.
4. Per-distro install (apt, dnf, apk) with the stand-ins in the table, if images other than Ubuntu matter.

Open: a VNC password or a per-forward token; whether to keep the desktop running across stops; whether the agent
runs inside the sandbox or drives it from outside through `asd exec`.

## Tart macOS VM reached from a sandbox, and macOS Local Network privacy

Found on 2026-12-02 while giving the sandbox `agent-relay` SSH to the Tart macOS VM `app-test` (192.168.64.2). The
link `asd link add agent-relay mac-vm --address 192.168.64.2 --port 22` had worked before the Mac restarted on
2026-11-29. After the restart it failed with `connect ECONNREFUSED 192.168.64.2:22` while `nc` from a shell connected.

- **Cause.** macOS Local Network privacy. The daemon started after the restart (parent launchd; what started it is
  unknown) does not have the permission, so it cannot dial 192.168.64.x. Bun reports the block as `ECONNREFUSED`; a C
  program reports `No route to host`, which is the clearer sign.
- **Proof.** The same compiled Bun program connected from a T3 shell and got `ECONNREFUSED` from
  `launchctl submit`. Apple binaries (`nc`, `curl`) connected from `launchctl submit`; the privacy check does not
  apply to them. A compiled Bun program under `launchctl submit` did reach the Mac's own bridge address 192.168.64.1.
- **Workaround in place.** [forward.ts](desktop/forward.ts), compiled with `bun build --compile` and started with
  `nohup` from a T3 shell (which has the permission), relays 192.168.64.1:2222 to 192.168.64.2:22. The link is
  `agent-relay -> mac-vm:2222 (192.168.64.1:2222)`, and agent-relay's `~/.ssh/config` has `Port 2222` for `mac-vm`.
  It does not survive a Mac restart or a new VM address.
- **Likely real fix.** Start the daemon from an app that has Local Network permission (restarting it probably stops
  running sandboxes, so not done yet), then return to the direct link. In Asidee: when an `--address` link's probe
  fails on macOS, say that Local Network privacy may be the cause instead of reporting the refusal as the VM's.
- **Running the VM with its window:** `tart run app-test` (the window is the default; `--no-graphics` turns it off,
  `--vnc` uses Screen Sharing). It must run from a shell on the Mac's own session.

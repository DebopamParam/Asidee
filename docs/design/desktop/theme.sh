#!/bin/sh
# Run as the desktop user after install.sh. A Mint-like look on openbox: Arc GTK theme, Mint-Y icons, a dark bottom
# panel, a start menu and a wallpaper. Tested on Ubuntu 26.04 (arm64) in a gVisor sandbox on 2026-11-30.
set -e
C=$HOME/.config
mkdir -p $C/gtk-3.0 $C/tint2 $C/jgmenu $C/openbox $HOME/.themes/Mint-ob/openbox-3 $HOME/.local/share/backgrounds

cat > $C/gtk-3.0/settings.ini <<'EOF'
[Settings]
gtk-theme-name=Arc
gtk-icon-theme-name=Mint-Y
gtk-font-name=Ubuntu 10
gtk-cursor-theme-name=Adwaita
EOF
cat > $HOME/.gtkrc-2.0 <<'EOF'
gtk-theme-name="Arc"
gtk-icon-theme-name="Mint-Y"
gtk-font-name="Ubuntu 10"
EOF

# Openbox window borders in Mint-Y's light grey, with a green accent on the focused title.
cat > $HOME/.themes/Mint-ob/openbox-3/themerc <<'EOF'
border.width: 1
padding.width: 6
padding.height: 4
window.handle.width: 0
window.client.padding.width: 0
window.client.padding.height: 0
window.active.border.color: #c9c9c9
window.inactive.border.color: #d8d8d8
window.active.title.bg: flat solid
window.active.title.bg.color: #ebebeb
window.inactive.title.bg: flat solid
window.inactive.title.bg.color: #f2f2f2
window.active.label.bg: parentrelative
window.inactive.label.bg: parentrelative
window.active.label.text.color: #303030
window.inactive.label.text.color: #9a9a9a
window.label.text.justify: center
window.active.button.unpressed.bg: parentrelative
window.active.button.unpressed.image.color: #505050
window.active.button.hover.bg: flat solid
window.active.button.hover.bg.color: #d4d4d4
window.active.button.hover.image.color: #303030
window.active.button.pressed.bg: flat solid
window.active.button.pressed.bg.color: #8fa876
window.active.button.pressed.image.color: #ffffff
window.inactive.button.unpressed.bg: parentrelative
window.inactive.button.unpressed.image.color: #a8a8a8
window.active.handle.bg: flat solid
window.active.handle.bg.color: #ebebeb
window.inactive.handle.bg: flat solid
window.inactive.handle.bg.color: #f2f2f2
window.active.grip.bg: flat solid
window.active.grip.bg.color: #ebebeb
window.inactive.grip.bg: flat solid
window.inactive.grip.bg.color: #f2f2f2
menu.border.color: #c9c9c9
menu.items.bg: flat solid
menu.items.bg.color: #ffffff
menu.items.text.color: #303030
menu.items.active.bg: flat solid
menu.items.active.bg.color: #8fa876
menu.items.active.text.color: #ffffff
menu.title.bg: flat solid
menu.title.bg.color: #ebebeb
menu.title.text.color: #303030
osd.bg: flat solid
osd.bg.color: #ebebeb
osd.label.text.color: #303030
EOF

cp /etc/xdg/openbox/rc.xml $C/openbox/rc.xml
sed -i 's|<name>Clearlooks</name>|<name>Mint-ob</name>|' $C/openbox/rc.xml
sed -i '0,/<font place="ActiveWindow">/{n;s|<name>.*</name>|<name>Ubuntu</name>|}' $C/openbox/rc.xml
sed -i 's|<weight>bold</weight>|<weight>Bold</weight>|' $C/openbox/rc.xml

# Bottom panel: menu button, launchers, open windows, tray, clock.
cat > $C/tint2/tint2rc <<'EOF'
rounded = 0
border_width = 0
background_color = #2b2b2b 96
border_color = #000000 0

rounded = 4
border_width = 0
background_color = #ffffff 12
border_color = #000000 0

rounded = 4
border_width = 0
background_color = #8fa876 45
border_color = #8fa876 100

panel_items = LTSC
panel_monitor = all
panel_position = bottom center horizontal
panel_size = 100% 40
panel_margin = 0 0
panel_padding = 6 4 6
panel_background_id = 1
panel_layer = top
wm_menu = 1
autohide = 0
strut_policy = follow_size

launcher_padding = 4 4 6
launcher_background_id = 0
launcher_icon_size = 24
launcher_icon_theme = Mint-Y
launcher_item_app = /usr/share/applications/jgmenu-start.desktop
launcher_item_app = /usr/share/applications/lxterminal.desktop
launcher_item_app = /usr/share/applications/pcmanfm.desktop
launcher_item_app = /usr/share/applications/chromium-pw.desktop

taskbar_mode = single_desktop
taskbar_padding = 4 0 4
taskbar_background_id = 0
task_icon = 1
task_text = 1
task_centered = 0
task_maximum_size = 220 32
task_padding = 6 4 6
task_font = Ubuntu 10
task_font_color = #dddddd 100
task_active_font_color = #ffffff 100
task_background_id = 0
task_active_background_id = 3
task_urgent_background_id = 2
mouse_left = toggle_iconify
mouse_middle = close

systray_padding = 4 0 6
systray_background_id = 0
systray_icon_size = 20

time1_format = %H:%M
time2_format = %a %d %b
time1_font = Ubuntu Bold 10
time2_font = Ubuntu 8
clock_font_color = #eeeeee 100
clock_padding = 10 0
clock_background_id = 0
EOF

cat > $C/jgmenu/jgmenurc <<'EOF'
csv_cmd = apps
tint2_look = 1
position_mode = ipc
menu_width = 260
menu_padding_top = 8
menu_radius = 6
menu_border = 1
font = Ubuntu 10
icon_theme = Mint-Y
icon_size = 22
item_height = 30
color_menu_bg = #2b2b2b 98
color_menu_border = #444444 100
color_norm_fg = #eeeeee 100
color_sel_bg = #8fa876 100
color_sel_fg = #ffffff 100
color_sep_fg = #555555 100
EOF

# Mint-style wallpaper: dark green-grey gradient with a soft light spot.
convert -size 1280x800 radial-gradient:'#5f7b52'-'#1f2a1c' $HOME/.local/share/backgrounds/mint.png

cat > $C/openbox/autostart <<'EOF'
hsetroot -fill $HOME/.local/share/backgrounds/mint.png &
tint2 &
EOF

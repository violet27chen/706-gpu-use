#!/bin/sh
# 706 工坊桌面镜像构建期配置：与平台初始化脚本里的 configure_desktop 保持一致
set -e

# 容器内没有 systemd-logind / UPower：去掉会退出或崩溃的会话组件与自启项
mkdir -p /root/.config/autostart
for f in org.gnome.SettingsDaemon.Power.desktop org.gnome.SettingsDaemon.UsbProtection.desktop org.gnome.SettingsDaemon.Wwan.desktop; do
  if [ -f "/etc/xdg/autostart/$f" ]; then
    printf '[Desktop Entry]\nType=Application\nName=%s\nHidden=true\n' "$f" > "/root/.config/autostart/$f"
  fi
done
for sess in /usr/share/gnome-session/sessions/*.session; do
  [ -f "$sess" ] || continue
  sed -i -e 's/org.gnome.SettingsDaemon.Power;//g' -e 's/org.gnome.SettingsDaemon.UsbProtection;//g' "$sess" 2>/dev/null || true
done

BG=""
for cand in /usr/share/backgrounds/warty-final-ubuntu.png /usr/share/backgrounds/*ubuntu*.png /usr/share/backgrounds/*.jpg; do
  if [ -f "$cand" ]; then BG="$cand"; break; fi
done
MONO_FONT="DejaVu Sans Mono 11"
if command -v fc-list >/dev/null 2>&1; then
  if fc-list 2>/dev/null | grep -qi "Ubuntu Sans Mono"; then MONO_FONT="Ubuntu Sans Mono 11"
  elif fc-list 2>/dev/null | grep -qi "Ubuntu Mono"; then MONO_FONT="Ubuntu Mono 12"; fi
fi
mkdir -p /usr/share/glib-2.0/schemas
{
  printf '[org.gnome.desktop.session]\nidle-delay=uint32 0\n\n'
  printf '[org.gnome.desktop.screensaver]\nlock-enabled=false\nidle-activation-enabled=false\n\n'
  if [ -n "$BG" ]; then
    # GNOME 42（Ubuntu 22.04）没有 picture-uri-dark 键，按 schema 是否存在决定
    if grep -rqs 'picture-uri-dark' /usr/share/glib-2.0/schemas/*.xml 2>/dev/null; then
      printf "[org.gnome.desktop.background]\npicture-uri='file://%s'\npicture-uri-dark='file://%s'\n\n" "$BG" "$BG"
    else
      printf "[org.gnome.desktop.background]\npicture-uri='file://%s'\n\n" "$BG"
    fi
  fi
  printf "[org.gnome.desktop.interface]\ngtk-theme='Yaru'\nicon-theme='Yaru'\ncursor-theme='Yaru'\nenable-hot-corners=false\nmonospace-font-name='%s'\n\n" "$MONO_FONT"
  printf "[org.gnome.shell]\nfavorite-apps=['org.gnome.Nautilus.desktop', 'org.gnome.Terminal.desktop', 'org.gnome.TextEditor.desktop', 'org.gnome.Settings.desktop']\n"
} > /usr/share/glib-2.0/schemas/90_706-desktop.gschema.override

if command -v xdg-user-dirs-update >/dev/null 2>&1; then
  xdg-user-dirs-update --force >/dev/null 2>&1 || true
fi
echo gnome > /etc/706-desktop

#!/bin/sh
# Compile schemas/translations and install Dash Wave via symlink into GNOME Shell extensions.
set -e

UUID="dash-wave@mcast.gnomext.com"
SRC=$(cd "$(dirname "$0")" && pwd)
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

echo "Compiling GSettings schemas..."
glib-compile-schemas "$SRC/schemas"

if command -v msgfmt >/dev/null 2>&1 && [ -d "$SRC/po" ]; then
    echo "Compiling translations..."
    for po in "$SRC"/po/*.po; do
        [ -f "$po" ] || continue
        lang=$(basename "$po" .po)
        mkdir -p "$SRC/locale/$lang/LC_MESSAGES"
        msgfmt "$po" -o "$SRC/locale/$lang/LC_MESSAGES/dash-wave.mo"
    done
fi

mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
ln -s "$SRC" "$DEST"

echo "Installed Dash Wave -> $DEST"
echo "On Wayland: log out and log back in (or test with dbus-run-session gnome-shell --devkit), then run:"
echo "  gnome-extensions enable $UUID"

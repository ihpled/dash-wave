# Dash Wave

Companion GNOME Shell extension for **Dash to Dock** and **Ubuntu Dock** that adds smooth, GPU-accelerated macOS-style hover wave magnification — without modifying or forking Dash to Dock.

![Dash Wave magnification preview](assets/screenshot.jpg)

## Features

- **Zero-fork companion architecture**: Automatically discovers Dash to Dock (`dash-to-dock@micxgx.gmail.com`) or Ubuntu Dock (`ubuntu-dock@ubuntu.com`), handles runtime enable/disable, multi-monitor setups, and dock rebuilds.
- **Smooth GPU wave magnification**: Uses VSync-locked `Clutter.Timeline` transforms (`scale`, `translation`, `pivot_point`) with zero layout thrashing and zero CPU overhead when idle.
- **Exact neighbor push & monitor-edge clamping**: Magnified icons push neighboring icons apart while preserving exact rest gaps and never spilling off-screen.
- **All 4 screen edges**: Supports Bottom, Top, Left, and Right dock placements, floating and extended panel modes, autohide/intellihide, and GNOME Overview.
- **Crisp high-resolution icons**: Requests `St.Icon` textures at peak magnified resolution while keeping rest allocations unchanged so zoomed icons stay razor sharp.
- **Floating pill expansion & aligned tooltips**: Smoothly stretches the floating dock background pill and keeps hover labels dead-center above/beside magnified icons.
- **macOS launch bounce**: Bounces closed app icons while launching (repeating smoothly while `STARTING` and landing cleanly, skipping already-running apps) with configurable bounce duration.
- **Libadwaita Preferences with Live Preview**: Interactive Cairo preview dock powered by the exact same math engine (`lib/waveMath.js`), plus quick presets (`Subtle`, `macOS Classic`, `Dramatic`) and full Italian localization.

## Compatibility

- GNOME Shell 46, 47, 48, 49, 50, 51
- Dash to Dock (`dash-to-dock@micxgx.gmail.com`) or Ubuntu Dock (`ubuntu-dock@ubuntu.com`)

## Installation

```sh
chmod +x install.sh
./install.sh
```

Then log out and back in on Wayland (or test inside `dbus-run-session gnome-shell --devkit`), and enable the extension:

```sh
gnome-extensions enable dash-wave@mcast.gnomext.com
```

Open preferences with:

```sh
gnome-extensions prefs dash-wave@mcast.gnomext.com
```

## Packaging for extensions.gnome.org

```sh
gnome-extensions pack \
  --schema=schemas/org.gnome.shell.extensions.dash-wave.gschema.xml \
  --extra-source=lib \
  --extra-source=LICENSE \
  --podir=po \
  --force
```

This creates `dash-wave@mcast.gnomext.com.shell-extension.zip` ready for upload to [extensions.gnome.org](https://extensions.gnome.org/).

## Testing

Run the wave math unit test suite:

```sh
gjs -m tests/testWaveMath.js
```

## License

[GPL-3.0-or-later](LICENSE)

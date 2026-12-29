// SPDX-License-Identifier: GPL-3.0-or-later
// GTK4 / Libadwaita Preferences for Dash Wave.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    CURVE_TYPES,
    WAVE_PRESETS,
    computeBounceOffset,
    computeWaveLayout,
    smoothStep,
} from './lib/waveMath.js';

const CURVE_OPTIONS = [
    {id: CURVE_TYPES.COSINE, label: () => _('Raised Cosine (macOS Classic)')},
    {id: CURVE_TYPES.GAUSSIAN, label: () => _('Gaussian Bell')},
    {id: CURVE_TYPES.QUADRATIC, label: () => _('Smoothstep Focus')},
];

const PREVIEW_ICONS = [
    {color: [0.22, 0.56, 0.96], running: true, kind: 'app'},
    {color: [0.95, 0.45, 0.24], running: true, kind: 'app'},
    {color: [0.20, 0.78, 0.52], running: false, kind: 'app'},
    {color: [0.64, 0.36, 0.92], running: true, kind: 'app'},
    {color: [0.94, 0.72, 0.16], running: false, kind: 'app'},
    {color: [0.92, 0.28, 0.48], running: false, kind: 'app'},
    {color: null, running: false, kind: 'separator'},
    {color: [0.55, 0.58, 0.64], running: false, kind: 'show-apps'},
];

const DEFAULT_BOUNCE_DURATION_MS = 620;
const BOUNCE_PEAK_PX = 15;

function esc(text) {
    return GLib.markup_escape_text(String(text ?? ''), -1);
}

/**
 * Draw a rounded rectangle path in Cairo.
 *
 * @param {object} cr
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
function roundedRect(cr, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * Detect whether Dash to Dock or Ubuntu Dock is currently enabled in GNOME Shell.
 *
 * @returns {{found: boolean, label: string}}
 */
function detectCompanionDock() {
    try {
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        const schema = schemaSource?.lookup('org.gnome.shell', true);
        if (schema) {
            const shellSettings = new Gio.Settings({settings_schema: schema});
            const enabled = shellSettings.get_strv('enabled-extensions');
            if (enabled.includes('dash-to-dock@micxgx.gmail.com'))
                return {found: true, label: _('Dash to Dock detected and enabled')};
            if (enabled.includes('ubuntu-dock@ubuntu.com'))
                return {found: true, label: _('Ubuntu Dock detected and enabled')};
        }
    } catch (_e) {
        // Fallback when org.gnome.shell schema isn't readable.
    }
    return {found: false, label: _('Dash to Dock not detected')};
}

/**
 * Build a live interactive Gtk.DrawingArea preview powered by lib/waveMath.js.
 *
 * @param {Gio.Settings} settings
 * @returns {Gtk.Widget}
 */
function createLivePreview(settings) {
    const area = new Gtk.DrawingArea({
        content_height: 146,
        hexpand: true,
        margin_top: 8,
        margin_bottom: 8,
        margin_start: 10,
        margin_end: 10,
    });

    const state = {
        hovering: false,
        targetIntensity: 0,
        currentIntensity: 0,
        targetPointer: 0,
        currentPointer: 0,
        hasPointer: false,
        lastTimeMs: 0,
        bounces: new Map(),
        lastRestCenters: [],
    };

    const readConfig = () => ({
        enabled: settings.get_boolean('enabled'),
        maxScale: settings.get_double('max-scale'),
        waveRadius: settings.get_double('wave-radius'),
        curveType: settings.get_string('curve-type'),
        spacingFactor: settings.get_double('spacing-factor'),
        liftAmount: settings.get_int('lift-amount'),
        animationSpeed: settings.get_double('animation-speed'),
        expandBackground: settings.get_boolean('expand-background'),
        magnifyShowApps: settings.get_boolean('magnify-show-apps'),
        clickBounce: settings.get_boolean('click-bounce'),
        bounceDuration: settings.get_int('bounce-duration'),
    });

    let cfg = readConfig();
    let tickId = 0;

    const ensureTickRunning = () => {
        if (tickId)
            return;
        state.lastTimeMs = GLib.get_monotonic_time() / 1000;
        tickId = area.add_tick_callback(() => {
            const nowMs = GLib.get_monotonic_time() / 1000;
            const dtMs = state.lastTimeMs > 0 ? nowMs - state.lastTimeMs : 16.6667;
            state.lastTimeMs = nowMs;

            const target = cfg.enabled && state.hovering ? 1 : 0;
            const speed = cfg.animationSpeed;
            const pointerSpeed = Math.min(0.85, speed * 2.1);

            const prevI = state.currentIntensity;
            const prevP = state.currentPointer;

            state.currentIntensity = smoothStep(state.currentIntensity, target, speed, dtMs);
            state.currentPointer = smoothStep(state.currentPointer, state.targetPointer, pointerSpeed, dtMs);

            if (target === 0 && state.currentIntensity < 0.001) {
                state.currentIntensity = 0;
                state.hasPointer = false;
            }

            const bounceDurationMs = cfg.bounceDuration || DEFAULT_BOUNCE_DURATION_MS;
            for (const [idx, startMs] of state.bounces) {
                if (nowMs - startMs >= bounceDurationMs)
                    state.bounces.delete(idx);
            }

            if (
                Math.abs(state.currentIntensity - prevI) > 1e-4 ||
                Math.abs(state.currentPointer - prevP) > 0.05 ||
                state.bounces.size > 0
            ) {
                area.queue_draw();
            }

            if (target === 0 && state.currentIntensity === 0 && state.bounces.size === 0) {
                tickId = 0;
                area.queue_draw();
                return GLib.SOURCE_REMOVE;
            }

            return GLib.SOURCE_CONTINUE;
        });
    };

    const motion = new Gtk.EventControllerMotion();
    motion.connect('enter', (_ctrl, x) => {
        state.hovering = true;
        if (state.currentIntensity < 0.02 || !state.hasPointer) {
            state.currentPointer = x;
            state.hasPointer = true;
        }
        state.targetPointer = x;
        state.targetIntensity = 1;
        ensureTickRunning();
        area.queue_draw();
    });
    motion.connect('motion', (_ctrl, x) => {
        state.hovering = true;
        state.targetPointer = x;
        state.targetIntensity = 1;
        ensureTickRunning();
    });
    motion.connect('leave', () => {
        state.hovering = false;
        state.targetIntensity = 0;
        if (state.currentIntensity > 0 || state.bounces.size > 0)
            ensureTickRunning();
    });
    area.add_controller(motion);

    const click = new Gtk.GestureClick();
    click.connect('pressed', (_gesture, _nPress, x) => {
        if (!cfg.enabled || !cfg.clickBounce || state.lastRestCenters.length === 0)
            return;
        let closestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < state.lastRestCenters.length; i++) {
            const spec = PREVIEW_ICONS[i];
            if (spec.kind !== 'app' || spec.running)
                continue;
            const d = Math.abs(state.lastRestCenters[i] - x);
            if (d < bestDist && d < 36) {
                bestDist = d;
                closestIdx = i;
            }
        }
        if (closestIdx >= 0) {
            state.bounces.set(closestIdx, GLib.get_monotonic_time() / 1000);
            ensureTickRunning();
            area.queue_draw();
        }
    });
    area.add_controller(click);

    const changedId = settings.connect('changed', () => {
        cfg = readConfig();
        if (state.hovering || state.currentIntensity > 0 || state.bounces.size > 0)
            ensureTickRunning();
        area.queue_draw();
    });
    area.connect('destroy', () => {
        settings.disconnect(changedId);
        if (tickId) {
            area.remove_tick_callback(tickId);
            tickId = 0;
        }
    });

    area.set_draw_func((_area, cr, width, height) => {
        const nowMs = GLib.get_monotonic_time() / 1000;

        // Subtle wallpaper-like backdrop inside preview card
        roundedRect(cr, 0, 0, width, height, 14);
        cr.setSourceRGBA(0.11, 0.14, 0.21, 0.92);
        cr.fill();

        const baseSize = 34;
        const gap = 8;
        const sepWidth = 4;
        const dockPadX = 14;
        const dockHeight = 52;
        const dockBottom = height - 10;
        const dockTop = dockBottom - dockHeight;

        const itemSizes = PREVIEW_ICONS.map(it => (it.kind === 'separator' ? sepWidth : baseSize));
        const totalContentW =
            itemSizes.reduce((sum, s) => sum + s, 0) + gap * (PREVIEW_ICONS.length - 1);
        const startX = (width - totalContentW) * 0.5;

        const mathItems = [];
        let cursorX = startX;
        for (let i = 0; i < PREVIEW_ICONS.length; i++) {
            const spec = PREVIEW_ICONS[i];
            const sz = itemSizes[i];
            mathItems.push({
                center: cursorX + sz * 0.5,
                size: sz,
                scalable:
                    spec.kind === 'app' ||
                    (spec.kind === 'show-apps' && cfg.magnifyShowApps),
            });
            cursorX += sz + gap;
        }

        const pillBaseW = totalContentW + dockPadX * 2;
        const pillBaseX = (width - pillBaseW) * 0.5;
        const availMargin = Math.max(0, pillBaseX - 8);

        const layout = computeWaveLayout(mathItems, {
            pointerPos: state.currentPointer,
            intensity: cfg.enabled ? state.currentIntensity : 0,
            maxScale: cfg.maxScale,
            waveRadius: cfg.waveRadius,
            referenceIconSize: baseSize + gap,
            curveType: cfg.curveType,
            spacingFactor: cfg.spacingFactor,
            liftAmount: cfg.liftAmount,
            maxExpansionLeft: availMargin,
            maxExpansionRight: availMargin,
        });

        // Draw floating dock pill background
        const bgExpand = cfg.expandBackground ? layout.totalExpansion : 0;
        const bgShift = cfg.expandBackground ? layout.backgroundShift : 0;
        const pillW = pillBaseW + bgExpand;
        const pillX = (width - pillW) * 0.5 + bgShift;

        roundedRect(cr, pillX, dockTop, pillW, dockHeight, 16);
        cr.setSourceRGBA(1, 1, 1, 0.14);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.setLineWidth(1);
        cr.stroke();

        // Draw dock items anchored at bottom edge of dock
        const anchorY = dockBottom - 9;
        state.lastRestCenters = [];

        for (let i = 0; i < PREVIEW_ICONS.length; i++) {
            const spec = PREVIEW_ICONS[i];
            const tr = layout.transforms[i];
            const cx = mathItems[i].center + tr.axisTranslation;
            state.lastRestCenters.push(cx);

            let bounce = 0;
            if (cfg.clickBounce && state.bounces.has(i)) {
                bounce = computeBounceOffset(
                    nowMs - state.bounces.get(i),
                    cfg.bounceDuration || DEFAULT_BOUNCE_DURATION_MS,
                    BOUNCE_PEAK_PX
                );
            }

            if (spec.kind === 'separator') {
                cr.setSourceRGBA(1, 1, 1, 0.25);
                cr.rectangle(cx - 0.5, dockTop + 10, 1, dockHeight - 20);
                cr.fill();
                continue;
            }

            const drawSize = baseSize * tr.scale;
            const x = cx - drawSize * 0.5;
            const y = anchorY - drawSize - tr.lift - bounce;

            // Soft drop shadow
            roundedRect(cr, x + 1, y + 3, drawSize, drawSize, drawSize * 0.26);
            cr.setSourceRGBA(0, 0, 0, 0.28);
            cr.fill();

            // App tile
            const [r, g, b] = spec.color;
            roundedRect(cr, x, y, drawSize, drawSize, drawSize * 0.26);
            cr.setSourceRGBA(r, g, b, 0.96);
            cr.fill();

            // Top glossy highlight
            roundedRect(cr, x + 1, y + 1, drawSize - 2, drawSize * 0.45, drawSize * 0.22);
            cr.setSourceRGBA(1, 1, 1, 0.16);
            cr.fill();

            if (spec.kind === 'show-apps') {
                // 3x3 app grid dots
                const dotR = Math.max(1.5, drawSize * 0.065);
                const step = drawSize * 0.22;
                cr.setSourceRGBA(1, 1, 1, 0.9);
                for (let row = -1; row <= 1; row++) {
                    for (let col = -1; col <= 1; col++) {
                        cr.arc(cx + col * step, y + drawSize * 0.5 + row * step, dotR, 0, Math.PI * 2);
                        cr.fill();
                    }
                }
            }

            // Running indicator dot
            if (spec.running) {
                cr.setSourceRGBA(1, 1, 1, 0.9);
                cr.arc(cx, dockBottom - 4.5, 2.1, 0, Math.PI * 2);
                cr.fill();
            }
        }
    });

    return area;
}

/**
 * Helper to build a sleek Adw.ActionRow with a horizontal Gtk.Scale and live value label.
 *
 * @param {object} opts
 * @returns {Adw.ActionRow}
 */
function createSliderRow({
    settings,
    key,
    title,
    subtitle,
    min,
    max,
    step,
    digits = 2,
    isInt = false,
    formatValue,
}) {
    const row = new Adw.ActionRow({title, subtitle});

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 10,
        valign: Gtk.Align.CENTER,
    });

    const adjustment = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 5,
        value: isInt ? settings.get_int(key) : settings.get_double(key),
    });

    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment,
        digits,
        draw_value: false,
        width_request: 170,
        valign: Gtk.Align.CENTER,
    });

    const valueLabel = new Gtk.Label({
        width_chars: 7,
        xalign: 1,
        css_classes: ['numeric', 'dim-label'],
    });

    const updateLabel = val => {
        valueLabel.set_text(formatValue ? formatValue(val) : String(val));
    };
    updateLabel(adjustment.value);

    let syncingFromSettings = false;

    scale.connect('value-changed', () => {
        const val = isInt ? Math.round(adjustment.value) : Number(adjustment.value.toFixed(digits));
        updateLabel(val);
        if (syncingFromSettings)
            return;
        if (isInt) {
            if (settings.get_int(key) !== val)
                settings.set_int(key, val);
        } else if (Math.abs(settings.get_double(key) - val) > 1e-6) {
            settings.set_double(key, val);
        }
    });

    const sigId = settings.connect(`changed::${key}`, () => {
        const val = isInt ? settings.get_int(key) : settings.get_double(key);
        syncingFromSettings = true;
        adjustment.value = val;
        updateLabel(val);
        syncingFromSettings = false;
    });
    row.connect('destroy', () => settings.disconnect(sigId));

    box.append(scale);
    box.append(valueLabel);
    row.add_suffix(box);

    return row;
}

/**
 * Helper to bind an Adw.SwitchRow to a boolean GSettings key.
 *
 * @param {Gio.Settings} settings
 * @param {string} key
 * @param {string} title
 * @param {string} subtitle
 * @returns {Adw.SwitchRow}
 */
function createSwitchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class DashWavePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 740);
        window.set_search_enabled(true);

        // =====================================================================
        // Page 1: Wave
        // =====================================================================
        const wavePage = new Adw.PreferencesPage({
            title: _('Wave'),
            icon_name: 'applications-graphics-symbolic',
        });
        window.add(wavePage);

        // Companion status indicator
        const status = detectCompanionDock();
        if (!status.found) {
            const statusGroup = new Adw.PreferencesGroup({
                title: _('Companion Status'),
            });
            const statusRow = new Adw.ActionRow({
                title: status.label,
                subtitle: _(
                    'Dash Wave enhances Dash to Dock or Ubuntu Dock. Enable one of them for the wave effect to appear.'
                ),
            });
            statusRow.add_prefix(new Gtk.Image({
                icon_name: 'dialog-warning-symbolic',
                css_classes: ['warning'],
            }));
            statusGroup.add(statusRow);
            wavePage.add(statusGroup);
        }

        // Interactive live preview group
        const previewGroup = new Adw.PreferencesGroup({
            title: _('Live Preview'),
            description: _(
                'Move the pointer across the preview dock to test your wave settings in real time.'
            ),
        });
        const previewRow = new Adw.PreferencesRow({activatable: false});
        previewRow.set_child(createLivePreview(settings));
        previewGroup.add(previewRow);
        wavePage.add(previewGroup);

        // General + Quick Presets
        const generalGroup = new Adw.PreferencesGroup({
            title: _('General'),
        });
        generalGroup.add(createSwitchRow(
            settings,
            'enabled',
            _('Enable Dash Wave'),
            _('Apply macOS-style hover magnification to Dash to Dock')
        ));

        const presetRow = new Adw.ActionRow({
            title: _('Quick Presets'),
            subtitle: _('Apply a curated magnification profile'),
        });
        const presetBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            valign: Gtk.Align.CENTER,
            css_classes: ['linked'],
        });

        const applyPreset = presetKey => {
            const p = WAVE_PRESETS[presetKey];
            if (!p)
                return;
            settings.set_double('max-scale', p.maxScale);
            settings.set_double('wave-radius', p.waveRadius);
            settings.set_string('curve-type', p.curveType);
            settings.set_double('spacing-factor', p.spacingFactor);
            settings.set_int('lift-amount', p.liftAmount);
            settings.set_double('animation-speed', p.animationSpeed);
        };

        for (const [presetKey, label] of [
            ['subtle', _('Subtle')],
            ['macos', _('macOS Classic')],
            ['dramatic', _('Dramatic')],
        ]) {
            const btn = new Gtk.Button({label});
            btn.connect('clicked', () => applyPreset(presetKey));
            presetBox.append(btn);
        }
        presetRow.add_suffix(presetBox);
        generalGroup.add(presetRow);
        wavePage.add(generalGroup);

        // Wave Geometry controls
        const geometryGroup = new Adw.PreferencesGroup({
            title: _('Wave Geometry'),
        });

        geometryGroup.add(createSliderRow({
            settings,
            key: 'max-scale',
            title: _('Maximum Magnification'),
            subtitle: _('Peak icon scale under the pointer'),
            min: 1.10,
            max: 2.50,
            step: 0.05,
            digits: 2,
            formatValue: v => `${v.toFixed(2)}×`,
        }));

        geometryGroup.add(createSliderRow({
            settings,
            key: 'wave-radius',
            title: _('Wave Radius'),
            subtitle: _('Number of neighboring icon widths affected by the wave'),
            min: 1.0,
            max: 5.0,
            step: 0.1,
            digits: 1,
            formatValue: v => `${v.toFixed(1)}`,
        }));

        // Curve dropdown
        const curveModel = new Gtk.StringList();
        for (const opt of CURVE_OPTIONS)
            curveModel.append(opt.label());

        const curveRow = new Adw.ComboRow({
            title: _('Falloff Curve'),
            subtitle: _('Shape of the magnification wave across nearby icons'),
            model: curveModel,
        });

        const syncCurveFromSettings = () => {
            const cur = settings.get_string('curve-type');
            const idx = CURVE_OPTIONS.findIndex(o => o.id === cur);
            if (idx >= 0 && curveRow.selected !== idx)
                curveRow.selected = idx;
        };
        syncCurveFromSettings();

        curveRow.connect('notify::selected', () => {
            const opt = CURVE_OPTIONS[curveRow.selected];
            if (opt && settings.get_string('curve-type') !== opt.id)
                settings.set_string('curve-type', opt.id);
        });
        const curveSigId = settings.connect('changed::curve-type', syncCurveFromSettings);
        curveRow.connect('destroy', () => settings.disconnect(curveSigId));
        geometryGroup.add(curveRow);

        geometryGroup.add(createSliderRow({
            settings,
            key: 'spacing-factor',
            title: _('Neighbor Push'),
            subtitle: _('How strongly magnified icons push adjacent icons apart'),
            min: 0.50,
            max: 1.40,
            step: 0.05,
            digits: 2,
            formatValue: v => `${Math.round(v * 100)}%`,
        }));

        geometryGroup.add(createSliderRow({
            settings,
            key: 'lift-amount',
            title: _('Icon Lift'),
            subtitle: _('Extra pixels of movement away from the screen edge at peak zoom'),
            min: 0,
            max: 24,
            step: 1,
            digits: 0,
            isInt: true,
            formatValue: v => `${v} px`,
        }));

        wavePage.add(geometryGroup);

        // =====================================================================
        // Page 2: Behavior
        // =====================================================================
        const behaviorPage = new Adw.PreferencesPage({
            title: _('Behavior'),
            icon_name: 'preferences-system-symbolic',
        });
        window.add(behaviorPage);

        const motionGroup = new Adw.PreferencesGroup({
            title: esc(_('Motion & Quality')),
        });

        motionGroup.add(createSliderRow({
            settings,
            key: 'animation-speed',
            title: _('Responsiveness'),
            subtitle: _('Lower values feel silkier; higher values track the pointer faster'),
            min: 0.06,
            max: 0.50,
            step: 0.02,
            digits: 2,
            formatValue: v => `${Math.round(v * 100)}%`,
        }));

        motionGroup.add(createSwitchRow(
            settings,
            'expand-background',
            _('Expand Dock Background'),
            _('Stretch the floating dock pill smoothly as icons push outward')
        ));

        motionGroup.add(createSwitchRow(
            settings,
            'crisp-icons',
            _('High-Resolution Zoom Icons'),
            _('Render icon textures at zoomed resolution so magnified icons stay crisp')
        ));

        const clickBounceRow = createSwitchRow(
            settings,
            'click-bounce',
            _('Launch Bounce'),
            _('Bounce closed app icons while launching, just like macOS')
        );
        motionGroup.add(clickBounceRow);

        const bounceDurationRow = createSliderRow({
            settings,
            key: 'bounce-duration',
            title: _('Bounce Duration'),
            subtitle: _('Length of each bounce hop (higher values are slower)'),
            min: 200,
            max: 1200,
            step: 20,
            digits: 0,
            isInt: true,
            formatValue: v => `${v} ms`,
        });
        settings.bind('click-bounce', bounceDurationRow, 'sensitive', Gio.SettingsBindFlags.GET);
        motionGroup.add(bounceDurationRow);

        behaviorPage.add(motionGroup);

        const integrationGroup = new Adw.PreferencesGroup({
            title: _('Integration'),
        });

        integrationGroup.add(createSwitchRow(
            settings,
            'magnify-show-apps',
            _('Magnify Show Apps Button'),
            _('Include the Show Apps icon in the magnification wave')
        ));

        integrationGroup.add(createSwitchRow(
            settings,
            'enable-in-overview',
            _('Active in GNOME Overview'),
            _('Keep hover magnification active when the Overview is open')
        ));

        behaviorPage.add(integrationGroup);

        // Companion status & Reset
        const maintenanceGroup = new Adw.PreferencesGroup({
            title: esc(_('Presets & Maintenance')),
        });

        const companionRow = new Adw.ActionRow({
            title: _('Companion Status'),
            subtitle: status.label,
        });
        companionRow.add_prefix(new Gtk.Image({
            icon_name: status.found ? 'emblem-ok-symbolic' : 'dialog-warning-symbolic',
            css_classes: [status.found ? 'success' : 'warning'],
        }));
        maintenanceGroup.add(companionRow);

        const resetRow = new Adw.ActionRow({
            title: _('Reset to Defaults'),
            subtitle: _('Restore all Dash Wave settings to their default values'),
        });
        const resetBtn = new Gtk.Button({
            label: _('Reset'),
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        resetBtn.connect('clicked', () => {
            for (const key of settings.settings_schema.list_keys())
                settings.reset(key);
        });
        resetRow.add_suffix(resetBtn);
        maintenanceGroup.add(resetRow);

        behaviorPage.add(maintenanceGroup);
    }
}

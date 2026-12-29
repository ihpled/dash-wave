// SPDX-License-Identifier: GPL-3.0-or-later
// Dash Wave — Companion GNOME Shell extension for Dash to Dock / Ubuntu Dock.
// Adds macOS-style hover wave magnification, neighbor push, crisp high-res zoom, and click bounce.

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {DockDiscovery} from './lib/dockDiscovery.js';
import {DockWaveController} from './lib/dockWaveController.js';

export default class DashWaveExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._controllers = new Map(); // DockedDash -> DockWaveController
        this._config = this._readConfig();

        this._settingsChangedId = this._settings.connect('changed', () => {
            this._config = this._readConfig();
            for (const controller of this._controllers.values())
                controller.updateConfig(this._config);
        });

        this._discovery = new DockDiscovery({
            onDocksChanged: (docks, dockManager) => this._syncDocks(docks, dockManager),
        });
        this._discovery.start();
    }

    disable() {
        if (this._settingsChangedId && this._settings) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }

        if (this._discovery) {
            this._discovery.destroy();
            this._discovery = null;
        }

        for (const controller of this._controllers.values())
            controller.destroy();
        this._controllers.clear();

        this._settings = null;
        this._config = null;
    }

    _readConfig() {
        const s = this._settings;
        return {
            enabled: s.get_boolean('enabled'),
            maxScale: s.get_double('max-scale'),
            waveRadius: s.get_double('wave-radius'),
            curveType: s.get_string('curve-type'),
            spacingFactor: s.get_double('spacing-factor'),
            liftAmount: s.get_int('lift-amount'),
            animationSpeed: s.get_double('animation-speed'),
            expandBackground: s.get_boolean('expand-background'),
            magnifyShowApps: s.get_boolean('magnify-show-apps'),
            crispIcons: s.get_boolean('crisp-icons'),
            clickBounce: s.get_boolean('click-bounce'),
            bounceDuration: s.get_int('bounce-duration'),
            enableInOverview: s.get_boolean('enable-in-overview'),
        };
    }

    _syncDocks(docks, dockManager) {
        const activeSet = new Set(docks);

        // Detach controllers for docks that no longer exist
        for (const [dock, controller] of [...this._controllers.entries()]) {
            if (!activeSet.has(dock)) {
                controller.destroy();
                this._controllers.delete(dock);
            }
        }

        // Attach controllers for newly discovered docks
        for (const dock of docks) {
            if (!this._controllers.has(dock)) {
                const controller = new DockWaveController(dock, dockManager, this._config, {
                    onOpenPreferences: () => this.openPreferences(),
                    gettext: str => this.gettext(str),
                });
                this._controllers.set(dock, controller);
            }
        }
    }
}

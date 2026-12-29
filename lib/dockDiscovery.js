// SPDX-License-Identifier: GPL-3.0-or-later
// Discovers active Dash to Dock / Ubuntu Dock instances and keeps
// Dash Wave synchronized across enable/disable, monitor changes, and dock rebuilds.

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const TARGET_DOCK_UUIDS = Object.freeze([
    'dash-to-dock@micxgx.gmail.com',
    'ubuntu-dock@ubuntu.com',
]);

// Matches ExtensionUtils.ExtensionState.ACTIVE / ENABLED across GNOME 46-51.
const EXTENSION_STATE_ACTIVE = 1;

/**
 * Checks whether an actor looks like a Dash to Dock / Ubuntu Dock DockedDash container.
 *
 * @param {object} actor
 * @returns {boolean}
 */
function isDockedDashActor(actor) {
    return Boolean(
        actor &&
        actor.name === 'dashtodockContainer' &&
        actor.dash &&
        actor.dash._box &&
        actor.dash._dashContainer &&
        actor._slider &&
        actor._box
    );
}

export class DockDiscovery {
    /**
     * @param {object} callbacks
     * @param {(docks: Array<object>, dockManager: object | null) => void} callbacks.onDocksChanged
     */
    constructor({onDocksChanged}) {
        this._onDocksChanged = onDocksChanged;
        this._destroyed = false;
        this._dockManager = null;
        this._dockManagerSignals = [];
        this._extManagerSignalId = 0;
        this._uiGroupAddedId = 0;
        this._retryTimeoutId = 0;
        this._syncIdleId = 0;
        this._activeUuid = null;
    }

    start() {
        this._extManagerSignalId = Main.extensionManager.connect(
            'extension-state-changed',
            (_manager, extension) => {
                if (!extension || !TARGET_DOCK_UUIDS.includes(extension.uuid))
                    return;

                if (extension.state === EXTENSION_STATE_ACTIVE)
                    this._attachToExtension(extension);
                else if (extension.uuid === this._activeUuid)
                    this._detachDockManager();
            }
        );

        // Fallback watcher in case a dock container is added to uiGroup asynchronously.
        this._uiGroupAddedId = Main.uiGroup.connect('child-added', (_parent, actor) => {
            if (isDockedDashActor(actor))
                this._scheduleSync();
        });

        this._probeExtensions();
    }

    destroy() {
        this._destroyed = true;

        if (this._extManagerSignalId) {
            Main.extensionManager.disconnect(this._extManagerSignalId);
            this._extManagerSignalId = 0;
        }

        if (this._uiGroupAddedId) {
            Main.uiGroup.disconnect(this._uiGroupAddedId);
            this._uiGroupAddedId = 0;
        }

        this._clearTimers();
        this._disconnectDockManagerSignals();
        this._dockManager = null;
        this._activeUuid = null;
    }

    _clearTimers() {
        if (this._retryTimeoutId) {
            GLib.source_remove(this._retryTimeoutId);
            this._retryTimeoutId = 0;
        }
        if (this._syncIdleId) {
            GLib.source_remove(this._syncIdleId);
            this._syncIdleId = 0;
        }
    }

    _probeExtensions() {
        for (const uuid of TARGET_DOCK_UUIDS) {
            const ext = Main.extensionManager.lookup(uuid);
            if (ext && ext.state === EXTENSION_STATE_ACTIVE) {
                this._attachToExtension(ext);
                return;
            }
        }

        // Fallback: maybe a fork or renamed dock already created #dashtodockContainer.
        const fallbackDocks = this._findFallbackDocks();
        if (fallbackDocks.length > 0)
            this._emitDocks(fallbackDocks, null);
    }

    async _attachToExtension(ext) {
        this._activeUuid = ext.uuid;
        this._disconnectDockManagerSignals();
        this._dockManager = null;

        let dockManager = null;
        try {
            const extFile = ext.dir?.get_child('extension.js');
            if (extFile) {
                const mod = await import(extFile.get_uri());
                if (this._destroyed || this._activeUuid !== ext.uuid || ext.state !== EXTENSION_STATE_ACTIVE)
                    return;
                dockManager = mod?.dockManager ?? null;
            }
        } catch (e) {
            console.warn(`[Dash Wave] Could not import ${ext.uuid} module directly, falling back to actor scan: ${e.message}`);
        }

        if (this._destroyed || this._activeUuid !== ext.uuid || ext.state !== EXTENSION_STATE_ACTIVE)
            return;

        if (dockManager) {
            this._bindDockManager(dockManager);
            this._scheduleSync();
        } else {
            // Dash to Dock may still be finishing its enable() pass; retry briefly.
            this._scheduleRetry(ext, 0);
            this._scheduleSync();
        }
    }

    _scheduleRetry(ext, attempt) {
        if (this._destroyed || attempt >= 6)
            return;

        if (this._retryTimeoutId) {
            GLib.source_remove(this._retryTimeoutId);
            this._retryTimeoutId = 0;
        }

        this._retryTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._retryTimeoutId = 0;
            if (this._destroyed || ext.state !== EXTENSION_STATE_ACTIVE)
                return GLib.SOURCE_REMOVE;

            this._retryImportDockManager(ext, attempt + 1);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _retryImportDockManager(ext, nextAttempt) {
        try {
            const extFile = ext.dir?.get_child('extension.js');
            if (extFile) {
                const mod = await import(extFile.get_uri());
                if (this._destroyed || this._activeUuid !== ext.uuid || ext.state !== EXTENSION_STATE_ACTIVE)
                    return;
                if (mod?.dockManager) {
                    this._bindDockManager(mod.dockManager);
                    this._scheduleSync();
                    return;
                }
            }
        } catch (_e) {
            // Fallback scan will still handle actors in uiGroup.
        }

        if (!this._destroyed && this._activeUuid === ext.uuid && ext.state === EXTENSION_STATE_ACTIVE) {
            this._scheduleSync();
            this._scheduleRetry(ext, nextAttempt);
        }
    }

    _bindDockManager(dockManager) {
        this._disconnectDockManagerSignals();
        this._dockManager = dockManager;

        if (typeof dockManager.connect === 'function') {
            for (const signalName of ['docks-ready', 'toggled']) {
                try {
                    const id = dockManager.connect(signalName, () => this._scheduleSync());
                    this._dockManagerSignals.push(id);
                } catch (_e) {
                    // Older fork might not expose every signal.
                }
            }

            try {
                const destroyId = dockManager.connect('destroy', () => {
                    this._detachDockManager();
                });
                this._dockManagerSignals.push(destroyId);
            } catch (_e) {
                // Ignore if unsupported.
            }
        }
    }

    _disconnectDockManagerSignals() {
        if (this._dockManager && typeof this._dockManager.disconnect === 'function') {
            for (const id of this._dockManagerSignals) {
                try {
                    this._dockManager.disconnect(id);
                } catch (_e) {
                    // Already disconnected or destroyed.
                }
            }
        }
        this._dockManagerSignals = [];
    }

    _detachDockManager() {
        this._disconnectDockManagerSignals();
        this._dockManager = null;
        this._activeUuid = null;
        this._emitDocks([], null);
    }

    _scheduleSync() {
        if (this._destroyed || this._syncIdleId)
            return;

        this._syncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncIdleId = 0;
            if (!this._destroyed)
                this._syncNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncNow() {
        let docks = [];
        if (this._dockManager && Array.isArray(this._dockManager._allDocks))
            docks = this._dockManager._allDocks.filter(isDockedDashActor);

        if (docks.length === 0)
            docks = this._findFallbackDocks();

        this._emitDocks(docks, this._dockManager);
    }

    _findFallbackDocks() {
        return Main.uiGroup.get_children().filter(isDockedDashActor);
    }

    _emitDocks(docks, dockManager) {
        try {
            this._onDocksChanged(docks, dockManager);
        } catch (e) {
            console.error(`[Dash Wave] Error syncing docks: ${e}`);
        }
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Per-dock GPU-accelerated magnification wave controller for Dash to Dock / Ubuntu Dock.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    computeBounceOffset,
    computeWaveLayout,
    smoothStep,
} from './waveMath.js';

const DEFAULT_BOUNCE_DURATION_MS = 620;
const BOUNCE_PEAK_PX = 18;
const MAX_BOUNCE_TOTAL_MS = 6000;
const BOUNCE_START_GRACE_MS = 140;
const D2D_CLICK_ACTION_LAUNCH = 2;
const SETTLE_EPSILON = 0.0015;

/**
 * Returns the anchor pivot point and cross-axis growth sign for each screen edge.
 *
 * @param {number} position - St.Side enum value
 * @returns {{pivotX: number, pivotY: number, crossSign: number, isHorizontal: boolean}}
 */
function getPositionGeometry(position) {
    switch (position) {
    case St.Side.TOP:
        return {pivotX: 0.5, pivotY: 0.0, crossSign: 1, isHorizontal: true};
    case St.Side.LEFT:
        return {pivotX: 0.0, pivotY: 0.5, crossSign: 1, isHorizontal: false};
    case St.Side.RIGHT:
        return {pivotX: 1.0, pivotY: 0.5, crossSign: -1, isHorizontal: false};
    case St.Side.BOTTOM:
    default:
        return {pivotX: 0.5, pivotY: 1.0, crossSign: -1, isHorizontal: true};
    }
}

/**
 * Computes an actor's untransformed rest bounding box in `ancestor`'s local coordinates.
 * Because `get_allocation_box()` ignores GPU scale/translation transforms, this stays
 * completely invariant even mid-animation.
 *
 * @param {Clutter.Actor} actor
 * @param {Clutter.Actor} ancestor
 * @param {St.ScrollView | null} scrollView
 * @returns {{x1: number, y1: number, x2: number, y2: number, width: number, height: number} | null}
 */
function getRestBoxInAncestor(actor, ancestor, scrollView) {
    if (!actor || !actor.visible || !actor.mapped)
        return null;

    const box = actor.get_allocation_box();
    let x1 = box.x1;
    let y1 = box.y1;
    let x2 = box.x2;
    let y2 = box.y2;

    if (x2 <= x1 || y2 <= y1)
        return null;

    let parent = actor.get_parent();
    while (parent && parent !== ancestor) {
        if (parent === scrollView) {
            const hAdj = scrollView.hadjustment ?? scrollView.hscroll?.adjustment ?? null;
            const vAdj = scrollView.vadjustment ?? scrollView.vscroll?.adjustment ?? null;
            if (hAdj && Number.isFinite(hAdj.value)) {
                x1 -= hAdj.value;
                x2 -= hAdj.value;
            }
            if (vAdj && Number.isFinite(vAdj.value)) {
                y1 -= vAdj.value;
                y2 -= vAdj.value;
            }
        }

        const pBox = parent.get_allocation_box();
        x1 += pBox.x1;
        x2 += pBox.x1;
        y1 += pBox.y1;
        y2 += pBox.y1;
        parent = parent.get_parent();
    }

    if (parent !== ancestor)
        return null;

    return {x1, y1, x2, y2, width: x2 - x1, height: y2 - y1};
}

export class DockWaveController {
    /**
     * @param {object} dock - Dash to Dock DockedDash instance
     * @param {object | null} dockManager - Dash to Dock DockManager singleton
     * @param {object} config - Live Dash Wave configuration object
     * @param {object} [callbacks]
     * @param {() => void} [callbacks.onOpenPreferences]
     * @param {(text: string) => string} [callbacks.gettext]
     */
    constructor(dock, dockManager, config, callbacks = {}) {
        this._dock = dock;
        this._dash = dock.dash;
        this._dockManager = dockManager;
        this._config = {...config};
        this._onOpenPreferences = callbacks.onOpenPreferences ?? null;
        this._gettext = callbacks.gettext ?? (str => str);
        this._destroyed = false;

        this._position = dock.position ?? dock._position ?? St.Side.BOTTOM;
        this._geom = getPositionGeometry(this._position);

        // Runtime animation state
        this._currentIntensity = 0;
        this._targetIntensity = 0;
        this._currentPointer = 0;
        this._targetPointer = 0;
        this._hasPointer = false;
        this._lastFrameTimeMs = 0;
        this._lastLeftExp = 0;
        this._lastRightExp = 0;
        this._syncingClip = false;

        // Conflicting interaction states
        this._menuOpen = false;
        this._dragging = false;

        // Saved original properties to restore cleanly on disable/destroy
        this._savedClipStates = new Map(); // actor -> { clipToAllocation, hasClipToView, clipToView }
        this._savedOffscreenRedirect = null;
        this._savedBackgroundPivot = null;
        this._touchedActors = new Set();
        this._originalPivots = new Map();
        this._crispIcons = new Map(); // St.Icon -> { originalIconSize, destroyId }
        this._clickHandlers = new Map(); // item actor -> { button, signalId, buttonDestroyId, destroyId }
        this._bounces = new Map(); // targetActor -> startTimeMs

        this._signals = [];
        this._externalSignals = [];
        this._showAppsMenu = null;
        this._showAppsMenuOpenId = 0;
        this._showAppsMenuDestroyId = 0;
        this._showAppsMenuItems = new Set();
        this._timeline = null;
        this._timelineFrameId = 0;
        this._refreshIdleId = 0;

        this._setup();
    }

    _connect(obj, signal, callback, external = false) {
        if (!obj || typeof obj.connect !== 'function')
            return;
        const id = obj.connect(signal, callback);
        if (external)
            this._externalSignals.push({obj, id});
        else
            this._signals.push({obj, id});
    }

    _unclipActor(actor) {
        if (!actor || this._savedClipStates.has(actor))
            return;

        const hasClipToView = 'clip_to_view' in actor;
        const destroyId = actor.connect('destroy', () => {
            this._savedClipStates.delete(actor);
        });
        this._savedClipStates.set(actor, {
            clipToAllocation: actor.clip_to_allocation,
            hasClipToView,
            clipToView: hasClipToView ? actor.clip_to_view : undefined,
            destroyId,
        });

        actor.clip_to_allocation = false;
        if (hasClipToView)
            actor.clip_to_view = false;
    }

    _unclipBoxContainerChildren() {
        const boxContainer = this._dash?._boxContainer;
        if (!boxContainer)
            return;
        for (const child of boxContainer.get_children())
            this._unclipActor(child);
    }

    _setup() {
        const dock = this._dock;
        const dash = this._dash;

        // 1. Disable allocation and viewport clipping along the entire dock chain
        // (St.Viewport/St.BoxLayout defaults clip_to_view=true, which hard-clips
        // children inside St.ScrollView regardless of clip_to_allocation!).
        const containersToUnclip = [
            dock,
            dock._slider,
            dock._box,
            dash,
            dash._dashContainer,
            dash._scrollView,
            dash._boxContainer,
            dash._box,
        ];

        for (const actor of containersToUnclip)
            this._unclipActor(actor);

        this._unclipBoxContainerChildren();

        // Avoid forcing per-frame offscreen FBO reallocations on DockDash
        if (dash.offscreen_redirect !== undefined) {
            this._savedOffscreenRedirect = dash.offscreen_redirect;
            dash.offscreen_redirect = Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY;
        }

        // Save background pivot
        if (dash._background) {
            const p = dash._background.pivot_point;
            this._savedBackgroundPivot = {x: p.x, y: p.y};
        }

        // 2. Keep DashSlideContainer's manual clip lifted while dock is fully visible
        this._connect(dock._box, 'notify::clip-rect', () => this._syncContainerClips());
        this._connect(dock._slider, 'notify::slide-x', () => {
            this._syncContainerClips();
            if (dock._slider.slideX < 0.999)
                this._collapseWave();
        });
        this._connect(dock, 'notify::dock-state', () => {
            this._syncContainerClips();
            if (!this._isDockShown()) {
                this._collapseWave();
            } else if (this._canMagnify()) {
                const {inside} = this._samplePointer();
                if (inside)
                    this._ensureTimelineRunning();
            }
        });

        // 3. Activate wave on pointer enter / motion over the dock (zero overhead at rest!)
        this._connect(dock._box, 'enter-event', () => {
            this._onPointerActivity();
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(dock._box, 'motion-event', () => {
            this._onPointerActivity();
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(dock._box, 'leave-event', () => {
            // Frame loop verifies pointer against expanded wave zone before collapsing.
            if (this._currentIntensity > 0)
                this._ensureTimelineRunning();
            return Clutter.EVENT_PROPAGATE;
        });

        // 4. Pause wave cleanly during menus and drag-and-drop
        this._connect(dash, 'menu-opened', () => {
            this._menuOpen = true;
            this._collapseWave();
        });
        this._connect(dash, 'menu-closed', () => {
            this._menuOpen = false;
        });

        if (!Main.overview.isDummy) {
            this._connect(Main.overview, 'item-drag-begin', () => {
                this._dragging = true;
                this._collapseWave();
            }, true);
            this._connect(Main.overview, 'item-drag-end', () => {
                this._dragging = false;
            }, true);
            this._connect(Main.overview, 'item-drag-cancelled', () => {
                this._dragging = false;
            }, true);
            this._connect(Main.overview, 'window-drag-begin', () => {
                this._dragging = true;
                this._collapseWave();
            }, true);
            this._connect(Main.overview, 'window-drag-end', () => {
                this._dragging = false;
            }, true);
            this._connect(Main.overview, 'window-drag-cancelled', () => {
                this._dragging = false;
            }, true);
        }

        // 5. Track dynamic icon additions, removals, sibling containers (e.g. gstacks),
        // size changes, and HiDPI scale changes.
        const childAddedSig = 'child-added';
        const childRemovedSig = 'child-removed';
        this._connect(dash._box, childAddedSig, () => this._scheduleRefreshItemsMetadata());
        this._connect(dash._box, childRemovedSig, (_parent, actor) => this._forgetActor(actor, false));
        this._connect(dash._boxContainer, childAddedSig, (_parent, actor) => {
            this._unclipActor(actor);
            this._scheduleRefreshItemsMetadata();
        });
        this._connect(dash, 'icon-size-changed', () => this._scheduleRefreshItemsMetadata());
        this._connect(
            St.ThemeContext.get_for_stage(global.stage),
            'notify::scale-factor',
            () => this._scheduleRefreshItemsMetadata(),
            true
        );

        // 6. Add "Dash Wave Settings" dynamically to Dash to Dock's Show Apps context menu
        this._setupShowAppsMenuHook();

        // 7. Self-cleanup if Dash to Dock destroys this dock
        this._connect(dock, 'destroy', () => this.destroy(true));

        // 8. VSync-locked frame timeline bound to dock._box's monitor FrameClock
        this._timeline = new Clutter.Timeline({
            duration: 1000,
            repeat_count: -1,
            actor: dock._box,
        });
        this._timelineFrameId = this._timeline.connect('new-frame', () => this._onFrame());

        this._syncContainerClips();
        this._refreshItemsMetadata();
    }

    updateConfig(newConfig) {
        const prevCrisp = this._config.crispIcons;
        const prevMaxScale = this._config.maxScale;
        this._config = {...newConfig};

        if (!this._config.enabled) {
            this._collapseWave(true);
            this._restoreAllCrispIcons();
            return;
        }

        if (prevCrisp !== this._config.crispIcons || prevMaxScale !== this._config.maxScale)
            this._refreshItemsMetadata();

        this._syncContainerClips();
        if (this._currentIntensity > 0)
            this._ensureTimelineRunning();
    }

    _isDockShown() {
        const dock = this._dock;
        if (!dock || !dock.visible || !dock.mapped)
            return false;
        if ((dock._slider?.slideX ?? 1) < 0.999)
            return false;
        // Dash to Dock State.SHOWN === 2
        if (dock.dockState !== undefined && dock.dockState !== 2)
            return false;
        return true;
    }

    _canMagnify() {
        if (this._destroyed || !this._config.enabled)
            return false;
        if (!this._isDockShown())
            return false;
        if (this._menuOpen || this._dragging || this._dock._menuOpened)
            return false;
        if (!this._config.enableInOverview && (Main.overview.visible || Main.overview.visibleTarget))
            return false;

        // Avoid fighting with Quick Settings, panel menus, Alt-Tab, or modal dialogs.
        const allowedModals = Main.overview.visible ? 1 : 0;
        if (Main.modalCount > allowedModals)
            return false;

        return true;
    }

    _isDockExtended() {
        return Boolean(
            this._dockManager?.settings?.dockExtended ||
            this._dockManager?.settings?.extendHeight ||
            this._dock.has_style_class_name?.('extended')
        );
    }

    _syncContainerClips() {
        if (this._destroyed || this._syncingClip)
            return;

        this._syncingClip = true;
        try {
            const dock = this._dock;
            const dash = this._dash;
            const fullyShown = (dock._slider?.slideX ?? 1) >= 0.999;

            if (fullyShown && this._config.enabled) {
                if (dock._box.has_clip)
                    dock._box.remove_clip();
            }

            // Handle scrollView clip: completely unclipped when not scrolling;
            // axis-only clip when scrolled so magnified icons can still expand perpendicular to dock.
            const sv = dash._scrollView;
            if (sv) {
                const adj = this._geom.isHorizontal
                    ? (sv.hadjustment ?? sv.hscroll?.adjustment ?? null)
                    : (sv.vadjustment ?? sv.vscroll?.adjustment ?? null);
                const isScrolling = Boolean(adj && adj.upper > adj.page_size + 1);

                if (!isScrolling || !this._config.enabled) {
                    if (sv.has_clip)
                        sv.remove_clip();
                } else {
                    const iconSize = Math.max(24, dash.iconSize || 48);
                    const pad = Math.ceil(iconSize * this._config.maxScale + this._config.liftAmount + 48);
                    if (this._geom.isHorizontal)
                        sv.set_clip(0, -pad, sv.width, sv.height + pad * 2);
                    else
                        sv.set_clip(-pad, 0, sv.width + pad * 2, sv.height);
                }
            }
        } finally {
            this._syncingClip = false;
        }
    }

    _onPointerActivity() {
        if (!this._canMagnify())
            return;

        this._syncContainerClips();
        this._ensureTimelineRunning();
    }

    _ensureTimelineRunning() {
        if (this._destroyed || !this._timeline)
            return;
        if (!this._timeline.is_playing()) {
            this._lastFrameTimeMs = GLib.get_monotonic_time() / 1000;
            this._timeline.start();
        }
    }

    _collapseWave(immediate = false) {
        this._targetIntensity = 0;
        if (immediate) {
            this._currentIntensity = 0;
            this._bounces.clear();
            this._resetAllTransforms();
            this._timeline?.stop();
        } else if (this._currentIntensity > SETTLE_EPSILON || this._bounces.size > 0) {
            this._ensureTimelineRunning();
        }
    }

    _collectItems() {
        const dash = this._dash;
        const container = dash._dashContainer;
        const scrollView = dash._scrollView;
        const entries = [];
        const seen = new Set();

        const isSeparatorActor = actor => Boolean(
            actor === dash._separator ||
            actor.has_style_class_name?.('dash-separator') ||
            actor.has_style_class_name?.('gstack-separator')
        );

        const pushItem = (layoutActor, {isShowApps = false} = {}) => {
            if (!layoutActor || seen.has(layoutActor))
                return;
            if (!layoutActor.visible || !layoutActor.mapped || layoutActor.animatingOut)
                return;
            if (layoutActor === dash._dragPlaceholder)
                return;

            const restBox = getRestBoxInAncestor(layoutActor, container, scrollView);
            if (!restBox)
                return;

            seen.add(layoutActor);

            const isSeparator = !isShowApps && isSeparatorActor(layoutActor);

            // CRITICAL: Dash.DashItemContainer couples its own scale_x/scale_y into
            // vfunc_get_preferred_width/height, which would inflate the dock pill and
            // force per-frame relayouts. Transforming the inner button/child actor
            // keeps layout allocations 100% frozen while icons grow cleanly above the dock.
            const targetActor = isSeparator
                ? layoutActor
                : (layoutActor.toggleButton ?? layoutActor.child ?? layoutActor);

            if (!targetActor || !targetActor.visible)
                return;

            // Skip items currently animating in (DashItemContainer.show fades opacity 0 -> 1)
            const animatingIn = Boolean(
                !isSeparator &&
                layoutActor.opacity < 250 &&
                layoutActor.get_transition('opacity')
            );

            const scalable = isSeparator
                ? false
                : isShowApps
                    ? Boolean(this._config.magnifyShowApps)
                    : !animatingIn;

            entries.push({
                actor: layoutActor,
                targetActor,
                restBox,
                center: this._geom.isHorizontal
                    ? (restBox.x1 + restBox.x2) * 0.5
                    : (restBox.y1 + restBox.y2) * 0.5,
                size: this._geom.isHorizontal ? restBox.width : restBox.height,
                scalable,
                isSeparator,
                isShowApps,
            });
        };

        // Collect from dash._box and any sibling box containers inside dash._boxContainer
        // (e.g. companion extensions like GStacks that insert a sibling St.BoxLayout).
        const boxContainer = dash._boxContainer;
        const containerChildren = boxContainer ? boxContainer.get_children() : [dash._box];

        for (const child of containerChildren) {
            if (!child.visible || !child.mapped)
                continue;

            if (child === dash._showAppsIcon) {
                pushItem(child, {isShowApps: true});
            } else if (child instanceof St.BoxLayout) {
                this._unclipActor(child);
                for (const item of child.get_children())
                    pushItem(item);
            } else {
                pushItem(child);
            }
        }

        // Also collect Show Apps button when placed directly in dash._dashContainer
        const showApps = dash._showAppsIcon;
        if (showApps && showApps.visible && showApps.mapped && showApps.get_parent())
            pushItem(showApps, {isShowApps: true});

        entries.sort((a, b) => a.center - b.center);
        return entries;
    }

    _samplePointer() {
        const container = this._dash._dashContainer;
        if (!container || !container.mapped)
            return {inside: false, axisPos: this._targetPointer};

        const [stageX, stageY] = global.get_pointer();
        const [ok, localX, localY] = container.transform_stage_point(stageX, stageY);
        if (!ok)
            return {inside: false, axisPos: this._targetPointer};

        const width = container.width;
        const height = container.height;
        if (width <= 0 || height <= 0)
            return {inside: false, axisPos: this._targetPointer};

        const active = this._currentIntensity > 0.05;
        const iconSize = Math.max(24, this._dash.iconSize || 48);
        const maxOverhang = active
            ? iconSize * Math.max(0.25, this._config.maxScale - 1) + this._config.liftAmount + 14
            : 4;
        const axisMarginLeft = this._lastLeftExp + (active ? 14 : 6);
        const axisMarginRight = this._lastRightExp + (active ? 14 : 6);
        const edgeMargin = 16;

        let inside = false;
        if (this._position === St.Side.BOTTOM) {
            inside =
                localX >= -axisMarginLeft &&
                localX <= width + axisMarginRight &&
                localY >= -maxOverhang &&
                localY <= height + edgeMargin;
        } else if (this._position === St.Side.TOP) {
            inside =
                localX >= -axisMarginLeft &&
                localX <= width + axisMarginRight &&
                localY >= -edgeMargin &&
                localY <= height + maxOverhang;
        } else if (this._position === St.Side.LEFT) {
            inside =
                localX >= -edgeMargin &&
                localX <= width + maxOverhang &&
                localY >= -axisMarginLeft &&
                localY <= height + axisMarginRight;
        } else if (this._position === St.Side.RIGHT) {
            inside =
                localX >= -maxOverhang &&
                localX <= width + edgeMargin &&
                localY >= -axisMarginLeft &&
                localY <= height + axisMarginRight;
        }

        const axisPos = this._geom.isHorizontal ? localX : localY;
        return {inside, axisPos};
    }

    _computeMonitorMargins() {
        const container = this._dash._dashContainer;
        const monitorIndex = this._dock.monitorIndex ?? this._dock._monitor?.index ?? Main.layoutManager.primaryIndex;
        const monitor = Main.layoutManager.monitors[monitorIndex];
        if (!monitor || !container)
            return {maxExpansionLeft: Infinity, maxExpansionRight: Infinity};

        // Leave a small breathing margin from monitor edges.
        const edgePad = 8;
        const [stageX, stageY] = container.get_transformed_position();

        if (this._geom.isHorizontal) {
            const leftSpace = Math.max(0, stageX - (monitor.x + edgePad));
            const rightSpace = Math.max(0, (monitor.x + monitor.width - edgePad) - (stageX + container.width));
            return {maxExpansionLeft: leftSpace, maxExpansionRight: rightSpace};
        }

        const topSpace = Math.max(0, stageY - (monitor.y + edgePad));
        const bottomSpace = Math.max(0, (monitor.y + monitor.height - edgePad) - (stageY + container.height));
        return {maxExpansionLeft: topSpace, maxExpansionRight: bottomSpace};
    }

    _onFrame() {
        if (this._destroyed)
            return;

        const nowMs = GLib.get_monotonic_time() / 1000;
        const dtMs = this._lastFrameTimeMs > 0 ? nowMs - this._lastFrameTimeMs : 16.6667;
        this._lastFrameTimeMs = nowMs;

        this._syncContainerClips();

        // 1. Determine pointer state and targets
        if (this._canMagnify()) {
            const {inside, axisPos} = this._samplePointer();
            if (inside) {
                if (this._currentIntensity < 0.02 || !this._hasPointer) {
                    // Bloom cleanly right under the entry point instead of sliding from last exit.
                    this._currentPointer = axisPos;
                    this._hasPointer = true;
                }
                this._targetPointer = axisPos;
                this._targetIntensity = 1;
            } else {
                this._targetIntensity = 0;
            }
        } else {
            this._targetIntensity = 0;
        }

        // 2. Smoothly advance intensity & pointer position (frame-rate independent)
        const speed = this._config.animationSpeed;
        // Pointer tracking runs slightly tighter than intensity fade so cursor feels locked-in.
        const pointerSpeed = Math.min(0.85, speed * 2.1);

        this._currentIntensity = smoothStep(this._currentIntensity, this._targetIntensity, speed, dtMs);
        this._currentPointer = smoothStep(this._currentPointer, this._targetPointer, pointerSpeed, dtMs);

        // Update & prune launch bounces (macOS-style: keep hopping while app is STARTING,
        // then always finish the current hop cleanly down to 0 px on landing).
        const bounceDurationMs = this._config.bounceDuration ?? DEFAULT_BOUNCE_DURATION_MS;
        const dockHidden = this._dock?.dockState === 0;
        for (const [actor, rec] of this._bounces) {
            if (dockHidden) {
                this._bounces.delete(actor);
                continue;
            }
            const elapsed = nowMs - rec.startMs;
            if (rec.finishAtMs === null && elapsed >= BOUNCE_START_GRACE_MS) {
                const stillStarting = Boolean(
                    rec.app && rec.app.state === Shell.AppState.STARTING
                );
                if (!stillStarting || elapsed >= MAX_BOUNCE_TOTAL_MS) {
                    const hops = Math.max(1, Math.ceil(elapsed / bounceDurationMs));
                    rec.finishAtMs = hops * bounceDurationMs;
                }
            }
            if (rec.finishAtMs !== null && elapsed >= rec.finishAtMs)
                this._bounces.delete(actor);
        }

        // 3. Stop frame loop cleanly once everything has settled at rest
        if (
            this._targetIntensity === 0 &&
            this._currentIntensity < SETTLE_EPSILON &&
            this._bounces.size === 0
        ) {
            this._currentIntensity = 0;
            this._hasPointer = false;
            this._lastLeftExp = 0;
            this._lastRightExp = 0;
            this._resetAllTransforms();
            this._timeline?.stop();
            return;
        }

        // 4. Compute wave layout & apply GPU transforms
        const entries = this._collectItems();
        if (entries.length === 0)
            return;

        // Compute typical icon stride for wave radius scaling
        let stride = this._dash.iconSize || 56;
        const scalableEntries = entries.filter(e => !e.isSeparator);
        if (scalableEntries.length >= 2) {
            const first = scalableEntries[0];
            const second = scalableEntries[1];
            const measured = Math.abs(second.center - first.center);
            if (measured > 12)
                stride = measured;
        } else if (scalableEntries.length === 1) {
            stride = scalableEntries[0].size;
        }

        const {maxExpansionLeft, maxExpansionRight} = this._computeMonitorMargins();

        const layout = computeWaveLayout(entries, {
            pointerPos: this._currentPointer,
            intensity: this._currentIntensity,
            maxScale: this._config.maxScale,
            waveRadius: this._config.waveRadius,
            referenceIconSize: stride,
            curveType: this._config.curveType,
            spacingFactor: this._config.spacingFactor,
            liftAmount: this._config.liftAmount,
            maxExpansionLeft,
            maxExpansionRight,
        });

        this._lastLeftExp = layout.leftExpansion;
        this._lastRightExp = layout.rightExpansion;

        const {pivotX, pivotY, crossSign, isHorizontal} = this._geom;

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const layoutActor = entry.actor;
            const target = entry.targetActor;
            const tr = layout.transforms[i];

            this._unclipActor(layoutActor);
            this._rememberActor(target);
            target.set_pivot_point(pivotX, pivotY);

            let bouncePx = 0;
            if (this._config.clickBounce && this._bounces.has(layoutActor)) {
                const rec = this._bounces.get(layoutActor);
                const elapsed = nowMs - rec.startMs;
                const hopElapsed = elapsed % bounceDurationMs;
                bouncePx = computeBounceOffset(hopElapsed, bounceDurationMs, BOUNCE_PEAK_PX);
            }

            const crossTranslation = crossSign * (tr.lift + bouncePx);

            if (isHorizontal) {
                target.scale_x = tr.scale;
                target.scale_y = tr.scale;
                target.translation_x = tr.axisTranslation;
                target.translation_y = crossTranslation;
            } else {
                target.scale_x = tr.scale;
                target.scale_y = tr.scale;
                target.translation_x = crossTranslation;
                target.translation_y = tr.axisTranslation;
            }
        }

        // 5. Smoothly expand floating dock pill background to frame expanded icons
        this._applyBackgroundTransform(layout);

        // 6. Keep visible tooltips centered above/beside the magnified icon
        this._updateVisibleLabels(entries);
    }

    _applyBackgroundTransform(layout) {
        const bg = this._dash._background;
        if (!bg)
            return;

        if (!this._config.expandBackground || this._isDockExtended()) {
            bg.scale_x = 1;
            bg.scale_y = 1;
            bg.translation_x = 0;
            bg.translation_y = 0;
            return;
        }

        const {pivotX, pivotY, isHorizontal} = this._geom;
        bg.set_pivot_point(pivotX, pivotY);

        if (isHorizontal) {
            const baseW = bg.width;
            if (baseW > 1) {
                bg.scale_x = (baseW + layout.totalExpansion) / baseW;
                bg.scale_y = 1;
                bg.translation_x = layout.backgroundShift;
                bg.translation_y = 0;
            }
        } else {
            const baseH = bg.height;
            if (baseH > 1) {
                bg.scale_x = 1;
                bg.scale_y = (baseH + layout.totalExpansion) / baseH;
                bg.translation_x = 0;
                bg.translation_y = layout.backgroundShift;
            }
        }
    }

    _updateVisibleLabels(entries) {
        const monitorIndex = this._dock.monitorIndex ?? this._dock._monitor?.index ?? Main.layoutManager.primaryIndex;
        const monitor = Main.layoutManager.monitors[monitorIndex];
        if (!monitor)
            return;

        const gap = 5;

        for (const entry of entries) {
            const actor = entry.actor;
            const target = entry.targetActor;
            const label = actor.label;
            if (!label || !label.visible || !label.get_stage())
                continue;

            const [stageX, stageY] = target.get_transformed_position();
            const [tWidth, tHeight] = target.get_transformed_size();
            const labelWidth = label.get_width();
            const labelHeight = label.get_height();
            if (labelWidth <= 0 || labelHeight <= 0)
                continue;

            const node = label.get_theme_node();
            const labelOffset = node ? node.get_length('-x-offset') : 0;

            let x, y;
            switch (this._position) {
            case St.Side.LEFT:
                x = stageX + tWidth + labelOffset;
                y = stageY + Math.floor((tHeight - labelHeight) / 2);
                break;
            case St.Side.RIGHT:
                x = Math.round(stageX) - labelWidth - labelOffset;
                y = stageY + Math.floor((tHeight - labelHeight) / 2);
                break;
            case St.Side.TOP:
                x = stageX + Math.floor((tWidth - labelWidth) / 2);
                y = stageY + tHeight + labelOffset;
                break;
            case St.Side.BOTTOM:
            default:
                x = stageX + Math.floor((tWidth - labelWidth) / 2);
                y = stageY - labelHeight - labelOffset;
                break;
            }

            if (this._geom.isHorizontal) {
                if (x - monitor.x < gap)
                    x = monitor.x + gap;
                else if (x + labelWidth > monitor.x + monitor.width - gap)
                    x = monitor.x + monitor.width - gap - labelWidth;
            } else {
                if (y - monitor.y < gap)
                    y = monitor.y + gap;
                else if (y + labelHeight > monitor.y + monitor.height - gap)
                    y = monitor.y + monitor.height - gap - labelHeight;
            }

            const rx = Math.round(x);
            const ry = Math.round(y);
            if (Math.abs(label.x - rx) >= 1 || Math.abs(label.y - ry) >= 1)
                label.set_position(rx, ry);
        }
    }

    _rememberActor(actor) {
        if (this._touchedActors.has(actor))
            return;

        this._touchedActors.add(actor);
        const p = actor.pivot_point;
        const destroyId = actor.connect('destroy', () => {
            this._touchedActors.delete(actor);
            this._originalPivots.delete(actor);
        });
        this._originalPivots.set(actor, {x: p.x, y: p.y, destroyId});
    }

    _forgetActor(actor, fromDestroy = false) {
        const dropTrackedActor = target => {
            if (!target)
                return;
            this._touchedActors.delete(target);
            const pivotRec = this._originalPivots.get(target);
            if (pivotRec) {
                this._originalPivots.delete(target);
                if (!fromDestroy && pivotRec.destroyId) {
                    try {
                        target.disconnect(pivotRec.destroyId);
                    } catch (_e) {
                        // Already disposed.
                    }
                }
            }
        };

        dropTrackedActor(actor);
        dropTrackedActor(actor?.toggleButton ?? actor?.child);
        this._bounces.delete(actor);

        const clickRec = this._clickHandlers.get(actor);
        if (clickRec) {
            this._clickHandlers.delete(actor);
            if (clickRec.button) {
                try {
                    if (clickRec.signalId)
                        clickRec.button.disconnect(clickRec.signalId);
                    if (clickRec.menuStateId)
                        clickRec.button.disconnect(clickRec.menuStateId);
                    if (clickRec.buttonDestroyId)
                        clickRec.button.disconnect(clickRec.buttonDestroyId);
                } catch (_e) {
                    // Already disposed.
                }
            }
            if (clickRec.menu) {
                try {
                    if (clickRec.menuActivateId)
                        clickRec.menu.disconnect(clickRec.menuActivateId);
                    if (clickRec.menuDestroyId && clickRec.menu.actor)
                        clickRec.menu.actor.disconnect(clickRec.menuDestroyId);
                } catch (_e) {
                    // Already disposed.
                }
            }
            if (!fromDestroy && clickRec.destroyId) {
                try {
                    actor.disconnect(clickRec.destroyId);
                } catch (_e) {
                    // Already disposed.
                }
            }
        }
    }

    _startBounce(item, app) {
        if (this._destroyed || !this._config.enabled || !this._config.clickBounce)
            return;

        this._bounces.set(item, {
            startMs: GLib.get_monotonic_time() / 1000,
            app: app ?? null,
            finishAtMs: null,
        });
        this._ensureTimelineRunning();
    }

    _setupShowAppsMenuHook() {
        const showApps = this._dash?._showAppsIcon;
        if (!showApps || !this._onOpenPreferences)
            return;

        this._connect(showApps, 'menu-state-changed', (_icon, opened) => {
            if (opened)
                this._attachShowAppsMenu(showApps._menu);
        });

        if (showApps._menu)
            this._attachShowAppsMenu(showApps._menu);
    }

    _attachShowAppsMenu(menu) {
        if (this._destroyed || !menu || this._showAppsMenu === menu)
            return;
        if (typeof menu.connect !== 'function' || typeof menu.addMenuItem !== 'function')
            return;

        this._detachShowAppsMenu(false);

        this._showAppsMenu = menu;
        // 'open-state-changed' fires right after DockShowAppsIconMenu._rebuildMenu() completes.
        this._showAppsMenuOpenId = menu.connect('open-state-changed', (_m, isOpen) => {
            if (isOpen)
                this._injectShowAppsMenuItems(menu);
            else
                this._clearShowAppsMenuItems();
        });
        this._showAppsMenuDestroyId = menu.actor?.connect('destroy', () => {
            this._showAppsMenu = null;
            this._showAppsMenuOpenId = 0;
            this._showAppsMenuDestroyId = 0;
            this._showAppsMenuItems.clear();
        }) ?? 0;

        if (menu.isOpen)
            this._injectShowAppsMenuItems(menu);
    }

    _injectShowAppsMenuItems(menu) {
        if (this._destroyed || !menu || !this._onOpenPreferences)
            return;

        this._clearShowAppsMenuItems();

        const sep = new PopupMenu.PopupSeparatorMenuItem();
        const item = new PopupMenu.PopupMenuItem(this._gettext('Dash Wave Settings'));
        item.connect('activate', () => {
            this._onOpenPreferences?.();
        });

        for (const menuItem of [sep, item]) {
            this._showAppsMenuItems.add(menuItem);
            menuItem.connect('destroy', () => {
                this._showAppsMenuItems.delete(menuItem);
            });
            menu.addMenuItem(menuItem);
        }
    }

    _clearShowAppsMenuItems() {
        for (const menuItem of [...this._showAppsMenuItems]) {
            this._showAppsMenuItems.delete(menuItem);
            try {
                menuItem.destroy();
            } catch (_e) {
                // Already disposed.
            }
        }
    }

    _detachShowAppsMenu(dockDisposing) {
        if (!dockDisposing) {
            this._clearShowAppsMenuItems();
            if (this._showAppsMenu) {
                try {
                    if (this._showAppsMenuOpenId)
                        this._showAppsMenu.disconnect(this._showAppsMenuOpenId);
                    if (this._showAppsMenuDestroyId && this._showAppsMenu.actor)
                        this._showAppsMenu.actor.disconnect(this._showAppsMenuDestroyId);
                } catch (_e) {
                    // Already disposed.
                }
            }
        }
        this._showAppsMenu = null;
        this._showAppsMenuOpenId = 0;
        this._showAppsMenuDestroyId = 0;
        this._showAppsMenuItems.clear();
    }

    _attachMenuBounceHook(item, button, rec) {
        const menu = button._menu;
        if (!menu || rec.menu === menu || typeof menu.connect !== 'function')
            return;

        // Clean up any previous menu attachment if Dash to Dock rebuilt _menu
        if (rec.menu) {
            try {
                if (rec.menuActivateId)
                    rec.menu.disconnect(rec.menuActivateId);
                if (rec.menuDestroyId && rec.menu.actor)
                    rec.menu.actor.disconnect(rec.menuDestroyId);
            } catch (_e) {
                // Already disposed.
            }
        }

        rec.menu = menu;
        // In Dash to Dock's DockAppIconMenu, 'activate-window' is emitted with:
        //   window !== null -> focus an existing window (no bounce)
        //   window === null -> New Window, discrete/integrated GPU launch, or desktop action (bounce!)
        rec.menuActivateId = menu.connect('activate-window', (_menu, window) => {
            if (window === null)
                this._startBounce(item, button.app);
        });
        rec.menuDestroyId = menu.actor?.connect('destroy', () => {
            rec.menu = null;
            rec.menuActivateId = 0;
            rec.menuDestroyId = 0;
        }) ?? 0;
    }

    _scheduleRefreshItemsMetadata() {
        if (this._destroyed || this._refreshIdleId)
            return;
        this._refreshIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshIdleId = 0;
            if (!this._destroyed)
                this._refreshItemsMetadata();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isLaunchClick(button, clickedButton) {
        const app = button.app ?? null;
        const isRunning = Boolean(
            button.running ||
            app?.state === Shell.AppState.RUNNING
        );

        const event = Clutter.get_current_event();
        const rawMods = event?.get_state?.() ?? 0;
        const ctrlHeld = (rawMods & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shiftHeld = (rawMods & Clutter.ModifierType.SHIFT_MASK) !== 0;

        // Closed app: left or middle click launches it.
        if (!isRunning)
            return clickedButton === 1 || clickedButton === 2;

        // Already running: Ctrl+Click always launches a new window in GNOME Shell / Dash to Dock.
        if (ctrlHeld && (clickedButton === 1 || clickedButton === 2))
            return true;

        // Check Dash to Dock's configured action for this button + Shift combination.
        const d2dSettings = this._dockManager?.settings ?? null;
        if (!d2dSettings)
            return false;

        let action = 0;
        if (clickedButton === 2) {
            action = shiftHeld
                ? d2dSettings.shiftMiddleClickAction
                : d2dSettings.middleClickAction;
        } else if (clickedButton === 1) {
            action = shiftHeld
                ? d2dSettings.shiftClickAction
                : d2dSettings.clickAction;
        }

        return action === D2D_CLICK_ACTION_LAUNCH;
    }

    _refreshItemsMetadata() {
        if (this._destroyed)
            return;

        const dash = this._dash;
        const baseIconSize = dash.iconSize || 48;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const targetRasterSize = Math.min(256, Math.ceil(baseIconSize * this._config.maxScale));
        const stagePx = Math.round(baseIconSize * scaleFactor);

        const items = [
            ...dash._box.get_children().filter(a => a.child && a.child.icon && !a.animatingOut),
        ];
        if (dash._showAppsIcon)
            items.push(dash._showAppsIcon);

        for (const item of items) {
            // 1. Attach macOS-style launch bounce listener once per app item
            // (Skip Show Apps button and already-running focus clicks; hook context menu launches too).
            if (item !== dash._showAppsIcon && !this._clickHandlers.has(item)) {
                const button = item.child;
                if (button && typeof button.connect === 'function') {
                    const rec = {
                        button,
                        signalId: 0,
                        menuStateId: 0,
                        buttonDestroyId: 0,
                        destroyId: 0,
                        menu: null,
                        menuActivateId: 0,
                        menuDestroyId: 0,
                    };
                    rec.signalId = button.connect('clicked', (_btn, clickedButton) => {
                        if (this._destroyed || !this._config.enabled || !this._config.clickBounce)
                            return;

                        if (!this._isLaunchClick(button, clickedButton))
                            return;

                        this._startBounce(item, button.app);
                    });
                    rec.menuStateId = button.connect('menu-state-changed', (_btn, opened) => {
                        if (opened)
                            this._attachMenuBounceHook(item, button, rec);
                    });
                    if (button._menu)
                        this._attachMenuBounceHook(item, button, rec);
                    rec.buttonDestroyId = button.connect('destroy', () => {
                        rec.button = null;
                        rec.signalId = 0;
                        rec.menuStateId = 0;
                        rec.buttonDestroyId = 0;
                    });
                    rec.destroyId = item.connect('destroy', () => {
                        this._forgetActor(item, true);
                    });
                    this._clickHandlers.set(item, rec);
                }
            }

            // 2. High-resolution crisp icons: rasterize St.Icon at zoomed size while
            // keeping its layout allocation locked to Dash to Dock's base icon size.
            const baseIcon = item === dash._showAppsIcon ? item.icon : item.child?.icon;
            const stIcon = baseIcon?.icon;
            if (!(stIcon instanceof St.Icon))
                continue;

            if (this._config.enabled && this._config.crispIcons) {
                if (!this._crispIcons.has(stIcon)) {
                    const destroyId = stIcon.connect('destroy', () => {
                        this._crispIcons.delete(stIcon);
                    });
                    this._crispIcons.set(stIcon, {
                        originalIconSize: baseIconSize,
                        destroyId,
                    });
                } else {
                    this._crispIcons.get(stIcon).originalIconSize = baseIconSize;
                }

                if (stIcon.icon_size !== targetRasterSize)
                    stIcon.icon_size = targetRasterSize;
                stIcon.set_size(stagePx, stagePx);
            } else {
                this._restoreCrispIcon(stIcon);
            }
        }
    }

    _restoreCrispIcon(stIcon) {
        const rec = this._crispIcons.get(stIcon);
        if (!rec)
            return;

        this._crispIcons.delete(stIcon);
        try {
            if (rec.destroyId)
                stIcon.disconnect(rec.destroyId);
            stIcon.set_size(-1, -1);
            stIcon.icon_size = this._dash?.iconSize || rec.originalIconSize;
        } catch (_e) {
            // Actor may already be disposed.
        }
    }

    _restoreAllCrispIcons() {
        for (const stIcon of [...this._crispIcons.keys()])
            this._restoreCrispIcon(stIcon);
    }

    _resetAllTransforms() {
        for (const actor of this._touchedActors) {
            try {
                actor.scale_x = 1;
                actor.scale_y = 1;
                actor.translation_x = 0;
                actor.translation_y = 0;
                const origPivot = this._originalPivots.get(actor);
                if (origPivot)
                    actor.set_pivot_point(origPivot.x, origPivot.y);
            } catch (_e) {
                // Actor might have been destroyed in between.
            }
        }

        const bg = this._dash?._background;
        if (bg) {
            try {
                bg.scale_x = 1;
                bg.scale_y = 1;
                bg.translation_x = 0;
                bg.translation_y = 0;
                if (this._savedBackgroundPivot)
                    bg.set_pivot_point(this._savedBackgroundPivot.x, this._savedBackgroundPivot.y);
            } catch (_e) {
                // Ignore if already destroyed.
            }
        }
    }

    destroy(dockDisposing = false) {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._refreshIdleId) {
            GLib.source_remove(this._refreshIdleId);
            this._refreshIdleId = 0;
        }

        // 1. Stop timeline
        if (this._timeline) {
            if (this._timelineFrameId) {
                this._timeline.disconnect(this._timelineFrameId);
                this._timelineFrameId = 0;
            }
            this._timeline.stop();
            this._timeline = null;
        }

        // 2. Always disconnect external signals (Main.overview, ThemeContext)
        for (const {obj, id} of this._externalSignals) {
            try {
                obj.disconnect(id);
            } catch (_e) {
                // Ignore.
            }
        }
        this._externalSignals = [];

        if (dockDisposing) {
            // The dock actor subtree is already being disposed by Dash to Dock.
            this._detachShowAppsMenu(true);
            this._signals = [];
            this._clickHandlers.clear();
            this._bounces.clear();
            this._crispIcons.clear();
            this._touchedActors.clear();
            this._originalPivots.clear();
            this._savedClipStates.clear();
            this._dock = null;
            this._dash = null;
            this._dockManager = null;
            return;
        }

        // 3. Disconnect dock-owned signals and remove Show Apps menu entry
        this._detachShowAppsMenu(false);
        for (const {obj, id} of this._signals) {
            try {
                obj.disconnect(id);
            } catch (_e) {
                // Ignore already-destroyed objects.
            }
        }
        this._signals = [];

        for (const [item, rec] of this._clickHandlers) {
            if (rec.button) {
                try {
                    if (rec.signalId)
                        rec.button.disconnect(rec.signalId);
                    if (rec.menuStateId)
                        rec.button.disconnect(rec.menuStateId);
                    if (rec.buttonDestroyId)
                        rec.button.disconnect(rec.buttonDestroyId);
                } catch (_e) {
                    // Ignore.
                }
            }
            if (rec.menu) {
                try {
                    if (rec.menuActivateId)
                        rec.menu.disconnect(rec.menuActivateId);
                    if (rec.menuDestroyId && rec.menu.actor)
                        rec.menu.actor.disconnect(rec.menuDestroyId);
                } catch (_e) {
                    // Ignore.
                }
            }
            if (rec.destroyId) {
                try {
                    item.disconnect(rec.destroyId);
                } catch (_e) {
                    // Ignore.
                }
            }
        }
        this._clickHandlers.clear();
        this._bounces.clear();

        // 4. Reset all GPU transforms & high-res icon overrides
        this._resetAllTransforms();
        for (const [actor, rec] of this._originalPivots) {
            if (rec.destroyId) {
                try {
                    actor.disconnect(rec.destroyId);
                } catch (_e) {
                    // Ignore.
                }
            }
        }
        this._restoreAllCrispIcons();
        this._touchedActors.clear();
        this._originalPivots.clear();

        // 5. Restore original clipping and offscreen redirect settings
        for (const [actor, state] of this._savedClipStates) {
            try {
                if (state.destroyId)
                    actor.disconnect(state.destroyId);
                actor.clip_to_allocation = state.clipToAllocation;
                if (state.hasClipToView)
                    actor.clip_to_view = state.clipToView;
            } catch (_e) {
                // Ignore.
            }
        }
        this._savedClipStates.clear();

        try {
            if (this._dash?._scrollView?.has_clip)
                this._dash._scrollView.remove_clip();
        } catch (_e) {
            // Ignore.
        }

        try {
            if (this._dash && this._savedOffscreenRedirect !== null)
                this._dash.offscreen_redirect = this._savedOffscreenRedirect;
        } catch (_e) {
            // Ignore.
        }

        // Let DashSlideContainer recompute its native clip cleanly
        try {
            this._dock?._slider?.queue_relayout();
        } catch (_e) {
            // Ignore.
        }

        this._dock = null;
        this._dash = null;
        this._dockManager = null;
    }
}

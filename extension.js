import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PointerWatcher from 'resource:///org/gnome/shell/ui/pointerWatcher.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const EDGE_BARRIER_THRESHOLD  = 10;
const EDGE_BARRIER_TIMEOUT_MS = 1000;

// Hardware GPU projective trapezoid via Clutter.Actor.set_transform(Graphene.Matrix).
// Zero Clutter.DeformEffect / OffscreenEffect FBOs → zero stale-cache flicker, crisp text,
// exact card-width taper (never diluted by drop-shadow padding), icons/badges stay flat.
class StagePerspectiveController {
    constructor(actor, params = {}) {
        this._actor = actor;
        this._pos = params.pos ?? 'left';
        this._taper = params.taper ?? 0.16;
        this._refW = Math.max(40, params.refW ?? 120);
        this._strength = params.strength ?? 1.0;
        this._animSpeed = params.animSpeed ?? 1.0;
        this._timeline = null;
        this._newFrameId = 0;
        this._completedId = 0;
        this._fromStrength = this._strength;
        this._toStrength = this._strength;

        if (this._pos === 'right')
            actor.set_pivot_point(1.0, 0.5);
        else if (this._pos === 'bottom')
            actor.set_pivot_point(0.5, 0.5);
        else
            actor.set_pivot_point(0.0, 0.5);

        this._apply();
    }

    _apply() {
        if (!this._actor) return;
        const t = this._taper * this._strength;
        if (t <= 0.0005 || this._pos === 'bottom') {
            this._actor.set_transform(null);
            return;
        }
        const zRatio = 1.0 / (1.0 - t) - 1.0;
        const xScale = 1.0 + t * 0.55;
        const k = (this._pos === 'right' ? -1.0 : 1.0) * (zRatio / this._refW);
        const m = new Graphene.Matrix();
        m.init_from_float([
            xScale, 0, 0, k,
            0,      1, 0, 0,
            0,      0, 1, 0,
            0,      0, 0, 1,
        ]);
        this._actor.set_transform(m);
    }

    destroyTimeline() {
        if (this._timeline) {
            try {
                if (this._newFrameId) this._timeline.disconnect(this._newFrameId);
                if (this._completedId) this._timeline.disconnect(this._completedId);
                this._timeline.stop();
            } catch (_) {}
            this._newFrameId = 0;
            this._completedId = 0;
            this._timeline = null;
        }
    }

    animateTo(target, durationMs = 220) {
        const clamped = Math.max(0.0, Math.min(1.0, target));
        if (Math.abs(clamped - this._toStrength) < 0.001 && this._timeline) return;
        this.destroyTimeline();
        if (Math.abs(clamped - this._strength) < 0.001) {
            this._toStrength = clamped;
            this._apply();
            return;
        }
        if (!this._actor) {
            this._strength = clamped;
            this._toStrength = clamped;
            return;
        }
        this._fromStrength = this._strength;
        this._toStrength = clamped;
        const dur = Math.max(100, Math.round(durationMs * this._animSpeed));
        const tl = new Clutter.Timeline({ actor: this._actor, duration: dur });
        this._timeline = tl;
        this._newFrameId = tl.connect('new-frame', (source) => {
            const p = source.get_progress();
            const eased = 1.0 - Math.pow(1.0 - p, 3);
            this._strength = this._fromStrength + (this._toStrength - this._fromStrength) * eased;
            this._apply();
        });
        this._completedId = tl.connect('completed', () => {
            this._strength = this._toStrength;
            this.destroyTimeline();
            this._apply();
        });
        tl.start();
    }
}

const BASE_GRID_W     = 140;
const BASE_GRID_H     = 94;
const BASE_ICON_SIZE  = 42;
const ICON_OVL        = 20;
const PAD_H           = 12;

// Apple CoreAnimation-style critically damped spring curve (ω = 7.2, zero overshoot)
// High initial launch velocity + silky asymptotic settle into final frame bounds.
const SPRING_OMEGA = 7.2;
const SPRING_NORM  = 1.0 - (1.0 + SPRING_OMEGA) * Math.exp(-SPRING_OMEGA);
function appleSpring(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const x = SPRING_OMEGA * u;
    return (1.0 - (1.0 + x) * Math.exp(-x)) / SPRING_NORM;
}

function drawRoundedRectPath(cr, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}
// R is now computed dynamically per monitor in _computeGeo()
const MAX_ANGLE       = 52;
const SCROLL_FRICTION = 0.82;
const SCROLL_MIN_VEL  = 0.005;
const DRAG_THRESHOLD  = 18;
const GHOST_SIZE      = 100;

// Close button constants
const CLOSE_BTN_SIZE  = 22;
const CLOSE_BTN_MARGIN = 6;

const KEYBINDINGS = [
    'keybinding-toggle',
    'keybinding-next',
    'keybinding-prev',
    'keybinding-activate',
    'keybinding-close',
    'keybinding-toggle-stage-manager',
];

const StageManagerToggle = GObject.registerClass(
class StageManagerToggle extends QuickSettings.QuickToggle {
    _init(settings) {
        super._init({
            title: '台前调度',
            iconName: 'view-paged-symbolic',
            toggleMode: true,
        });
        this._settings = settings;
        settings.bind(
            'stage-manager-enabled',
            this,
            'checked',
            Gio.SettingsBindFlags.DEFAULT
        );
    }

    setSubtitleText(text) {
        this.subtitle = text || null;
    }
});

const StageManagerIndicator = GObject.registerClass(
class StageManagerIndicator extends QuickSettings.SystemIndicator {
    _init(settings) {
        super._init();
        this.toggle = new StageManagerToggle(settings);
        this.quickSettingsItems.push(this.toggle);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => {
            try { item.destroy(); } catch (_) {}
        });
        this.quickSettingsItems = [];
        this.toggle = null;
        super.destroy();
    }
});

export default class StageArc extends Extension {

    enable() {
        this._monitor     = this._pickMonitor();
        this._isVisible   = false;
        this._persistMode = false;
        this._hideTimer   = null;
        this._pollId      = null;
        this._persistId   = null;
        this._focusSig    = null;
        this._refreshTo   = null;
        this._settingsSig = null;
        this._physicsId   = null;
        this._groups      = [];
        this._offset      = 0;
        this._velocity    = 0;
        this._containers  = [];
        this._windowMap   = new Map();
        this._groupStates = new Map();
        this._panel       = null;
        this._edge        = null;

        this._overviewShowSig = null;
        this._overviewHideSig = null;
        this._monitorSig      = null;
        this._dragging      = false;
        this._dragGroup     = null;
        this._dragGhost     = null;
        this._dragStartX    = 0;
        this._dragStartY    = 0;
        this._dragCandidate = null;

        this._runtimeMergeMap = new Map(); // pure in-memory temporary cross-app merges
        this._mruKeys       = [];          // MRU group keys (index 0 = most recently parked)
        this._stageParkedWins = new Set(); // windows parked in sidebar by Stage Manager (vs manual minimize)
        this._nudgedWins    = new WeakSet(); // windows already given one-time sidebar-avoidance nudge
        this._desktopRevealWins = null;    // Set<MetaWindow> parked by empty-desktop click
        this._desktopSidebarReceded = false;
        this._desktopSidebarHideDelayTo = null;
        this._desktopClickDown  = null;
        this._desktopClickSig   = null;
        this._desktopRestoreTo  = null;
        this._desktopFocusPollId = null;
        this._desktopPollHeld   = false;
        this._desktopPollPress  = null;
        this._grabBeginSig      = null;
        this._grabEndSig        = null;
        this._unmergeDragWin    = null;
        this._unmergeDragAppId  = null;
        this._unmergeDropIndicator = null;
        this._unmergeDropActive = false;
        this._demandsAttentionSig = null;
        this._lastFocusedStageAppId = null;
        this._manualFadeGuard   = false;
        this._manualFadeTo      = null;
        this._manualFadeInWinIds = new Set();
        this._prevCardScreenY   = null;
        this._externalSwitchGuard = false;
        this._vertOffset    = 0;   // vertical mode scroll offset (index float)
        this._vertVelocity  = 0;
        this._contextMenu   = null;
        this._tooltip       = null;
        this._tooltipTimer  = null;

        this._orderMap = new Map(); // group_key → order index
        this._slotOrder = new Map(); // in-memory swap-in-place slot order (used when mru-ordering is off)
        this._adjustingReserveSet = new Set();
        this._suppressedMinimize = new Set();
        this._suppressedUnminimize = new Map(); // win → { rect, startTilt }
        this._silentUnminimize = new Set();     // win → strip Magic Lamp & show cleanly without 3D sidebar flight
        this._qsIndicator = null;
        this._excludedAppsSet = new Set();
        this._companionRules = { pairs: [], globalChildren: new Set() };
        this._freshlyCreatedWins = new WeakSet();
        this._stageEnabled = true;
        this._showQuickToggle = true;
        this._autoArrangeMerged = false;
        this._keepSecondaryOnStage = true;
        this._outgoingAnims = new Map(); // win → { tl, newFrameId, completedId, actor, shadow, shadowVis }
        this._incomingAnims = new Map(); // win → { tl, newFrameId, completedId, actor, shadow, shadowVis }
        this._pendingMinimizeFinalizers = new Map(); // win → { finalize, cancel }
        this._justLandedWinIds = null;
        this._incomingAnimCount = 0;
        this._isSwitching = false;
        this._wmMinAfterSig = null;
        this._wmUnminAfterSig = null;
        this._sizeChangedSig = null;
        this._persistCheckTo = null;
        this._switchRefreshTo = null;
        this._pressureBarrier = null;
        this._pressureBarrierSig = 0;
        this._barrier = null;
        this._edgeFallbackWatch = null;
        this._unredirectDisabled = false;
        this._lastRenderSig = null;
        this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        this._colorSchemeSig = this._interfaceSettings.connect('changed::color-scheme', () => {
            this._lastRenderSig = null;
            if (this._isVisible) this._refresh(true);
        });

        this._settings = this.getSettings();
        this._loadOrderMap();
        this._loadConfig();
        this._buildUI();
        this._setupQuickSettings();
        this._installWmBypass();
        this._installDragUnmerge();
        this._installDesktopClick();
        this._startPolls();
        this._setupKeybindings();

        this._focusSig = global.display.connect('notify::focus-window', () => {
            if (!this._stageEnabled) return;
            this._trackFocus();
            const focused = global.display.get_focus_window();

            // Issue #1 (Wayland DING): Clicking empty desktop routes pointer events straight to DING's
            // Wayland client surface (bypassing global.stage captured-event) and shifts focus to DING.
            if (this._clickDesktopToReveal && this._activateMode === 'focus' &&
                !this._isSwitching && !this._externalSwitchGuard && !this._manualFadeGuard &&
                !Main.overview.visible && !Main.overview.animationInProgress &&
                focused && this._isDesktopWindow(focused)) {
                this._onDesktopFocused();
                return;
            }

            // Phase 3: Link external focus switches (Alt+Tab / Dock clicking an already-unminimized group)
            if (this._interceptSystemSwitch && this._activateMode === 'focus' &&
                !this._isSwitching && !this._externalSwitchGuard &&
                !Main.overview.visible && !Main.overview.animationInProgress &&
                focused && this._isStageManageableWindow(focused) && !focused.minimized) {
                if (this._freshlyCreatedWins.has(focused))
                    this._maybeCoStageSecondaryWindow(focused);
                this._clearDesktopRevealState(true);
                const ws = global.workspace_manager.get_active_workspace();
                if (ws && focused.get_workspace?.() === ws) {
                    const targetGroup = this._getGroupForWindow(focused, ws);
                    if (targetGroup && targetGroup.windows.length > 0) {
                        const keepSet = new Set(targetGroup.windows);
                        // Wake any parked sibling/merged windows belonging to the newly focused group
                        const container = this._containers.find(c => c._groupRef?.key === targetGroup.key) ?? null;
                        const srcRect = container ? this._getGroupRect(container._groupRef) : this._getFallbackSidebarRect();
                        const startTilt = container?._grid?._perspEffect?._strength ?? 1.0;
                        let wokePartner = false;
                        targetGroup.windows.forEach(w => {
                            if (w !== focused && w.minimized && this._stageParkedWins.has(w)) {
                                this._stageParkedWins.delete(w);
                                this._suppressedUnminimize.set(w, { rect: srcRect, startTilt });
                                w.unminimize();
                                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                                    this._suppressedUnminimize?.delete(w);
                                    return GLib.SOURCE_REMOVE;
                                });
                                w.raise();
                                wokePartner = true;
                            }
                        });
                        if (wokePartner) focused.raise();

                        const parked = this._parkOtherWindowsToSidebar(keepSet, ws, focused);
                        if (parked) return;
                    }
                }
            }

            if (this._isVisible && !this._isSwitching && !this._manualFadeGuard) {
                this._buildGroups();
                if (this._computeRenderSig() !== this._lastRenderSig) {
                    this._captureCardPositions();
                    this._redraw();
                }
            }
        });

        // Issue #5: Wake Stage-parked windows when single-instance launchers (e.g. Super+E for Files)
        // emit window-demands-attention instead of just shaking the Dock icon
        this._demandsAttentionSig = global.display.connect('window-demands-attention', (_d, win) => {
            this._handleWindowDemandsAttention(win);
        });

        // Live refresh, one-time gentle nudge, and smart stage switch when new windows open
        this._winCreatedSig = global.display.connect('window-created', (_d, win) => {
            if (!this._stageEnabled) return;
            // A newly launched manageable window (e.g. double-clicking a desktop icon) supersedes desktop-reveal restore
            if (win && !this._isDesktopWindow(win) && !win.skip_taskbar) {
                this._clearDesktopRevealState(true);
            }

            if (win) {
                // Evaluate secondary/companion co-staging synchronously at creation time (before focus moves)
                this._freshlyCreatedWins.add(win);
                this._maybeCoStageSecondaryWindow(win);

                const onNewWinReady = () => {
                    if (!win.get_compositor_private()) return;
                    if (this._freshlyCreatedWins.has(win)) {
                        this._maybeCoStageSecondaryWindow(win);
                        this._freshlyCreatedWins.delete(win);
                    }
                    // Phase 2: One-time gentle nudge clear of sidebar for unmaximized normal windows
                    this._maybeNudgeNewWindow(win);

                    // Phase 3: If an independent new app window opens on the active workspace, park the old stage
                    let parkedOld = false;
                    if (this._interceptSystemSwitch && this._activateMode === 'focus' &&
                        !this._isSwitching && !this._externalSwitchGuard &&
                        !Main.overview.visible && !Main.overview.animationInProgress &&
                        this._isStageManageableWindow(win) && !win.minimized) {
                        const ws = global.workspace_manager.get_active_workspace();
                        const focused = global.display.get_focus_window();
                        if (ws && win.get_workspace?.() === ws && (!focused || focused === win)) {
                            const newGroup = this._getGroupForWindow(win, ws);
                            if (newGroup && newGroup.windows.length > 0) {
                                parkedOld = this._parkOtherWindowsToSidebar(new Set(newGroup.windows), ws, win);
                            }
                        }
                    }

                    // Only refresh/check persistence once the new window is ready and didn't kick off a stage switch;
                    // avoids prematurely painting an unfocused brand-new window into the sidebar before focus lands.
                    if (!parkedOld) {
                        if (this._isVisible && !this._isSwitching && !this._manualFadeGuard) this._refresh();
                        this._schedulePersistenceCheck(180);
                    }
                };

                const actor = win.get_compositor_private();
                let handled = false;
                let actorAlive = Boolean(actor);
                let fallbackId = null;
                let ffId = 0;
                let destroyId = 0;
                const runOnce = () => {
                    if (handled) return;
                    handled = true;
                    if (fallbackId) { GLib.source_remove(fallbackId); fallbackId = null; }
                    if (actor && actorAlive) {
                        if (ffId) { try { actor.disconnect(ffId); } catch (_) {} ffId = 0; }
                        if (destroyId) { try { actor.disconnect(destroyId); } catch (_) {} destroyId = 0; }
                    }
                    onNewWinReady();
                };
                if (actor) {
                    try {
                        destroyId = actor.connect('destroy', () => {
                            actorAlive = false;
                            ffId = 0;
                            destroyId = 0;
                        });
                        ffId = actor.connect('first-frame', runOnce);
                    } catch (_) {
                        ffId = 0;
                        destroyId = 0;
                    }
                }
                fallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                    fallbackId = null;
                    runOnce();
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                if (this._isVisible && !this._isSwitching && !this._manualFadeGuard) this._refresh();
                this._schedulePersistenceCheck(250);
            }
        });
        this._restackedSig = global.display.connect('restacked', () => {
            if (this._isVisible && !this._isSwitching && !this._manualFadeGuard) this._refresh();
        });
        this._sizeChangedSig = global.window_manager.connect('size-changed', () => {
            this._schedulePersistenceCheck(40);
        });
        this._connectWorkspaceSignals();
        this._wsSwitchSig = global.workspace_manager.connect('active-workspace-changed', () => {
            this._disconnectWorkspaceSignals();
            this._connectWorkspaceSignals();
            this._prevCardScreenY = null;
            // Fade out old content, refresh, fade back in
            if (this._isVisible && this._containers.length > 0) {
                this._containers.forEach(c => c.ease({ opacity: 0, duration: 120, mode: Clutter.AnimationMode.EASE_IN_QUAD }));
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 130, () => {
                    this._refresh();
                    this._containers.forEach(c => {
                        c.opacity = 0;
                        c.ease({ opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                    });
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._refresh();
            }
        });

        this._overviewShowSig = Main.overview.connect('showing', () => {
            this._cancelDrag();
            this._closeContextMenu();
            if (this._isVisible) this._hidePanel();
        });
        this._overviewHideSig = Main.overview.connect('hidden', () => {
            this._checkPersistence();
        });

        this._monitorSig = Main.layoutManager.connect('monitors-changed', () => {
            this._monitor = this._pickMonitor();
            this._rebuild();
        });

        this._settingsSig = this._settings.connect('changed', (_s, key) => {
            if (key === 'order-map') {
                this._loadOrderMap();
                this._refresh();
            } else if (key === 'merge-map') {
                this._refresh();
            } else if (key === 'stage-manager-enabled') {
                let enabled = true;
                try { enabled = this._settings.get_boolean(key); } catch (_) { enabled = true; }
                this._setStageManagerEnabled(enabled);
            } else if (key === 'show-quick-settings-toggle') {
                try { this._showQuickToggle = this._settings.get_boolean(key); } catch (_) { this._showQuickToggle = true; }
                if (this._showQuickToggle) this._setupQuickSettings();
                else this._teardownQuickSettings();
            } else if (key === 'excluded-apps') {
                this._loadExcludedApps();
                this._releaseNewlyExcludedWindows();
                this._refresh(true);
            } else if (key === 'auto-arrange-merged') {
                try { this._autoArrangeMerged = this._settings.get_boolean(key); } catch (_) { this._autoArrangeMerged = false; }
            } else if (key === 'keep-secondary-windows-on-stage') {
                try { this._keepSecondaryOnStage = this._settings.get_boolean(key); } catch (_) { this._keepSecondaryOnStage = true; }
                this._refresh(true);
            } else if (key === 'companion-rules') {
                this._loadCompanionRules();
            } else if (key === 'desktop-reveal-sidebar-mode') {
                try { this._desktopRevealSidebarMode = this._settings.get_string(key); } catch (_) { this._desktopRevealSidebarMode = 'keep'; }
                if (this._isDesktopRevealActive()) {
                    this._applyDesktopRevealSidebarState(0);
                } else if (this._desktopSidebarReceded) {
                    this._restorePanelFromPeek(true);
                }
            } else if (KEYBINDINGS.includes(key)) {
                this._teardownKeybindings();
                this._setupKeybindings();
            } else {
                this._rebuild();
            }
        });

        this._refresh();

        // Initial persistence check after a short delay (GNOME needs time to settle)
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._checkPersistence();
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        this._cancelDrag();
        this._teardownQuickSettings();
        this._teardownKeybindings();
        this._teardownWmBypass();
        this._teardownDragUnmerge();
        this._teardownDesktopClick();
        this._isSwitching = false;
        this._externalSwitchGuard = false;
        this._cancelAllStageAnims();
        this._stageParkedWins.clear();
        this._runtimeMergeMap.clear();
        this._mruKeys = [];
        this._destroyEdgeTrigger();
        this._restoreUnredirect();
        if (this._switchRefreshTo) { GLib.source_remove(this._switchRefreshTo); this._switchRefreshTo = null; }
        if (this._persistCheckTo)  { GLib.source_remove(this._persistCheckTo);  this._persistCheckTo  = null; }
        this._closeContextMenu();
        this._hideTooltip();
        if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }

        if (this._overviewShowSig) { Main.overview.disconnect(this._overviewShowSig); this._overviewShowSig = null; }
        if (this._overviewHideSig)  { Main.overview.disconnect(this._overviewHideSig);  this._overviewHideSig = null; }
        if (this._monitorSig)       { Main.layoutManager.disconnect(this._monitorSig);  this._monitorSig      = null; }
        if (this._settingsSig) { this._settings.disconnect(this._settingsSig); this._settingsSig = null; }
        if (this._colorSchemeSig && this._interfaceSettings) {
            this._interfaceSettings.disconnect(this._colorSchemeSig);
            this._colorSchemeSig = null;
        }
        this._interfaceSettings = null;
        if (this._focusSig)    { global.display.disconnect(this._focusSig);    this._focusSig = null; }
        if (this._demandsAttentionSig) { global.display.disconnect(this._demandsAttentionSig); this._demandsAttentionSig = null; }
        if (this._manualFadeTo) { GLib.source_remove(this._manualFadeTo); this._manualFadeTo = null; }
        this._manualFadeGuard = false;
        this._manualFadeInWinIds.clear();
        if (this._winCreatedSig) { global.display.disconnect(this._winCreatedSig); this._winCreatedSig = null; }
        if (this._restackedSig) { global.display.disconnect(this._restackedSig); this._restackedSig = null; }
        if (this._sizeChangedSig) { global.window_manager.disconnect(this._sizeChangedSig); this._sizeChangedSig = null; }
        if (this._wsSwitchSig) { global.workspace_manager.disconnect(this._wsSwitchSig); this._wsSwitchSig = null; }
        this._disconnectWorkspaceSignals();
        if (this._pollId)      { GLib.source_remove(this._pollId);    this._pollId = null; }
        if (this._persistId)   { GLib.source_remove(this._persistId); this._persistId = null; }
        if (this._refreshTo)   { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        if (this._hideTimer)   { GLib.source_remove(this._hideTimer); this._hideTimer = null; }
        if (this._hidePanelTimer) { GLib.source_remove(this._hidePanelTimer); this._hidePanelTimer = null; }
        if (this._physicsId)   { GLib.source_remove(this._physicsId); this._physicsId = null; }

        this._clearContainers();
        if (this._edge)  { this._edge.destroy();  this._edge = null; }
        if (this._panel) { this._panel.destroy(); this._panel = null; }

        this._settings = null;
    }

    // ── Workspace window signals ─────────────────────────────────────────────

    _connectWorkspaceSignals() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;
        this._wsWinAddedSig = ws.connect('window-added', () => {
            if (!this._stageEnabled || this._isSwitching || this._manualFadeGuard) return;
            this._refresh();
        });
        this._wsWinRemovedSig = ws.connect('window-removed', (_ws, removedWin) => {
            this._stageParkedWins?.delete(removedWin);
            if (!this._stageEnabled) return;
            // Animate the removed window's container shrinking and sliding out only if it was the last window in that group
            const container = this._containers.find(c => {
                return c._groupRef?.windows?.includes(removedWin);
            });
            const isLastInGroup = container && (container._groupRef?.windows?.length ?? 0) <= 1;
            if (isLastInGroup && this._isVisible && !this._isSwitching) {
                const slideX = this._pos === 'right' ? container._baseX + 30 : container._baseX - 30;
                container.ease({
                    x: slideX,
                    scale_x: 0.4, scale_y: 0.4,
                    opacity: 0,
                    duration: 240,
                    mode: Clutter.AnimationMode.EASE_IN_BACK,
                });
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._refresh();
            }
        });
        this._activeWs = ws;
    }

    _disconnectWorkspaceSignals() {
        if (this._activeWs) {
            if (this._wsWinAddedSig) { this._activeWs.disconnect(this._wsWinAddedSig); this._wsWinAddedSig = null; }
            if (this._wsWinRemovedSig) { this._activeWs.disconnect(this._wsWinRemovedSig); this._wsWinRemovedSig = null; }
            this._activeWs = null;
        }
    }

    // ── Temporary runtime merges & MRU ordering ───────────────────────────────

    _loadOrderMap() {
        try {
            const raw = this._settings.get_string('order-map');
            const obj = JSON.parse(raw);
            this._orderMap = new Map(Object.entries(obj).map(([k, v]) => [k, Number(v)]));
        } catch (_) {
            this._orderMap = new Map();
        }
    }

    _saveOrderMap() {
        const obj = Object.fromEntries(this._orderMap);
        this._settings.set_string('order-map', JSON.stringify(obj));
    }

    _promoteMruKey(key) {
        if (!key) return;
        const idx = this._mruKeys.indexOf(key);
        if (idx !== -1) this._mruKeys.splice(idx, 1);
        this._mruKeys.unshift(key);
    }

    _mergeApps(sourceAppId, targetAppId) {
        const targetKey = this._runtimeMergeMap.get(targetAppId) ?? targetAppId;
        const groupMembers = new Set([targetKey]);
        this._runtimeMergeMap.forEach((gKey, aId) => {
            if (gKey === targetKey) groupMembers.add(aId);
        });
        const sourceKey = this._runtimeMergeMap.get(sourceAppId) ?? sourceAppId;
        groupMembers.add(sourceAppId);
        this._runtimeMergeMap.forEach((gKey, aId) => {
            if (gKey === sourceKey) groupMembers.add(aId);
        });
        const newKey = [...groupMembers].sort().join('|');
        groupMembers.forEach(aId => this._runtimeMergeMap.set(aId, newKey));
    }

    _unmergeApp(appId) {
        this._runtimeMergeMap.delete(appId);

        // Rebuild group keys for remaining members so keys stay canonical
        const byOldKey = new Map();
        this._runtimeMergeMap.forEach((gKey, aId) => {
            if (!byOldKey.has(gKey)) byOldKey.set(gKey, []);
            byOldKey.get(gKey).push(aId);
        });
        this._runtimeMergeMap.clear();
        byOldKey.forEach(members => {
            if (members.length <= 1) return;
            const newKey = [...members].sort().join('|');
            members.forEach(aId => this._runtimeMergeMap.set(aId, newKey));
        });
    }

    _purgeRuntimeMerges(liveAppIds) {
        if (this._runtimeMergeMap.size === 0) return;
        const byOldKey = new Map();
        this._runtimeMergeMap.forEach((gKey, aId) => {
            if (!liveAppIds.has(aId)) return;
            if (!byOldKey.has(gKey)) byOldKey.set(gKey, []);
            byOldKey.get(gKey).push(aId);
        });
        this._runtimeMergeMap.clear();
        byOldKey.forEach(members => {
            if (members.length <= 1) return;
            const newKey = [...members].sort().join('|');
            members.forEach(aId => this._runtimeMergeMap.set(aId, newKey));
        });
    }

    // ── Config ────────────────────────────────────────────────────────────────

    _loadConfig() {
        const s   = this._settings;
        const pct = s.get_int('thumbnail-size') / 100;

        this._gW         = Math.round(BASE_GRID_W * pct);
        this._gH         = Math.round(BASE_GRID_H * pct);
        this._iS         = Math.round(BASE_ICON_SIZE * pct);
        this._panelSize  = Math.ceil(this._gW * 1.12 + PAD_H * 2);
        this._cxOffset   = PAD_H + this._gW / 2;
        this._angleStep  = s.get_int('angle-step');
        this._hideDelay  = s.get_int('hide-delay');
        this._scrollStep = this._mapSpeed(s.get_int('scroll-speed'));
        this._pos        = s.get_string('panel-position');
        this._layoutMode = s.get_string('layout-mode');
        this._persistEnabled = s.get_boolean('persistent-mode');
        try { this._vertSpacing = s.get_int('vert-spacing'); } catch (_) { this._vertSpacing = 6; }
        try { this._showCloseBtn = s.get_boolean('show-close-button'); } catch (_) { this._showCloseBtn = true; }
        try { this._showAppLabel = s.get_boolean('show-app-label'); } catch (_) { this._showAppLabel = true; }
        try { this._showPanelBg = s.get_boolean('show-panel-background'); } catch (_) { this._showPanelBg = true; }
        try { this._highlightActive = s.get_boolean('highlight-active'); } catch (_) { this._highlightActive = true; }
        try { this._closeBtnPos = s.get_string('close-button-position'); } catch (_) { this._closeBtnPos = 'right'; }
        try { this._maxGroups = s.get_int('max-recent-groups'); } catch (_) { this._maxGroups = 6; }
        try { this._inactiveTilt = s.get_int('inactive-tilt'); } catch (_) { this._inactiveTilt = 6; }
        try { this._inactiveScale = s.get_int('inactive-scale') / 100; } catch (_) { this._inactiveScale = 0.93; }
        try { this._activateMode = s.get_string('activate-mode'); } catch (_) { this._activateMode = 'raise'; }
        try { this._hideActiveGroup = s.get_boolean('hide-active-group'); } catch (_) { this._hideActiveGroup = true; }
        try { this._interceptSystemSwitch = s.get_boolean('intercept-system-switch'); } catch (_) { this._interceptSystemSwitch = true; }
        try { this._clickDesktopToReveal = s.get_boolean('click-desktop-to-reveal'); } catch (_) { this._clickDesktopToReveal = true; }
        try { this._desktopRevealSidebarMode = s.get_string('desktop-reveal-sidebar-mode'); } catch (_) { this._desktopRevealSidebarMode = 'keep'; }
        try { this._nudgeNewWindows = s.get_boolean('nudge-new-windows'); } catch (_) { this._nudgeNewWindows = true; }
        try { this._mruOrdering = s.get_boolean('mru-ordering'); } catch (_) { this._mruOrdering = true; }
        try { this._animSpeed = s.get_int('animation-speed') / 100; } catch (_) { this._animSpeed = 1.0; }
        try { this._showBadge = s.get_boolean('show-window-count'); } catch (_) { this._showBadge = true; }
        try { this._showTooltipEnabled = s.get_boolean('show-tooltip'); } catch (_) { this._showTooltipEnabled = true; }
        try { this._panelMargin = s.get_int('panel-margin'); } catch (_) { this._panelMargin = 8; }
        try { this._multiMonMode = s.get_string('multi-monitor-mode'); } catch (_) { this._multiMonMode = 'single'; }
        try { this._reserveSpace = s.get_boolean('reserve-screen-space'); } catch (_) { this._reserveSpace = false; }
        try { this._stageEnabled = s.get_boolean('stage-manager-enabled'); } catch (_) { this._stageEnabled = true; }
        try { this._showQuickToggle = s.get_boolean('show-quick-settings-toggle'); } catch (_) { this._showQuickToggle = true; }
        try { this._autoArrangeMerged = s.get_boolean('auto-arrange-merged'); } catch (_) { this._autoArrangeMerged = false; }
        try { this._keepSecondaryOnStage = s.get_boolean('keep-secondary-windows-on-stage'); } catch (_) { this._keepSecondaryOnStage = true; }
        this._loadExcludedApps();
        this._loadCompanionRules();
        this._geo        = this._computeGeo();
    }

    _normalizeAppToken(raw) {
        const low = String(raw ?? '').trim().toLowerCase();
        if (!low) return '';
        return low.endsWith('.desktop') ? low.slice(0, -8) : low;
    }

    _getWindowIdentifiers(win) {
        const ids = new Set();
        if (!win) return ids;
        const add = (val) => {
            const low = String(val ?? '').trim().toLowerCase();
            if (!low) return;
            ids.add(low);
            if (low.endsWith('.desktop')) ids.add(low.slice(0, -8));
        };
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        add(app?.get_id?.());
        add(win.get_wm_class?.());
        add(win.get_wm_class_instance?.());
        add(win.get_gtk_application_id?.());
        return ids;
    }

    _loadCompanionRules() {
        const pairs = [];
        const globalChildren = new Set();
        try {
            const list = this._settings?.get_strv('companion-rules') ?? [];
            list.forEach(entry => {
                const text = String(entry ?? '').trim();
                if (!text) return;
                const arrowMatch = text.match(/^(.*?)\s*(?:->|=>|→)\s*(.+)$/);
                if (arrowMatch) {
                    const parent = this._normalizeAppToken(arrowMatch[1]);
                    const child = this._normalizeAppToken(arrowMatch[2]);
                    if (parent && child) pairs.push({ parent, child });
                } else {
                    const child = this._normalizeAppToken(text);
                    if (child) globalChildren.add(child);
                }
            });
        } catch (_) {}
        this._companionRules = { pairs, globalChildren };
    }

    _maybeCoStageSecondaryWindow(win) {
        if (!this._stageEnabled || !this._keepSecondaryOnStage || this._activateMode !== 'focus')
            return false;
        if (!win || win.minimized || !this._isStageManageableWindow(win))
            return false;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws || (win.get_workspace?.() && win.get_workspace() !== ws))
            return false;

        const tracker = Shell.WindowTracker.get_default();
        const newApp = tracker.get_window_app(win);
        if (!newApp) return false; // Wait for Wayland app_id/wm_class to populate on focus/first-frame

        // Valid app resolved — consume fresh marker so future manual switches behave normally
        this._freshlyCreatedWins.delete(win);

        const newAppId = newApp.get_id();
        if (!newAppId) return false;

        const stageWins = ws.list_windows().filter(w =>
            w !== win && !w.minimized && this._isStageManageableWindow(w)
        );
        if (stageWins.length === 0) return false;

        // Already same app or already in the same runtime merge group as an on-stage window
        const newKey = this._runtimeMergeMap.get(newAppId) ?? newAppId;
        const alreadyCoStaged = stageWins.some(w => {
            const wa = tracker.get_window_app(w);
            if (!wa) return false;
            const wk = this._runtimeMergeMap.get(wa.get_id()) ?? wa.get_id();
            return wk === newKey;
        });
        if (alreadyCoStaged) return false;

        // Prefer currently focused on-stage window, otherwise topmost on-stage window
        const focused = global.display.get_focus_window();
        const primaryStageWin = (focused && stageWins.includes(focused))
            ? focused
            : stageWins[stageWins.length - 1];
        const primaryStageAppId = tracker.get_window_app(primaryStageWin)?.get_id?.() ?? null;

        let targetStageAppId = null;

        // 1. Same-process secondary window (e.g. detached inspector / tool / sub-window with distinct WM_CLASS)
        const newPid = win.get_pid?.() ?? 0;
        if (newPid > 0) {
            const samePidWin = stageWins.find(w => (w.get_pid?.() ?? 0) === newPid);
            if (samePidWin)
                targetStageAppId = tracker.get_window_app(samePidWin)?.get_id?.() ?? null;
        }

        const newIds = this._getWindowIdentifiers(win);

        // 2. Built-in GNOME system secondary windows (e.g. Extension Preferences opened from Extension Manager or sidebar)
        if (!targetStageAppId && primaryStageAppId) {
            if (newIds.has('org.gnome.shell.extensions') || newIds.has('org.gnome.extensions'))
                targetStageAppId = primaryStageAppId;
        }

        // 3. User-configured companion rules: "parent -> child" (targeted) or "child" (global companion)
        if (!targetStageAppId && this._companionRules) {
            for (const rule of this._companionRules.pairs) {
                if (!newIds.has(rule.child)) continue;
                const matchedParent = stageWins.find(w => this._getWindowIdentifiers(w).has(rule.parent));
                if (matchedParent) {
                    targetStageAppId = tracker.get_window_app(matchedParent)?.get_id?.() ?? null;
                    if (targetStageAppId) break;
                }
            }
            if (!targetStageAppId && primaryStageAppId) {
                for (const id of newIds) {
                    if (this._companionRules.globalChildren.has(id)) {
                        targetStageAppId = primaryStageAppId;
                        break;
                    }
                }
            }
        }

        if (!targetStageAppId || targetStageAppId === newAppId) return false;

        this._mergeApps(newAppId, targetStageAppId);
        return true;
    }

    _loadExcludedApps() {
        this._excludedAppsSet = new Set();
        try {
            const list = this._settings?.get_strv('excluded-apps') ?? [];
            list.forEach(entry => {
                const norm = String(entry ?? '').trim().toLowerCase();
                if (!norm) return;
                this._excludedAppsSet.add(norm);
                if (norm.endsWith('.desktop'))
                    this._excludedAppsSet.add(norm.slice(0, -8));
            });
        } catch (_) {}
    }

    _addExcludedApp(rawId) {
        const clean = String(rawId ?? '').trim();
        if (!clean || !this._settings) return;
        const cur = this._settings.get_strv('excluded-apps') ?? [];
        const low = clean.toLowerCase();
        if (cur.some(x => x.trim().toLowerCase() === low)) return;
        this._settings.set_strv('excluded-apps', [...cur, clean]);
    }

    _removeExcludedApp(rawId) {
        const clean = String(rawId ?? '').trim().toLowerCase();
        if (!clean || !this._settings) return;
        const cur = this._settings.get_strv('excluded-apps') ?? [];
        const next = cur.filter(x => x.trim().toLowerCase() !== clean);
        if (next.length !== cur.length)
            this._settings.set_strv('excluded-apps', next);
    }

    _isExcludedWindow(win) {
        if (!win) return false;
        // Auto-exclude floating Picture-in-Picture windows so video overlays stay on stage
        if (win.is_above?.()) {
            const title = (win.get_title?.() ?? '').trim();
            if (/^(picture[- ]in[- ]picture|画中画)$/i.test(title))
                return true;
        }
        if (!this._excludedAppsSet || this._excludedAppsSet.size === 0) return false;

        const candidates = [];
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        const appId = app?.get_id?.();
        if (appId) {
            const low = appId.toLowerCase();
            candidates.push(low);
            if (low.endsWith('.desktop')) candidates.push(low.slice(0, -8));
        }
        const wmClass = win.get_wm_class?.();
        if (wmClass) candidates.push(wmClass.toLowerCase());
        const wmInst = win.get_wm_class_instance?.();
        if (wmInst) candidates.push(wmInst.toLowerCase());
        const gtkId = win.get_gtk_application_id?.();
        if (gtkId) candidates.push(gtkId.toLowerCase());

        return candidates.some(c => this._excludedAppsSet.has(c));
    }

    _releaseNewlyExcludedWindows() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;
        const toRelease = ws.list_windows().filter(w =>
            w.get_compositor_private() && this._isExcludedWindow(w) &&
            (this._stageParkedWins.has(w) || w.minimized)
        );
        if (toRelease.length === 0) return;

        this._externalSwitchGuard = true;
        toRelease.forEach(w => {
            this._stageParkedWins.delete(w);
            if (w.minimized) {
                this._silentUnminimize.add(w);
                w.unminimize();
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._silentUnminimize?.delete(w);
                    return GLib.SOURCE_REMOVE;
                });
            }
            w.raise();
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._externalSwitchGuard = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Quick Settings Master Toggle (GNOME Control Center) ──────────────────

    _setupQuickSettings() {
        this._teardownQuickSettings();
        if (!this._showQuickToggle || !this._settings) return;
        try {
            const qs = Main.panel?.statusArea?.quickSettings;
            if (!qs || typeof qs.addExternalIndicator !== 'function') return;
            this._qsIndicator = new StageManagerIndicator(this._settings);
            qs.addExternalIndicator(this._qsIndicator);
            this._updateQuickSettingsSubtitle();
        } catch (e) {
            console.error('[nexstage] failed to setup Quick Settings toggle:', e.message);
        }
    }

    _teardownQuickSettings() {
        if (this._qsIndicator) {
            try { this._qsIndicator.destroy(); } catch (_) {}
            this._qsIndicator = null;
        }
    }

    _updateQuickSettingsSubtitle() {
        const toggle = this._qsIndicator?.toggle;
        if (!toggle) return;
        if (!this._stageEnabled) {
            toggle.setSubtitleText('已暂停');
            return;
        }
        const n = this._groups?.length ?? 0;
        toggle.setSubtitleText(n > 0 ? `${n} 个后台分组` : null);
    }

    _setStageManagerEnabled(enabled) {
        const next = Boolean(enabled);
        if (this._stageEnabled === next) {
            this._updateQuickSettingsSubtitle();
            return;
        }
        this._stageEnabled = next;

        if (!next) {
            // Pause Stage Manager cleanly without disabling the extension
            this._cancelDrag();
            this._hideTooltip(true);
            this._closeContextMenu();
            this._clearDesktopRevealState(false);
            this._cancelAllStageAnims();
            this._isSwitching = false;
            this._manualFadeGuard = false;
            this._persistMode = false;
            if (this._switchRefreshTo) { GLib.source_remove(this._switchRefreshTo); this._switchRefreshTo = null; }
            if (this._persistCheckTo)  { GLib.source_remove(this._persistCheckTo);  this._persistCheckTo  = null; }
            if (this._refreshTo)       { GLib.source_remove(this._refreshTo);       this._refreshTo       = null; }

            // Restore all Stage-parked windows smoothly back onto desktop without Magic Lamp storm
            const focused = global.display.get_focus_window();
            const parked = [...this._stageParkedWins].filter(w => w?.get_compositor_private?.());
            this._stageParkedWins.clear();
            this._runtimeMergeMap.clear();

            if (parked.length > 0) {
                this._externalSwitchGuard = true;
                parked.forEach(w => {
                    if (w.minimized) {
                        this._silentUnminimize.add(w);
                        w.unminimize();
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                            this._silentUnminimize?.delete(w);
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                });
                if (focused && !focused.minimized && focused.get_compositor_private()) {
                    try { focused.raise(); focused.activate(global.get_current_time()); } catch (_) {}
                }
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 160, () => {
                    this._externalSwitchGuard = false;
                    return GLib.SOURCE_REMOVE;
                });
            }

            if (this._isVisible) this._hidePanel();
            this._removeEdgeBarrier();
            this._teardownReserveSpace();
            this._restoreUnredirect();
            this._updateQuickSettingsSubtitle();
            return;
        }

        // Re-enable Stage Manager
        this._setupEdgeTrigger();
        this._setupReserveSpace();
        this._updateQuickSettingsSubtitle();

        // In focus mode, gently park non-focused manageable windows into sidebar like macOS Control Center toggle
        const ws = global.workspace_manager.get_active_workspace();
        if (this._activateMode === 'focus' && ws && !Main.overview.visible) {
            const visibleWins = ws.list_windows().filter(w => !w.minimized && this._isStageManageableWindow(w));
            let focused = global.display.get_focus_window();
            if (!focused || !visibleWins.includes(focused))
                focused = visibleWins[0] ?? null;
            if (focused && visibleWins.length > 1) {
                const targetGroup = this._getGroupForWindow(focused, ws);
                if (targetGroup && targetGroup.windows.length > 0) {
                    const parked = this._parkOtherWindowsToSidebar(new Set(targetGroup.windows), ws, focused);
                    if (parked) return;
                }
            }
        }
        this._refresh(true);
        this._schedulePersistenceCheck(120);
    }

    _mapSpeed(val) {
        return 0.01 + (val - 1) * (0.15 - 0.01) / 19;
    }

    _computeGeo() {
        const mon  = this._monitor;
        const PS   = this._panelSize;
        const CX   = this._cxOffset;

        const monIdx = Main.layoutManager.monitors.indexOf(mon);
        const wa     = Main.layoutManager.getWorkAreaForMonitor(monIdx >= 0 ? monIdx : 0);

        // Arc radius scales with workarea so proportions hold on any resolution.
        // Use the same formula for left and right so the arc looks identical on both sides.
        const R_side   = Math.round(wa.height * 0.48);
        const R_bottom = Math.round(wa.width  * 0.46);

        // Center of workarea, relative to monitor origin
        const waCY = wa.y - mon.y + wa.height / 2;
        const waCX = wa.x - mon.x + wa.width  / 2;

        // Hotspot strip length: 50% of the shorter workarea dimension (comfortable barrier zone)
        const hotLen = Math.round(Math.min(wa.height, wa.width) * 0.50);

        // Lateral panels: start at wa.y (below top bar) with wa.height so they
        // never overlap the shell bar and are never clipped at the bottom.
        const latY  = wa.y - mon.y;   // panel top, relative to mon.y
        const latH  = wa.height;

        switch (this._pos) {
            case 'right':
                return {
                    panelX: mon.x + mon.width,        panelY: mon.y + latY,
                    panelW: PS,                        panelH: latH,
                    visX:   mon.x + mon.width - PS,   visY:   mon.y + latY,
                    hidX:   mon.x + mon.width,         hidY:   mon.y + latY,
                    edgeX:  mon.x + mon.width - 4,
                    edgeY:  mon.y + waCY - hotLen / 2,
                    edgeW: 4, edgeH: hotLen,
                    // Arc center is off the right edge; items curve leftward into the panel
                    arcCX: PS - CX + R_side,
                    arcCY: waCY - latY,   // relative to panel top (which now starts at latY)
                    centerAngle: 180,
                    arcR: R_side,
                };
            case 'bottom':
                return {
                    panelX: mon.x,                    panelY: mon.y + mon.height,
                    panelW: mon.width,                 panelH: PS,
                    visX:   mon.x,                    visY:   mon.y + mon.height - PS,
                    hidX:   mon.x,                    hidY:   mon.y + mon.height,
                    edgeX:  mon.x + waCX - hotLen / 2,
                    edgeY:  mon.y + mon.height - 4,
                    edgeW: hotLen, edgeH: 4,
                    arcCX: waCX,
                    arcCY: PS - CX + R_bottom,
                    centerAngle: -90,
                    arcR: R_bottom,
                };
            default: // left
                return {
                    panelX: mon.x - PS,  panelY: mon.y + latY,
                    panelW: PS,          panelH: latH,
                    visX:   mon.x,       visY:   mon.y + latY,
                    hidX:   mon.x - PS,  hidY:   mon.y + latY,
                    edgeX:  mon.x,
                    edgeY:  mon.y + waCY - hotLen / 2,
                    edgeW: 4, edgeH: hotLen,
                    arcCX: CX - R_side,
                    arcCY: waCY - latY,   // relative to panel top
                    centerAngle: 0,
                    arcR: R_side,
                };
        }
    }

    // ── Unredirect & PressureBarrier (zero painted edge actors, flicker-free on Wayland) ──

    _disableUnredirect() {
        if (!this._unredirectDisabled) {
            if (Meta.disable_unredirect_for_display !== undefined)
                Meta.disable_unredirect_for_display(global.display);
            else if (global.compositor?.disable_unredirect !== undefined)
                global.compositor.disable_unredirect();
            this._unredirectDisabled = true;
        }
    }

    _restoreUnredirect() {
        if (this._unredirectDisabled) {
            if (Meta.enable_unredirect_for_display !== undefined)
                Meta.enable_unredirect_for_display(global.display);
            else if (global.compositor?.enable_unredirect !== undefined)
                global.compositor.enable_unredirect();
            this._unredirectDisabled = false;
        }
    }

    _maybeRestoreUnredirect() {
        if (!this._isVisible && !this._panel?.visible && this._outgoingAnims.size === 0 && this._incomingAnimCount === 0) {
            this._restoreUnredirect();
        }
    }

    _supportsBarriers() {
        if (typeof global.display.supports_extended_barriers === 'function')
            return global.display.supports_extended_barriers();
        return !!(global.backend.capabilities & Meta.BackendCapabilities.BARRIERS);
    }

    _setupEdgeTrigger() {
        this._destroyEdgeTrigger();

        if (this._supportsBarriers()) {
            this._pressureBarrier = new Layout.PressureBarrier(
                EDGE_BARRIER_THRESHOLD,
                EDGE_BARRIER_TIMEOUT_MS,
                Shell.ActionMode.NORMAL
            );
            this._pressureBarrierSig = this._pressureBarrier.connect('trigger', () => {
                if (!this._isVisible && !Main.overview.visible)
                    this._showPanel();
            });
            this._syncEdgeBarrier();
        } else {
            const watcher = PointerWatcher.getPointerWatcher();
            this._edgeFallbackWatch = watcher.addWatch(120, (x, y) => {
                if (this._isVisible || Main.overview.visible || !this._geo) return;
                const g = this._geo;
                const hit = x >= g.edgeX && x <= g.edgeX + g.edgeW &&
                            y >= g.edgeY && y <= g.edgeY + g.edgeH;
                if (hit) this._showPanel();
            });
        }
    }

    _removeEdgeBarrier() {
        if (this._barrier) {
            try {
                if (this._pressureBarrier)
                    this._pressureBarrier.removeBarrier(this._barrier);
                this._barrier.destroy();
            } catch (_) {}
            this._barrier = null;
        }
    }

    _syncEdgeBarrier() {
        this._removeEdgeBarrier();
        if (!this._pressureBarrier || !this._geo || !this._monitor) return;
        if (typeof this._pressureBarrier._reset === 'function')
            this._pressureBarrier._reset();
        this._pressureBarrier._isTriggered = false;

        // Only arm the barrier while panel is hidden and Stage Manager is enabled
        if (this._isVisible || !this._stageEnabled) return;

        const mon = this._monitor;
        const g = this._geo;
        let x1, y1, x2, y2, directions;
        if (this._pos === 'right') {
            x1 = mon.x + mon.width;
            x2 = x1;
            y1 = Math.max(mon.y + 1, Math.round(g.edgeY));
            y2 = Math.min(mon.y + mon.height - 1, Math.round(g.edgeY + g.edgeH));
            directions = Meta.BarrierDirection.NEGATIVE_X;
        } else if (this._pos === 'bottom') {
            x1 = Math.max(mon.x + 1, Math.round(g.edgeX));
            x2 = Math.min(mon.x + mon.width - 1, Math.round(g.edgeX + g.edgeW));
            y1 = mon.y + mon.height;
            y2 = y1;
            directions = Meta.BarrierDirection.NEGATIVE_Y;
        } else {
            x1 = mon.x;
            x2 = x1;
            y1 = Math.max(mon.y + 1, Math.round(g.edgeY));
            y2 = Math.min(mon.y + mon.height - 1, Math.round(g.edgeY + g.edgeH));
            directions = Meta.BarrierDirection.POSITIVE_X;
        }

        try {
            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1, y1, x2, y2,
                directions,
            });
            this._pressureBarrier.addBarrier(this._barrier);
        } catch (e) {
            console.error('[nexstage] failed to create Meta.Barrier:', e.message);
        }
    }

    _destroyEdgeTrigger() {
        this._removeEdgeBarrier();
        if (this._pressureBarrier) {
            if (this._pressureBarrierSig) {
                try { this._pressureBarrier.disconnect(this._pressureBarrierSig); } catch (_) {}
                this._pressureBarrierSig = 0;
            }
            try { this._pressureBarrier.destroy(); } catch (_) {}
            this._pressureBarrier = null;
        }
        if (this._edgeFallbackWatch) {
            try { this._edgeFallbackWatch.remove(); } catch (_) {}
            this._edgeFallbackWatch = null;
        }
    }

    _schedulePersistenceCheck(delayMs = 40) {
        if (this._persistCheckTo) GLib.source_remove(this._persistCheckTo);
        this._persistCheckTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._persistCheckTo = null;
            this._checkPersistence();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── UI ────────────────────────────────────────────────────────────────────

    _buildUI() {
        const geo = this._geo;

        const panelStyle = this._showPanelBg
            ? 'background-color: rgba(20, 20, 22, 0.65); '
              + 'border-radius: 16px; '
              + 'box-shadow: 0 4px 24px rgba(0,0,0,0.4); '
              + 'border: 1px solid rgba(255,255,255,0.06);'
            : 'background-color: transparent;';
        this._panel = new St.Widget({
            reactive: true,
            clip_to_allocation: false,
            opacity: 0,
            style: panelStyle,
            width: geo.panelW,
            height: geo.panelH,
        });
        this._panel.set_position(geo.panelX, geo.panelY);
        this._panel.hide(); // Hidden by default so zero chrome/clones interfere with fullscreen direct scanout
        Main.layoutManager.addChrome(this._panel, { trackFullscreen: true });

        this._edge = null;
        this._setupEdgeTrigger();

        this._setupReserveSpace();

        this._panel.connect('enter-event', () => {
            if (this._dragging) return;
            this._cancelHide();
            this._cancelDesktopSidebarDelay();
            if (this._desktopSidebarReceded)
                this._restorePanelFromPeek(true);
        });
        this._panel.connect('leave-event', () => { if (this._isVisible && !this._dragging) this._startHide(); });

        this._panel.connect('scroll-event', (_a, event) => {
            if (this._dragging) return Clutter.EVENT_STOP;
            if (this._layoutMode === 'vertical') {
                const dir = event.get_scroll_direction();
                if (dir === Clutter.ScrollDirection.DOWN) this._scrollVertical(1);
                else if (dir === Clutter.ScrollDirection.UP) this._scrollVertical(-1);
                return Clutter.EVENT_STOP;
            }
            this._handleScroll(event);
            return Clutter.EVENT_STOP;
        });
    }

    _setupReserveSpace() {
        this._teardownReserveSpace();
        if (!this._reserveSpace || !this._stageEnabled) return;

        this._reserveSigs = [];

        // Watch maximize events on all windows
        const connectWin = (win) => {
            if (!win || win.skip_taskbar) return;
            const handler = () => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                    this._adjustWindowForReserve(win);
                    return GLib.SOURCE_REMOVE;
                });
            };
            const sid1 = win.connect('notify::maximized-horizontally', handler);
            const sid2 = win.connect('notify::maximized-vertically', handler);
            this._reserveSigs.push({ obj: win, id: sid1 });
            this._reserveSigs.push({ obj: win, id: sid2 });
        };

        // Connect to existing windows
        const ws = global.workspace_manager.get_active_workspace();
        ws?.list_windows().forEach(win => {
            connectWin(win);
            this._adjustWindowForReserve(win);
        });

        // Connect to new windows
        const sid1 = global.display.connect('window-created', (_d, win) => {
            connectWin(win);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                this._adjustWindowForReserve(win);
                return GLib.SOURCE_REMOVE;
            });
        });
        this._reserveSigs.push({ obj: global.display, id: sid1 });
    }

    _adjustWindowForReserve(win) {
        if (!this._reserveSpace || !this._stageEnabled) return;
        if (!win || win.skip_taskbar || win.is_attached_dialog()) return;
        if (this._adjustingReserveSet.has(win)) return; // prevent re-entry per window
        if (win.is_fullscreen()) return;
        // GNOME 49+: get_maximized() removed, use properties instead
        const isMaximized = (win.maximized_horizontally && win.maximized_vertically)
            || (win.get_maximized?.() === Meta.MaximizeFlags.BOTH);
        if (!isMaximized) return;

        const mon = this._monitor;
        const PS = this._panelSize;

        const monIdx = Main.layoutManager.monitors.indexOf(mon);
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx >= 0 ? monIdx : 0);

        // Check if window is on this monitor
        const fr = win.get_frame_rect();
        const cx = fr.x + fr.width / 2;
        const cy = fr.y + fr.height / 2;
        if (cx < mon.x || cx >= mon.x + mon.width || cy < mon.y || cy >= mon.y + mon.height)
            return;

        let x = wa.x, y = wa.y, w = wa.width, h = wa.height;
        if (this._pos === 'left') {
            x = wa.x + PS;
            w = wa.width - PS;
        } else if (this._pos === 'right') {
            w = wa.width - PS;
        } else {
            h = wa.height - this._panelSize;
        }

        // Unmaximize, resize — per-window guard set prevents signal loop
        this._adjustingReserveSet.add(win);
        try {
            // GNOME 49+/50+: Meta.Window.unmaximize() takes 0 arguments
            win.unmaximize?.();
        } catch (_) {
            try { win.unmaximize?.(Meta.MaximizeFlags.BOTH); } catch (_e) {}
        }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            try {
                if (win.get_compositor_private())
                    win.move_resize_frame(false, x, y, w, h);
            } finally {
                this._adjustingReserveSet.delete(win);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _teardownReserveSpace() {
        if (this._reserveSigs) {
            this._reserveSigs.forEach(({ obj, id }) => {
                try { obj.disconnect(id); } catch (_) {}
            });
            this._reserveSigs = null;
        }
    }

    _clearContainers() {
        this._containers.forEach(c => {
            c._nexDisposed = true;
            const g = c._grid;
            if (g?._fanTimer)    { GLib.source_remove(g._fanTimer);   g._fanTimer   = null; }
            if (g?._closeTimer)  { GLib.source_remove(g._closeTimer); g._closeTimer = null; }
            if (g?._perspEffect) { g._perspEffect.destroyTimeline();  g._perspEffect = null; }
        });
        this._containers = [];
        this._windowMap.clear();
        this._lastRenderSig = null;
    }

    _cardTheme() {
        const isDark = this._interfaceSettings?.get_string('color-scheme') === 'prefer-dark';
        return isDark
            ? {
                isDark: true,
                bg: '#1c1c20',
                bgRgb: [28 / 255, 28 / 255, 32 / 255],
                borderRgba: [1, 1, 1, 0.22],
                hoverBorderRgba: [1, 1, 1, 0.44],
                shadowAlphas: [0.22, 0.14, 0.08, 0.04],
            }
            : {
                isDark: false,
                bg: '#f3f3f6',
                bgRgb: [243 / 255, 243 / 255, 246 / 255],
                borderRgba: [0, 0, 0, 0.14],
                hoverBorderRgba: [0, 0, 0, 0.28],
                shadowAlphas: [0.13, 0.08, 0.045, 0.02],
            };
    }

    _computeRenderSig() {
        const focusedWin = global.display.get_focus_window();
        const focusedApp = focusedWin ? Shell.WindowTracker.get_default().get_window_app(focusedWin) : null;
        const focusedAppId = focusedApp ? focusedApp.get_id() : '';
        // Only include focusedAppId in render signature when that app is actually represented
        // in the visible sidebar cards (avoids full destroy/rebuild on Dock clicks or foreground close)
        const activeCardKey = (this._highlightActive && focusedAppId && this._groups.some(g => g.appIds.includes(focusedAppId)))
            ? focusedAppId
            : '';
        const scheme = this._interfaceSettings?.get_string('color-scheme') ?? '';
        const groupsSig = this._groups.map(g => `${g.key}:${g.windows.map(w => w.get_id()).join(',')}`).join('|');
        return `${this._layoutMode}#${this._pos}#${this._hideActiveGroup}#${scheme}#${activeCardKey}#${groupsSig}`;
    }

    _destroyUI() {
        this._cancelHide();
        this._teardownReserveSpace();
        this._destroyEdgeTrigger();
        this._clearContainers();
        if (this._edge)  { this._edge.destroy();  this._edge = null; }
        if (this._panel) { this._panel.destroy(); this._panel = null; }
        this._restoreUnredirect();
    }

    _rebuild() {
        const wasVisible = this._isVisible;
        this._isVisible = false;
        this._monitor = Main.layoutManager.primaryMonitor;
        this._destroyUI();
        this._loadConfig();
        this._buildUI();
        if (wasVisible) this._showPanel();
        else this._refresh();
    }

    // ── Polls ─────────────────────────────────────────────────────────────────

    _startPolls() {
        // Poll at 50ms when active (drag/visible), skip cheaply when idle
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 50, () => {
            // Fast path: skip pointer query when nothing is happening
            const hasDesktopReveal = Boolean(this._desktopRevealWins && this._desktopRevealWins.size > 0);
            if (!this._isVisible && !this._dragging && !this._dragCandidate && !this._unmergeDragWin && !hasDesktopReveal) {
                this._desktopPollHeld = false;
                this._desktopPollPress = null;
                return GLib.SOURCE_CONTINUE;
            }

            const [px, py, mask] = global.get_pointer();
            const mon  = this._monitor;
            const held = !!(mask & Clutter.ModifierType.BUTTON1_MASK);

            // Second-click empty desktop restore while DING already holds focus (Wayland-reliable pointer edge)
            if (hasDesktopReveal && this._clickDesktopToReveal && this._activateMode === 'focus' &&
                !this._isSwitching && !this._dragging && !this._unmergeDragWin && !Main.overview.visible) {
                const otherBtn = !!(mask & (Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK));
                if (held && !this._desktopPollHeld && !otherBtn) {
                    if (this._isPointOnEmptyDesktop(px, py)) {
                        if (this._desktopRestoreTo) {
                            // Second click within grace window → user is double-clicking a desktop icon
                            this._clearDesktopRevealState(true);
                            this._desktopPollPress = null;
                        } else {
                            this._desktopPollPress = { x: px, y: py, time: GLib.get_monotonic_time() };
                        }
                    } else {
                        this._desktopPollPress = null;
                    }
                } else if (!held && this._desktopPollHeld && this._desktopPollPress) {
                    const down = this._desktopPollPress;
                    this._desktopPollPress = null;
                    const dist = Math.hypot(px - down.x, py - down.y);
                    const elapsedMs = (GLib.get_monotonic_time() - down.time) / 1000;
                    if (dist <= 10 && elapsedMs <= 450 && this._isPointOnEmptyDesktop(px, py)) {
                        this._handleEmptyDesktopClick();
                    }
                }
                this._desktopPollHeld = held;
            } else {
                this._desktopPollHeld = held;
                this._desktopPollPress = null;
            }

            // Live drop-to-sidebar feedback while dragging a window out of a merged stage
            if (this._unmergeDragWin && !Main.overview.visible) {
                const inDropZone = this._isPointInUnmergeDropZone(px, py);
                if (inDropZone) {
                    if (!this._isVisible) this._showPanel();
                    if (!this._unmergeDropActive) this._showUnmergeDropIndicator();
                } else if (this._unmergeDropActive) {
                    this._hideUnmergeDropIndicator(true);
                }
            }

            if (true) {
                if (!this._dragging) {
                    let hot = false;
                    if      (this._pos === 'bottom') hot = py >= mon.y + mon.height - 8;
                    else if (this._pos === 'right')  hot = px >= mon.x + mon.width - 8;
                    else                             hot = px <= mon.x + 8;
                    if (held && hot && !this._isVisible) this._showPanel();
                }

                if (this._dragCandidate && held) {
                    const dx = px - this._dragStartX;
                    const dy = py - this._dragStartY;
                    if (Math.sqrt(dx*dx + dy*dy) > DRAG_THRESHOLD) {
                        this._startDrag(this._dragCandidate);
                        this._dragCandidate = null;
                    }
                } else if (this._dragCandidate && !held) {
                    this._dragCandidate = null;
                }

                if (this._dragging) {
                    if (held) {
                        this._updateGhost(px, py);
                    } else {
                        this._commitDrag(px, py);
                    }
                }
            }

            return GLib.SOURCE_CONTINUE;
        });

        this._persistId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._checkPersistence();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ── Drag ──────────────────────────────────────────────────────────────────

    _startDrag(group) {
        this._dragging  = true;
        this._dragGroup = group;
        this._cancelHide();

        // Sleek semi-transparent thumbnail preview instead of a clunky dark icon square
        const frontWin = group.windows[0];
        const actor = frontWin?.get_compositor_private();
        const fr = frontWin?.get_frame_rect();
        const { cW, cH } = this._computeCardSize(fr?.width || this._gW, fr?.height || this._gH, this._gW, this._gH);
        const gw = Math.max(56, Math.round(cW * 0.92));
        const gh = Math.max(42, Math.round(cH * 0.92));
        const theme = this._cardTheme();

        const ghost = new St.Widget({
            width: gw, height: gh,
            opacity: 220,
            style: `background-color: ${theme.bg}; border-radius: 8px; `
                 + `border: 1.5px solid rgba(120,175,255,0.65); `
                 + `box-shadow: 0 8px 24px rgba(0,0,0,0.45);`,
            clip_to_allocation: false,
        });
        ghost.set_pivot_point(0.5, 0.5);

        if (actor) {
            const clone = new Clutter.Clone({ source: actor, width: Math.max(1, gw - 4), height: Math.max(1, gh - 4) });
            clone.set_position(2, 2);
            ghost.add_child(clone);
        }

        const iconSz = 26;
        const icon = new St.Widget({ width: iconSz, height: iconSz });
        icon.add_child(group.app.create_icon_texture(iconSz));
        icon.set_position(-6, gh - iconSz + 6);
        ghost.add_child(icon);

        this._dragGhost = ghost;
        Main.uiGroup.add_child(ghost);
        this._updateGhost(this._dragStartX, this._dragStartY);

        this._containers.forEach(c => {
            if (c._groupRef === group)
                c.ease({ opacity: 60, duration: 150 });
        });
    }

    _updateGhost(px, py) {
        if (!this._dragGhost) return;
        this._dragGhost.set_position(
            Math.round(px - this._dragGhost.width / 2),
            Math.round(py - this._dragGhost.height / 2)
        );
    }

    _commitDrag(px, py) {
        if (!this._dragging) return;
        const group = this._dragGroup;
        this._cancelDrag();

        const mon = this._monitor;
        const PS  = this._panelSize;
        let outside = false;
        if      (this._pos === 'right')  outside = px < mon.x + mon.width - PS - 20;
        else if (this._pos === 'bottom') outside = py < mon.y + mon.height - PS - 20;
        else                             outside = px > mon.x + PS + 20;

        if (outside) {
            this._mergeIntoActive(group);
        } else if (!this._mruOrdering) {
            this._reorderGroup(group, px, py);
        }
    }

    _reorderGroup(group, px, py) {
        if (this._groups.length < 2) return;

        const sourceIdx = this._groups.indexOf(group);
        if (sourceIdx === -1) return;

        // Find nearest group by proximity of cursor to each container center
        let targetIdx = sourceIdx;
        let minDist   = Infinity;

        this._containers.forEach((c, i) => {
            const cx = c.get_x() + c.width  / 2;
            const cy = c.get_y() + c.height / 2;
            // For panel position, weight the relevant axis more
            let dist;
            if (this._pos === 'bottom') dist = Math.abs(px - cx);
            else                        dist = Math.abs(py - cy);
            if (dist < minDist) { minDist = dist; targetIdx = i; }
        });

        if (targetIdx === sourceIdx) return;

        // Rebuild order: remove source, insert at target
        const ordered = [...this._groups];
        const [moved]  = ordered.splice(sourceIdx, 1);
        ordered.splice(targetIdx, 0, moved);

        // Save new order
        this._orderMap.clear();
        ordered.forEach((g, i) => this._orderMap.set(g.key, i));
        this._saveOrderMap();

        this._refresh();
    }

    _cancelDrag() {
        this._dragging      = false;
        this._dragGroup     = null;
        this._dragCandidate = null;

        if (this._dragGhost) { this._dragGhost.destroy(); this._dragGhost = null; }

        this._containers.forEach(c => c.ease({ opacity: c._baseOpacity ?? 255, duration: 150 }));
    }

    _isDesktopWindow(win) {
        if (!win) return false;
        if (win.window_type === Meta.WindowType.DESKTOP) return true;
        // Ubuntu ding@rastersoft.com on Wayland creates a NORMAL window with '@!x,y;BDHF' or 'Desktop Icons ' title;
        // hanabi-extension spawns a fullscreen hidden renderer window ('io.github.jeffshee.HanabiRenderer').
        const title = win.get_title?.() ?? '';
        if (title.includes('@!') || title.startsWith('Desktop Icons ') || title.includes('HanabiRenderer'))
            return true;
        const wmClass = (win.get_wm_class?.() ?? '').toLowerCase();
        if (win.skip_taskbar && wmClass === 'gjs' && win.below) return true;
        return false;
    }

    _isPortalOrDialogWindow(win) {
        if (!win) return true;
        if (win.is_attached_dialog?.() || win.is_modal?.()) return true;
        if (win.get_transient_for && win.get_transient_for()) return true;
        if (win.window_type !== Meta.WindowType.NORMAL) return true;
        const wmClass = (win.get_wm_class?.() ?? '').toLowerCase();
        const wmInst  = (win.get_wm_class_instance?.() ?? '').toLowerCase();
        const gtkApp  = (win.get_gtk_application_id?.() ?? '').toLowerCase();
        const appId   = (Shell.WindowTracker.get_default().get_window_app(win)?.get_id?.() ?? '').toLowerCase();
        const combined = `${wmClass} ${wmInst} ${gtkApp} ${appId}`;
        if (/(xdg-desktop-portal|impl\.portal|polkit|gcr-prompter|ssh-askpass|pinentry|zenity|kdialog)/.test(combined))
            return true;
        // Quick Look / ephemeral preview overlays (e.g. Nautilus spacebar preview via GNOME Sushi)
        if (this._keepSecondaryOnStage && /(nautiluspreviewer|org\.gnome\.sushi|\bsushi\b|gloobus-preview)/.test(combined))
            return true;
        return false;
    }

    _isStageManageableWindow(win) {
        if (!win || !win.get_compositor_private()) return false;
        if (win.skip_taskbar) return false;
        if (this._isDesktopWindow(win)) return false;
        if (this._isPortalOrDialogWindow(win)) return false;
        if (this._isExcludedWindow(win)) return false;
        return true;
    }

    _handleWindowDemandsAttention(win) {
        if (!this._stageEnabled || !win || !this._interceptSystemSwitch || this._activateMode !== 'focus') return;
        if (Main.overview.visible || Main.overview.animationInProgress || this._isSwitching) return;
        if (!this._isStageManageableWindow(win)) return;
        // Wake minimized / Stage-parked windows activated via single-instance shortcuts (e.g. Super+E for Files)
        if (!this._stageParkedWins.has(win) && !win.minimized) return;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws || win.get_workspace?.() !== ws) return;

        this._buildGroups();
        const group = this._groups.find(g => g.windows.includes(win));
        if (group) {
            this._activateGroup(group, win);
            return;
        }

        const targetGroup = this._getGroupForWindow(win, ws);
        const srcRect = this._getFallbackSidebarRect();
        this._clearDesktopRevealState(true);
        this._stageParkedWins.delete(win);
        this._suppressedUnminimize.set(win, { rect: srcRect, startTilt: 1.0 });
        win.unminimize();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._suppressedUnminimize?.delete(win);
            return GLib.SOURCE_REMOVE;
        });
        win.raise();
        win.activate(global.get_current_time());
        if (targetGroup) this._parkOtherWindowsToSidebar(new Set(targetGroup.windows), ws, win);
    }

    _getGroupForWindow(win, ws) {
        if (!win || !ws) return null;
        const tracker = Shell.WindowTracker.get_default();
        const app = tracker.get_window_app(win);
        if (!app) return null;
        const appId = app.get_id();
        const key = this._runtimeMergeMap.get(appId) ?? appId;
        const windows = [];
        ws.list_windows().forEach(w => {
            if (!this._isStageManageableWindow(w)) return;
            const wa = tracker.get_window_app(w);
            if (!wa) return;
            const wKey = this._runtimeMergeMap.get(wa.get_id()) ?? wa.get_id();
            if (wKey === key) windows.push(w);
        });
        return { key, appId, windows };
    }

    _getActiveMergedAppIds(ws) {
        const tracker = Shell.WindowTracker.get_default();
        const appIds = new Set();
        ws?.list_windows().forEach(w => {
            if (w.minimized || !this._isStageManageableWindow(w)) return;
            const app = tracker.get_window_app(w);
            if (app) appIds.add(app.get_id());
        });
        return [...appIds];
    }

    _mergeIntoActive(sourceGroup, focusWin = null) {
        if (!sourceGroup || this._isSwitching) return;
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        const ws = global.workspace_manager.get_active_workspace();
        const tracker = Shell.WindowTracker.get_default();

        // Find active stage window (fall back to any visible manageable window if focus is on panel)
        let activeWin = global.display.get_focus_window();
        if (!activeWin || !this._isStageManageableWindow(activeWin) || activeWin.minimized) {
            activeWin = ws?.list_windows().find(w => !w.minimized && this._isStageManageableWindow(w)) ?? null;
        }
        if (!activeWin) {
            this._activateGroup(sourceGroup, focusWin);
            return;
        }

        const activeApp = tracker.get_window_app(activeWin);
        if (!activeApp) return;
        const activeAppId = activeApp.get_id();
        const sourceAppIds = sourceGroup.appIds?.length ? sourceGroup.appIds : [sourceGroup.app?.get_id()].filter(Boolean);
        if (sourceAppIds.length === 0 || sourceAppIds.every(id => id === activeAppId)) return;

        // Cancel tooltip & desktop-reveal state
        if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
        this._hideTooltip(true);
        this._clearDesktopRevealState(false);

        // Capture source launch rect & tilt BEFORE unminimizing
        const clickedContainer = this._containers.find(c => c._groupRef?.key === sourceGroup.key) ?? null;
        const srcRect = this._getGroupRect(sourceGroup);
        const startTilt = clickedContainer?._grid?._perspEffect?._strength ?? 1.0;

        sourceAppIds.forEach(aId => {
            if (aId !== activeAppId) this._mergeApps(aId, activeAppId);
        });

        this._isSwitching = true;
        this._externalSwitchGuard = true;

        // Immediately dissolve the merged card as its window flies into the active stage
        if (clickedContainer) {
            clickedContainer.reactive = false;
            clickedContainer.ease({
                opacity: 0,
                scale_x: 1.03, scale_y: 1.03,
                duration: 45,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        // Bring merged windows in from the sidebar with 3D flight (bypassing Magic Lamp)
        sourceGroup.windows.forEach(win => {
            this._cancelOutgoingAnim(win);
            this._stageParkedWins.delete(win);
            if (win.minimized) {
                this._suppressedUnminimize.set(win, { rect: srcRect, startTilt });
                win.unminimize();
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._suppressedUnminimize?.delete(win);
                    return GLib.SOURCE_REMOVE;
                });
            }
            win.raise();
        });

        const targetWin = focusWin ?? sourceGroup.windows[0];
        targetWin?.activate(global.get_current_time());
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._externalSwitchGuard = false;
            return GLib.SOURCE_REMOVE;
        });
        const settleMs = Math.max(160, Math.round(220 * this._animSpeed));
        this._scheduleSwitchSettle(settleMs);

        if (this._autoArrangeMerged && activeWin && targetWin && activeWin !== targetWin) {
            const arrangeDelay = Math.max(260, Math.round(330 * this._animSpeed));
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, arrangeDelay, () => {
                if (this._stageEnabled && !this._isSwitching)
                    this._maybeAutoArrangeMerged(activeWin, targetWin);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _maybeAutoArrangeMerged(winA, winB) {
        if (!this._autoArrangeMerged || !winA || !winB || winA === winB) return;
        if (!winA.get_compositor_private?.() || !winB.get_compositor_private?.()) return;
        if (winA.minimized || winB.minimized) return;
        if (winA.is_fullscreen?.() || winB.is_fullscreen?.()) return;
        if (winA.maximized_horizontally || winA.maximized_vertically) return;
        if (winB.maximized_horizontally || winB.maximized_vertically) return;

        const rA = winA.get_frame_rect();
        const rB = winB.get_frame_rect();
        if (rA.width < 100 || rA.height < 80 || rB.width < 100 || rB.height < 80) return;

        // Only arrange when the two windows heavily overlap (>= 65% of the smaller window's area)
        const ix1 = Math.max(rA.x, rB.x);
        const iy1 = Math.max(rA.y, rB.y);
        const ix2 = Math.min(rA.x + rA.width, rB.x + rB.width);
        const iy2 = Math.min(rA.y + rA.height, rB.y + rB.height);
        const interArea = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
        const minArea = Math.max(1, Math.min(rA.width * rA.height, rB.width * rB.height));
        if (interArea / minArea < 0.65) return;

        const wa = this._getWorkArea();
        if (!wa) return;

        const pad = 12;
        const gap = 12;
        let availX = wa.x + pad;
        let availY = wa.y + pad;
        let availW = wa.width - pad * 2;
        let availH = wa.height - pad * 2;

        if (this._persistEnabled && this._pos === 'left') {
            const clear = this._panelSize + 8;
            availX = wa.x + clear;
            availW = Math.max(360, wa.width - clear - pad);
        } else if (this._persistEnabled && this._pos === 'right') {
            const clear = this._panelSize + 8;
            availW = Math.max(360, wa.width - clear - pad);
        } else if (this._persistEnabled && this._pos === 'bottom') {
            availH = Math.max(300, wa.height - this._panelSize - pad - 8);
        }

        const canResizeA = typeof winA.allows_resize === 'function' ? winA.allows_resize() : true;
        const canResizeB = typeof winB.allows_resize === 'function' ? winB.allows_resize() : true;

        if (availW >= 880 && canResizeA && canResizeB) {
            const halfW = Math.floor((availW - gap) / 2);
            const hA = Math.min(availH, Math.max(Math.round(availH * 0.82), rA.height));
            const hB = Math.min(availH, Math.max(Math.round(availH * 0.82), rB.height));
            const yA = availY + Math.round((availH - hA) / 2);
            const yB = availY + Math.round((availH - hB) / 2);
            try { winA.move_resize_frame(false, availX, yA, halfW, hA); } catch (_) {}
            try { winB.move_resize_frame(false, availX + halfW + gap, yB, halfW, hB); } catch (_) {}
        } else {
            // Gentle macOS-style cascade offset when screen is narrow or a window is fixed-size
            const targetX = Math.min(availX + Math.max(0, availW - rB.width), Math.max(availX, rA.x + 42));
            const targetY = Math.min(availY + Math.max(0, availH - rB.height), Math.max(availY, rA.y + 32));
            try { winB.move_frame(false, Math.round(targetX), Math.round(targetY)); } catch (_) {}
        }
    }

    // ── Drag window from merged stage back to sidebar to unmerge ──────────────

    _isPointInUnmergeDropZone(px, py) {
        const mon = this._monitor;
        const wa = this._getWorkArea();
        if (!mon || !wa) return false;
        // Require drop inside sidebar strip while staying >=4px away from screen edge (avoids tiling-assistant snap)
        if (this._pos === 'right') {
            return px <= mon.x + mon.width - 4 && px >= mon.x + mon.width - this._panelSize - 12
                && py >= wa.y && py <= wa.y + wa.height;
        } else if (this._pos === 'bottom') {
            return py <= mon.y + mon.height - 4 && py >= mon.y + mon.height - this._panelSize - 12
                && px >= wa.x && px <= wa.x + wa.width;
        }
        return px >= mon.x + 4 && px <= mon.x + this._panelSize + 12
            && py >= wa.y && py <= wa.y + wa.height;
    }

    _showUnmergeDropIndicator() {
        this._unmergeDropActive = true;
        if (this._unmergeDropIndicator) {
            try { this._unmergeDropIndicator.destroy(); } catch (_) {}
            this._unmergeDropIndicator = null;
        }

        const futureCount = Math.min(this._maxGroups, Math.max(1, this._groups.length + 1));
        const slotRect = this._unmergeDragWin
            ? this._getSlotRestingTargetRect(this._unmergeDragWin, 0, futureCount)
            : this._getFallbackSidebarRect();
        const w = Math.max(88, Math.round(slotRect.w + 10));
        const h = Math.max(62, Math.round(slotRect.h + 8));
        const x = Math.round(slotRect.x - 5);
        const y = Math.round(slotRect.y - 4);

        const indicator = new St.BoxLayout({
            reactive: false,
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            width: w,
            height: h,
            opacity: 0,
            style: 'background-color: rgba(65, 145, 255, 0.26); '
                 + 'border: 2px solid rgba(125, 195, 255, 0.92); '
                 + 'border-radius: 10px; '
                 + 'box-shadow: 0 0 18px rgba(70, 150, 255, 0.45);',
        });
        indicator.set_pivot_point(0.5, 0.5);
        indicator.set_scale(0.92, 0.92);
        indicator.set_position(x, y);

        const label = new St.Label({
            text: '松手移回侧栏',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'color: rgba(255, 255, 255, 0.96); '
                 + 'font-size: 11px; '
                 + 'font-weight: 600; '
                 + 'text-shadow: 0 1px 4px rgba(0, 0, 0, 0.75);',
        });
        indicator.add_child(label);
        Main.uiGroup.add_child(indicator);
        this._unmergeDropIndicator = indicator;

        indicator.ease({
            opacity: 255,
            scale_x: 1.0,
            scale_y: 1.0,
            duration: 130,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        // Preview Slot 0 opening by shifting existing sidebar cards down (non-destructively)
        if (this._isVisible && this._layoutMode === 'vertical' && this._containers.length > 0) {
            const oldM = this._computeVerticalMetrics(this._groups.length);
            const newM = this._computeVerticalMetrics(futureCount);
            const step = newM.ITEM_H + newM.SPACING;
            const panelShift = newM.panelY - oldM.panelY;
            this._containers.forEach(c => {
                if (c._preDropBaseY === undefined) c._preDropBaseY = c._baseY;
                c.ease({
                    y: c._preDropBaseY + panelShift + step,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            });
        }
    }

    _hideUnmergeDropIndicator(restoreCards = true) {
        this._unmergeDropActive = false;
        if (this._unmergeDropIndicator) {
            const ind = this._unmergeDropIndicator;
            this._unmergeDropIndicator = null;
            try {
                ind.remove_all_transitions();
                ind.destroy();
            } catch (_) {}
        }
        if (restoreCards) {
            this._containers.forEach(c => {
                if (c._preDropBaseY !== undefined) {
                    const origY = c._preDropBaseY;
                    delete c._preDropBaseY;
                    c.ease({
                        y: origY,
                        duration: 180,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                }
            });
        } else {
            this._containers.forEach(c => { delete c._preDropBaseY; });
        }
    }

    _installDragUnmerge() {
        this._teardownDragUnmerge();
        this._grabBeginSig = global.display.connect('grab-op-begin', (_d, win, op) => {
            if (!this._stageEnabled) return;
            this._unmergeDragWin = null;
            this._unmergeDragAppId = null;
            this._hideUnmergeDropIndicator(false);
            const baseOp = op & ~1024; // strip META_GRAB_OP_WINDOW_FLAG_UNCONSTRAINED
            if ((baseOp !== Meta.GrabOp.MOVING && baseOp !== Meta.GrabOp.KEYBOARD_MOVING) || !this._isStageManageableWindow(win))
                return;
            const ws = global.workspace_manager.get_active_workspace();
            if (!ws) return;
            const tracker = Shell.WindowTracker.get_default();
            const app = tracker.get_window_app(win);
            if (!app) return;
            const appId = app.get_id();
            // Anti-misoperation guard: ONLY enable drag-back-to-unmerge when >= 2 merged apps share the active stage
            if (!this._runtimeMergeMap.has(appId)) return;
            const activeApps = this._getActiveMergedAppIds(ws);
            const groupKey = this._runtimeMergeMap.get(appId);
            const activeInSameMerge = activeApps.filter(id => this._runtimeMergeMap.get(id) === groupKey);
            if (activeInSameMerge.length < 2) return;

            this._unmergeDragWin = win;
            this._unmergeDragAppId = appId;
        });

        this._grabEndSig = global.display.connect('grab-op-end', (_d, win) => {
            if (!this._unmergeDragWin) return;
            if (win && win !== this._unmergeDragWin) return;
            const dragWin = this._unmergeDragWin;
            const dragAppId = this._unmergeDragAppId;
            this._unmergeDragWin = null;
            this._unmergeDragAppId = null;

            const [px, py] = global.get_pointer();
            const wa = this._getWorkArea();
            const inDropZone = this._isPointInUnmergeDropZone(px, py);
            if (!inDropZone || !wa) {
                this._hideUnmergeDropIndicator(true);
                return;
            }
            this._hideUnmergeDropIndicator(false);

            // Wait 24ms so Mutter / tiling-assistant finishes applying any snap/maximize before checking
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 24, () => {
                if (!dragWin.get_compositor_private() || dragWin.minimized) return GLib.SOURCE_REMOVE;
                if (dragWin.maximized_horizontally || dragWin.maximized_vertically || dragWin.is_fullscreen())
                    return GLib.SOURCE_REMOVE;
                const fr = dragWin.get_frame_rect();
                const isHalfTiled = (Math.abs(fr.x - wa.x) <= 3 || Math.abs((fr.x + fr.width) - (wa.x + wa.width)) <= 3)
                    && Math.abs(fr.width - wa.width / 2) <= 28
                    && fr.height >= wa.height - 40;
                if (isHalfTiled) {
                    this._refresh(true);
                    return GLib.SOURCE_REMOVE;
                }

                this._unmergeAndParkApp(dragAppId, dragWin);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _teardownDragUnmerge() {
        this._hideUnmergeDropIndicator(false);
        if (this._grabBeginSig) {
            try { global.display.disconnect(this._grabBeginSig); } catch (_) {}
            this._grabBeginSig = null;
        }
        if (this._grabEndSig) {
            try { global.display.disconnect(this._grabEndSig); } catch (_) {}
            this._grabEndSig = null;
        }
        this._unmergeDragWin = null;
        this._unmergeDragAppId = null;
    }

    _unmergeAndParkApp(appId, draggedWin) {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws || !appId) return;
        const tracker = Shell.WindowTracker.get_default();

        this._unmergeApp(appId);
        const toPark = [];
        let remainWin = null;
        ws.list_windows().forEach(w => {
            if (w.minimized || !this._isStageManageableWindow(w)) return;
            const wa = tracker.get_window_app(w);
            if (!wa) return;
            if (wa.get_id() === appId) toPark.push(w);
            else if (!remainWin) remainWin = w;
        });
        if (toPark.length === 0) return;

        this._isSwitching = true;
        this._externalSwitchGuard = true;
        this._justLandedWinIds = new Set();
        if (this._mruOrdering) {
            this._promoteMruKey(appId);
            this._vertOffset = 0;
        }

        const futureCount = Math.min(this._maxGroups, this._groups.length + 1);
        if (this._isVisible && this._mruOrdering && this._layoutMode === 'vertical') {
            this._shiftExistingCardsForTopInsert(-1, futureCount);
        }

        toPark.forEach(w => {
            const outRect = this._getSlotRestingTargetRect(w, 0, futureCount);
            this._animateWindowToSidebar(w, outRect);
        });

        if (remainWin) remainWin.activate(global.get_current_time());
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._externalSwitchGuard = false;
            return GLib.SOURCE_REMOVE;
        });
        this._scheduleSwitchSettle(Math.max(520, Math.round(620 * this._animSpeed)));
    }

    // ── Click empty desktop wallpaper to reveal / restore stage (DING + Hanabi safe) ──

    _cancelDesktopRestore() {
        if (this._desktopRestoreTo) {
            GLib.source_remove(this._desktopRestoreTo);
            this._desktopRestoreTo = null;
        }
    }

    _cancelDesktopSidebarDelay() {
        if (this._desktopSidebarHideDelayTo) {
            GLib.source_remove(this._desktopSidebarHideDelayTo);
            this._desktopSidebarHideDelayTo = null;
        }
    }

    _isDesktopRevealActive() {
        return Boolean(
            this._clickDesktopToReveal &&
            this._desktopRevealWins &&
            this._desktopRevealWins.size > 0
        );
    }

    _getPeekCoords() {
        const geo = this._geo;
        const recessRatio = 0.58;
        if (this._pos === 'right') {
            return {
                x: geo.visX + Math.round(geo.panelW * recessRatio),
                y: this._panel?.y ?? geo.visY,
            };
        }
        if (this._pos === 'bottom') {
            return {
                x: geo.visX,
                y: geo.visY + Math.round(geo.panelH * recessRatio),
            };
        }
        return {
            x: geo.visX - Math.round(geo.panelW * recessRatio),
            y: this._panel?.y ?? geo.visY,
        };
    }

    _recedePanelToPeek(animate = true) {
        if (!this._panel || !this._isVisible || this._dragging || !this._geo) return;
        this._cancelDesktopSidebarDelay();
        this._cancelHide();
        this._hideTooltip(true);
        this._desktopSidebarReceded = true;
        const { x, y } = this._getPeekCoords();
        this._panel.remove_all_transitions();
        if (animate) {
            this._panel.ease({
                x, y,
                opacity: 215,
                duration: Math.max(200, Math.round(280 * this._animSpeed)),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._panel.set_position(x, y);
            this._panel.opacity = 215;
        }
    }

    _restorePanelFromPeek(animate = true) {
        if (!this._panel || !this._desktopSidebarReceded || !this._geo) {
            this._desktopSidebarReceded = false;
            return;
        }
        this._desktopSidebarReceded = false;
        if (!this._isVisible) return;
        const targetY = this._pos === 'bottom' ? this._geo.visY : this._panel.y;
        this._panel.remove_all_transitions();
        if (animate) {
            this._panel.ease({
                x: this._geo.visX,
                y: targetY,
                opacity: 255,
                duration: Math.max(160, Math.round(220 * this._animSpeed)),
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
            });
        } else {
            this._panel.set_position(this._geo.visX, targetY);
            this._panel.opacity = 255;
        }
    }

    _applyDesktopRevealSidebarState(delayMs = 55) {
        this._cancelDesktopSidebarDelay();
        if (!this._isDesktopRevealActive() || this._isSwitching) return;
        const mode = this._desktopRevealSidebarMode || 'keep';

        if (mode === 'hide') {
            this._persistMode = false;
            this._desktopSidebarReceded = false;
            if (!this._isVisible) {
                this._syncEdgeBarrier();
                return;
            }
            const runHide = () => {
                if (!this._isDesktopRevealActive() || this._desktopRevealSidebarMode !== 'hide' || this._isSwitching)
                    return;
                this._persistMode = false;
                this._hidePanel();
            };
            if (delayMs > 0) {
                this._desktopSidebarHideDelayTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    this._desktopSidebarHideDelayTo = null;
                    runHide();
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                runHide();
            }
            return;
        }

        if (mode === 'peek') {
            if (!this._isVisible) {
                this._persistMode = true;
                this._showPanel(true);
                return;
            }
            const runPeek = () => {
                if (!this._isDesktopRevealActive() || this._desktopRevealSidebarMode !== 'peek' || this._isSwitching)
                    return;
                this._recedePanelToPeek(true);
            };
            if (delayMs > 0) {
                this._desktopSidebarHideDelayTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    this._desktopSidebarHideDelayTo = null;
                    runPeek();
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                runPeek();
            }
            return;
        }

        // 'keep' mode
        if (this._desktopSidebarReceded)
            this._restorePanelFromPeek(true);
        if (!this._isVisible)
            this._checkPersistence();
    }

    _clearDesktopRevealState(restoreSidebar = true) {
        const hadReveal = Boolean(this._desktopRevealWins && this._desktopRevealWins.size > 0);
        this._desktopRevealWins = null;
        this._cancelDesktopRestore();
        this._cancelDesktopSidebarDelay();
        if (this._desktopSidebarReceded)
            this._restorePanelFromPeek(restoreSidebar);
        if (restoreSidebar && hadReveal && !this._isVisible && !this._isSwitching)
            this._schedulePersistenceCheck(50);
    }

    _cancelDesktopFocusPoll() {
        if (this._desktopFocusPollId) {
            GLib.source_remove(this._desktopFocusPollId);
            this._desktopFocusPollId = null;
        }
    }

    _onDesktopFocused() {
        this._cancelDesktopFocusPoll();
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;
        const activeWins = ws.list_windows().filter(w => !w.minimized && this._isStageManageableWindow(w));
        if (activeWins.length === 0) return;

        const [px, py, mask] = global.get_pointer();
        // Ignore right/middle click (desktop context menu) or modifier chords
        const ignoreMask = Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK |
            Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK  | Clutter.ModifierType.SUPER_MASK;
        if (mask & ignoreMask) return;

        const leftHeld = !!(mask & Clutter.ModifierType.BUTTON1_MASK);
        if (!leftHeld) {
            // Quick click/tap already released by the time focus-window arrived
            this._handleEmptyDesktopClick();
            return;
        }

        // Wait for left-button release; cancel if user drags a desktop marquee selection (>10px or >450ms)
        const pressX = px;
        const pressY = py;
        const startUs = GLib.get_monotonic_time();
        this._desktopFocusPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const [cx, cy, cmask] = global.get_pointer();
            const dist = Math.hypot(cx - pressX, cy - pressY);
            const elapsedMs = (GLib.get_monotonic_time() - startUs) / 1000;
            if (dist > 10 || elapsedMs > 450 || (cmask & ignoreMask)) {
                this._desktopFocusPollId = null;
                return GLib.SOURCE_REMOVE;
            }
            if (!(cmask & Clutter.ModifierType.BUTTON1_MASK)) {
                this._desktopFocusPollId = null;
                const curFocused = global.display.get_focus_window();
                if (curFocused && this._isDesktopWindow(curFocused) && !this._isSwitching && !Main.overview.visible) {
                    this._handleEmptyDesktopClick();
                }
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _isPointOnEmptyDesktop(px, py) {
        if (Main.overview.visible || this._isSwitching || this._dragging || this._unmergeDragWin || this._contextMenu)
            return false;

        // Exclude our own visible sidebar panel
        if (this._isVisible && this._panel?.visible) {
            const [panelX, panelY] = this._panel.get_transformed_position();
            if (px >= panelX && px <= panelX + this._panel.width &&
                py >= panelY && py <= panelY + this._panel.height) {
                return false;
            }
        }

        // Reject if any visible non-desktop window covers (px, py)
        const ws = global.workspace_manager.get_active_workspace();
        if (ws) {
            const tracker = Shell.WindowTracker.get_default();
            const hitWindow = ws.list_windows().some(w => {
                if (w.minimized || this._isDesktopWindow(w)) return false;
                const act = w.get_compositor_private();
                if (!act || !act.visible || act.opacity === 0) return false;
                // Ignore hidden wallpaper renderer windows (e.g. Hanabi overrides get_window_app → null)
                if (!tracker.get_window_app(w) && w.window_type === Meta.WindowType.NORMAL) return false;
                if (w.skip_taskbar && w.window_type !== Meta.WindowType.DIALOG && w.window_type !== Meta.WindowType.MODAL_DIALOG)
                    return false;
                const r = w.get_frame_rect();
                return px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height;
            });
            if (hitWindow) return false;
        }

        // Verify the picked Clutter actor is wallpaper / Hanabi / DING desktop window (never top bar, Dock, or popup menu)
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, px, py);
        if (!picked) return false;
        if (picked === global.stage) return true;

        let cur = picked;
        while (cur) {
            if (cur === Main.layoutManager?._backgroundGroup) return true;
            if (cur.meta_window) {
                return this._isDesktopWindow(cur.meta_window);
            }
            if (cur === this._panel || cur === Main.panel) return false;
            cur = cur.get_parent?.();
        }
        return false;
    }

    _installDesktopClick() {
        this._teardownDesktopClick();
        this._desktopClickSig = global.stage.connect('captured-event', (_stage, event) => {
            if (!this._stageEnabled || !this._clickDesktopToReveal || this._activateMode !== 'focus')
                return Clutter.EVENT_PROPAGATE;

            // Mouse clicks on Wayland DING are handled reliably via notify::focus-window + _pollId;
            // keep captured-event strictly for touchscreen taps so mouse and touch never double-fire.
            const type = event.type();
            if (type === Clutter.EventType.TOUCH_BEGIN) {
                const [px, py] = event.get_coords();
                if (this._isPointOnEmptyDesktop(px, py)) {
                    if (this._desktopRestoreTo) {
                        this._clearDesktopRevealState(true);
                        this._desktopClickDown = null;
                        return Clutter.EVENT_PROPAGATE;
                    }
                    this._desktopClickDown = { x: px, y: py, time: GLib.get_monotonic_time() };
                } else {
                    this._desktopClickDown = null;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (type === Clutter.EventType.TOUCH_END) {
                if (!this._desktopClickDown) return Clutter.EVENT_PROPAGATE;
                const down = this._desktopClickDown;
                this._desktopClickDown = null;

                const [px, py] = event.get_coords();
                const dist = Math.hypot(px - down.x, py - down.y);
                const elapsedMs = (GLib.get_monotonic_time() - down.time) / 1000;
                if (dist > 10 || elapsedMs > 450) return Clutter.EVENT_PROPAGATE;

                this._handleEmptyDesktopClick();
                return Clutter.EVENT_PROPAGATE;
            }

            return Clutter.EVENT_PROPAGATE;
        });
    }

    _teardownDesktopClick() {
        this._cancelDesktopRestore();
        this._cancelDesktopSidebarDelay();
        this._cancelDesktopFocusPoll();
        if (this._desktopClickSig) {
            try { global.stage.disconnect(this._desktopClickSig); } catch (_) {}
            this._desktopClickSig = null;
        }
        this._desktopClickDown = null;
        this._desktopRevealWins = null;
        this._desktopSidebarReceded = false;
        this._desktopPollHeld = false;
        this._desktopPollPress = null;
    }

    _handleEmptyDesktopClick() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws || this._isSwitching) return;

        const activeWins = ws.list_windows().filter(w => !w.minimized && this._isStageManageableWindow(w));
        if (activeWins.length > 0) {
            // Park active stage into sidebar to reveal desktop
            this._cancelDesktopRestore();
            this._desktopRevealWins = new Set(activeWins);
            this._isSwitching = true;
            this._externalSwitchGuard = true;
            this._justLandedWinIds = new Set();

            const tracker = Shell.WindowTracker.get_default();
            const focused = global.display.get_focus_window();
            const primary = (focused && activeWins.includes(focused)) ? focused : activeWins[0];
            const app = tracker.get_window_app(primary);
            const appId = app ? app.get_id() : null;
            const outKey = appId ? (this._runtimeMergeMap.get(appId) ?? appId) : null;

            const futureCount = Math.min(this._maxGroups, Math.max(1, this._groups.length + (outKey ? 1 : 0)));
            if (this._mruOrdering && outKey) {
                this._promoteMruKey(outKey);
                this._vertOffset = 0;
                if (this._isVisible && this._layoutMode === 'vertical') {
                    this._shiftExistingCardsForTopInsert(-1, futureCount);
                }
            }

            activeWins.forEach(w => {
                const targetRect = this._getSlotRestingTargetRect(w, 0, futureCount);
                this._animateWindowToSidebar(w, targetRect);
            });

            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                this._externalSwitchGuard = false;
                return GLib.SOURCE_REMOVE;
            });
            this._scheduleSwitchSettle(Math.max(520, Math.round(620 * this._animSpeed)));
        } else if (this._desktopRevealWins && this._desktopRevealWins.size > 0) {
            // Second single-click on empty desktop restores the previously parked stage
            // (180ms grace window cancels automatically if user is double-clicking a DING desktop icon)
            this._cancelDesktopRestore();
            this._desktopRestoreTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                this._desktopRestoreTo = null;
                if (!this._desktopRevealWins || this._desktopRevealWins.size === 0 || this._isSwitching)
                    return GLib.SOURCE_REMOVE;
                const toRestore = [...this._desktopRevealWins].filter(w => w.get_compositor_private());
                this._desktopRevealWins = null;
                this._cancelDesktopSidebarDelay();
                if (toRestore.length === 0) {
                    if (this._desktopSidebarReceded) this._restorePanelFromPeek(true);
                    return GLib.SOURCE_REMOVE;
                }

                const firstGroup = this._getGroupForWindow(toRestore[0], ws);
                const container = firstGroup
                    ? this._containers.find(c => c._groupRef?.key === firstGroup.key)
                    : this._containers[0];
                const srcRect = container ? this._getGroupRect(container._groupRef) : this._getFallbackSidebarRect();
                const startTilt = container?._grid?._perspEffect?._strength ?? 1.0;

                if (this._desktopSidebarReceded)
                    this._restorePanelFromPeek(true);

                this._isSwitching = true;
                this._externalSwitchGuard = true;
                if (container) {
                    container.ease({
                        opacity: 0, scale_x: 1.03, scale_y: 1.03,
                        duration: 45, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }
                toRestore.forEach(w => {
                    this._stageParkedWins.delete(w);
                    if (w.minimized) {
                        this._suppressedUnminimize.set(w, { rect: srcRect, startTilt });
                        w.unminimize();
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                            this._suppressedUnminimize?.delete(w);
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    w.raise();
                });
                toRestore[0]?.activate(global.get_current_time());
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                    this._externalSwitchGuard = false;
                    return GLib.SOURCE_REMOVE;
                });
                this._scheduleSwitchSettle(Math.max(160, Math.round(220 * this._animSpeed)));
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // ── One-time gentle sidebar avoidance for newly created normal windows ────

    _maybeNudgeNewWindow(win) {
        if (!this._nudgeNewWindows || !win || this._nudgedWins.has(win)) return;
        this._nudgedWins.add(win);
        if (!this._isStageManageableWindow(win) || win.minimized) return;
        if (win.maximized_horizontally || win.maximized_vertically || win.is_fullscreen()) return;
        if (this._pos !== 'left' && this._pos !== 'right') return;

        const wa = this._getWorkArea();
        const fr = win.get_frame_rect();
        if (!wa || fr.width <= 0 || fr.height <= 0) return;

        const safeMargin = this._panelSize + 8;
        const availW = wa.width - safeMargin - 8;
        // Never fight wide/near-maximized windows that don't comfortably fit beside the sidebar
        if (fr.width > availW) return;

        if (this._pos === 'left' && fr.x < wa.x + safeMargin) {
            const targetX = Math.round(wa.x + safeMargin + (availW - fr.width) / 2);
            try { win.move_frame(false, targetX, fr.y); } catch (_) {}
        } else if (this._pos === 'right' && fr.x + fr.width > wa.x + wa.width - safeMargin) {
            const targetX = Math.round(wa.x + 8 + (availW - fr.width) / 2);
            try { win.move_frame(false, targetX, fr.y); } catch (_) {}
        }
    }

    // ── Keybindings ───────────────────────────────────────────────────────────

    _setupKeybindings() {
        this._bindKey('keybinding-toggle-stage-manager', () => {
            if (!this._settings) return;
            this._settings.set_boolean('stage-manager-enabled', !this._stageEnabled);
        });
        this._bindKey('keybinding-toggle', () => {
            if (!this._stageEnabled) return;
            this._isVisible ? this._hidePanel() : this._showPanel();
        });
        this._bindKey('keybinding-next', () => {
            if (!this._stageEnabled) return;
            this._scrollTo(Math.round(this._offset) + 1);
        });
        this._bindKey('keybinding-prev', () => {
            if (!this._stageEnabled) return;
            this._scrollTo(Math.round(this._offset) - 1);
        });
        this._bindKey('keybinding-activate', () => {
            if (!this._stageEnabled) return;
            const idx = Math.round(this._offset);
            if (this._groups[idx]) {
                if (!this._isVisible) this._showPanel();
                this._activateGroup(this._groups[idx]);
            }
        });
        this._bindKey('keybinding-close', () => {
            if (!this._stageEnabled) return;
            const idx = Math.round(this._offset);
            const grp = this._groups[idx];
            if (grp?.windows[0]) {
                grp.windows[0].delete(global.get_current_time());
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
    }

    _bindKey(settingKey, callback) {
        const binding = this._settings.get_strv(settingKey)[0];
        if (!binding || binding === '') return;
        try {
            Main.wm.addKeybinding(
                settingKey, this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                callback
            );
        } catch (e) {
            console.error(`[stage-arc] keybinding error (${settingKey}):`, e.message);
        }
    }

    _teardownKeybindings() {
        KEYBINDINGS.forEach(key => { try { Main.wm.removeKeybinding(key); } catch (_) {} });
    }

    // ── Scroll physics ────────────────────────────────────────────────────────

    _handleScroll(event) {
        const dir      = event.get_scroll_direction();
        const isBottom = this._pos === 'bottom';

        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const delta = isBottom ? dx : dy;
            if (Math.abs(delta) > 0.01) { this._velocity += delta * this._scrollStep; this._startPhysics(); }
        } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
            this._velocity += this._scrollStep; this._startPhysics();
        } else if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
            this._velocity -= this._scrollStep; this._startPhysics();
        }
    }

    _startPhysics() {
        if (this._physicsId) return;
        this._physicsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            this._offset   += this._velocity;
            this._velocity *= SCROLL_FRICTION;
            const max = Math.max(0, this._groups.length - 1);
            if (this._offset < 0)   { this._offset = 0;   this._velocity = 0; }
            if (this._offset > max) { this._offset = max; this._velocity = 0; }
            this._redraw();
            if (Math.abs(this._velocity) < SCROLL_MIN_VEL) {
                this._velocity = 0; this._physicsId = null; return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _scrollTo(targetIdx, onComplete) {
        if (this._physicsId) { GLib.source_remove(this._physicsId); this._physicsId = null; }
        this._velocity = 0;
        targetIdx = Math.max(0, Math.min(targetIdx, this._groups.length - 1));
        const start  = this._offset;
        const frames = Math.max(8, Math.round(Math.abs(targetIdx - start) * 12));
        let   frame  = 0;
        this._physicsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            frame++;
            this._offset = start + (targetIdx - start) * (1 - Math.pow(1 - frame / frames, 3));
            this._redraw();
            if (frame >= frames) {
                this._offset = targetIdx; this._physicsId = null; this._redraw(); onComplete?.();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ── Data ──────────────────────────────────────────────────────────────────

    _refresh(force = false) {
        // Always clean up tooltip and context menu on refresh
        this._hideTooltip();
        if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
        this._closeContextMenu();

        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        // Do not allocate Clutter.Clones or DeformEffects while hidden
        if (!this._isVisible) return;

        this._refreshTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._refreshTo = null;
            if (!this._isVisible || this._isSwitching || this._manualFadeGuard)
                return GLib.SOURCE_REMOVE;
            this._buildGroups();
            const sig = this._computeRenderSig();
            if (!force && sig === this._lastRenderSig && this._containers.length > 0)
                return GLib.SOURCE_REMOVE;
            if (!this._prevCardScreenY)
                this._captureCardPositions();
            this._redraw();
            return GLib.SOURCE_REMOVE;
        });
    }

    _captureCardPositions() {
        if (!this._isVisible || this._layoutMode !== 'vertical' || this._containers.length === 0) return;
        const prevMap = new Map();
        const panelY = this._panel?.y ?? 0;
        this._containers.forEach(c => {
            if (c._groupRef?.key && !c._nexDisposed)
                prevMap.set(c._groupRef.key, panelY + (c._baseY ?? c.y));
        });
        if (prevMap.size > 0) this._prevCardScreenY = prevMap;
    }

    _buildGroups() {
        const workspace = global.workspace_manager.get_active_workspace();
        const tracker   = Shell.WindowTracker.get_default();
        const byApp     = {};

        const filterByMonitor = this._multiMonMode === 'separate';
        const mon = this._monitor;

        workspace.list_windows().forEach(win => {
            if (!this._isStageManageableWindow(win)) return;

            // In separate mode, only show windows on this monitor
            if (filterByMonitor) {
                const r = win.get_frame_rect();
                const cx = r.x + r.width / 2;
                const cy = r.y + r.height / 2;
                if (cx < mon.x || cx >= mon.x + mon.width || cy < mon.y || cy >= mon.y + mon.height)
                    return;
            }

            const app = tracker.get_window_app(win);
            if (!app) return;
            const id = app.get_id();
            if (!byApp[id]) byApp[id] = { app, windows: [] };
            byApp[id].windows.push(win);
        });

        // Purge dead runtime merge entries & stale _groupStates for apps no longer on workspace
        const liveAppIds = new Set(Object.keys(byApp));
        this._purgeRuntimeMerges(liveAppIds);
        this._groupStates.forEach((_, id) => {
            if (!liveAppIds.has(id)) this._groupStates.delete(id);
        });

        const byGroup = {};
        Object.entries(byApp).forEach(([appId, { app, windows }]) => {
            const groupKey = this._runtimeMergeMap.get(appId) ?? appId;
            if (!byGroup[groupKey]) byGroup[groupKey] = { appIds: [], apps: [], windows: [], key: groupKey };
            byGroup[groupKey].appIds.push(appId);
            byGroup[groupKey].apps.push(app);
            byGroup[groupKey].windows.push(...windows);
        });

        this._groups = Object.values(byGroup).map(g => {
            g.appIds.sort();
            g.app = g.apps[0];
            return g;
        });

        // Keep _mruKeys pruned to currently live group keys and append any unseen live keys
        const liveGroupKeys = new Set(this._groups.map(g => g.key));
        this._mruKeys = this._mruKeys.filter(k => liveGroupKeys.has(k));
        this._groups.forEach(g => {
            if (!this._mruKeys.includes(g.key)) this._mruKeys.push(g.key);
        });

        if (this._mruOrdering) {
            // macOS Stage Manager MRU ordering (most recently parked group at slot 0)
            this._groups.sort((a, b) => {
                const ia = this._mruKeys.indexOf(a.key);
                const ib = this._mruKeys.indexOf(b.key);
                return (ia === -1 ? 99999 : ia) - (ib === -1 ? 99999 : ib);
            });
        } else {
            // Sort by persisted order-map first, then runtime swap-in-place slot order
            this._groups.sort((a, b) => {
                const oa = this._orderMap.has(a.key)
                    ? this._orderMap.get(a.key)
                    : (this._slotOrder.has(a.key) ? 10000 + this._slotOrder.get(a.key) : 99999);
                const ob = this._orderMap.has(b.key)
                    ? this._orderMap.get(b.key)
                    : (this._slotOrder.has(b.key) ? 10000 + this._slotOrder.get(b.key) : 99999);
                return oa - ob;
            });
        }

        // macOS Stage Manager mode: hide the currently focused app group from the sidebar.
        // If focus is momentarily on a portal file picker / modal dialog, keep hiding the underlying
        // stage app so Ctrl+O never makes the host browser abruptly pop into the sidebar.
        const focused = global.display.get_focus_window();
        if (this._hideActiveGroup) {
            let activeId = null;
            if (focused && this._isStageManageableWindow(focused)) {
                const fApp = tracker.get_window_app(focused);
                activeId = fApp ? fApp.get_id() : null;
            } else if (focused && this._isPortalOrDialogWindow(focused) && !this._isDesktopWindow(focused)) {
                const parentWin = focused.get_transient_for?.();
                const parentApp = parentWin ? tracker.get_window_app(parentWin) : null;
                activeId = parentApp ? parentApp.get_id() : this._lastFocusedStageAppId;
            } else if (focused && this._isDesktopWindow(focused) && this._lastFocusedStageAppId) {
                // While desktop just gained focus before stage windows finish parking, don't duplicate
                // still-unminimized active windows into the sidebar
                const stillVisible = workspace.list_windows().some(w =>
                    !w.minimized && this._isStageManageableWindow(w) &&
                    tracker.get_window_app(w)?.get_id() === this._lastFocusedStageAppId
                );
                if (stillVisible) activeId = this._lastFocusedStageAppId;
            } else if (!focused) {
                // Focus transiently moved to GNOME Shell chrome (e.g. clicking Dock, top bar, or app launch):
                // keep hiding the still-visible foreground stage app so it never prematurely pops into the sidebar!
                const visibleStageWins = workspace.list_windows().filter(w =>
                    !w.minimized && this._isStageManageableWindow(w)
                );
                if (visibleStageWins.length > 0) {
                    const hasLast = this._lastFocusedStageAppId && visibleStageWins.some(w =>
                        tracker.get_window_app(w)?.get_id() === this._lastFocusedStageAppId
                    );
                    if (hasLast) {
                        activeId = this._lastFocusedStageAppId;
                    } else {
                        const topApp = tracker.get_window_app(visibleStageWins[0]);
                        activeId = topApp ? topApp.get_id() : null;
                    }
                }
            }
            if (activeId) {
                this._groups = this._groups.filter(g => !g.appIds.includes(activeId));
            }
        }

        // Limit to max recent groups (macOS shows max 6)
        if (this._groups.length > this._maxGroups) {
            this._groups = this._groups.slice(0, this._maxGroups);
        }

        this._offset = Math.max(0, Math.min(this._offset, Math.max(0, this._groups.length - 1)));

        // Promote the currently focused window to index 0 of its group's window list
        // so the stack thumbnail always shows the active window on top
        if (focused) {
            this._groups.forEach(g => {
                const fi = g.windows.indexOf(focused);
                if (fi > 0) {
                    g.windows.splice(fi, 1);
                    g.windows.unshift(focused);
                    // Keep primary app in sync with front window
                    const tracker = Shell.WindowTracker.get_default();
                    const fApp    = tracker.get_window_app(focused);
                    if (fApp) g.app = fApp;
                }
            });
        }
        this._updateQuickSettingsSubtitle();
    }

    _tiltTaper() {
        if (this._inactiveTilt <= 0 || this._pos === 'bottom') return 0;
        return Math.min(0.26, this._inactiveTilt * 0.020);
    }

    _getWorkArea() {
        const monIdx = Main.layoutManager.monitors.indexOf(this._monitor);
        return Main.layoutManager.getWorkAreaForMonitor(monIdx >= 0 ? monIdx : 0);
    }

    // macOS Stage Manager thumbnail scale: preserves true aspect ratio, caps upscaling of tiny
    // windows (calculator/small dialogs) relative to screen size while guaranteeing a clickable floor.
    _computeCardSize(winW, winH, gridW, gridH) {
        const w = Math.max(1, winW || gridW);
        const h = Math.max(1, winH || gridH);
        const wa = this._getWorkArea();
        const baseRatio = Math.max(gridW / Math.max(1, wa.width), gridH / Math.max(1, wa.height));
        const maxScale = baseRatio * 1.40;
        const fitScale = Math.min(gridW / w, gridH / h);
        const minFloor = Math.min(Math.max(48 / w, 38 / h), fitScale);
        const s = Math.max(minFloor, Math.min(fitScale, maxScale));
        return {
            cW: Math.max(24, Math.min(gridW, Math.round(w * s))),
            cH: Math.max(20, Math.min(gridH, Math.round(h * s))),
            s,
        };
    }

    _computeVerticalMetrics(count) {
        const labelExtra = this._showAppLabel ? 16 : 0;
        const ITEM_H = this._gH + Math.round(this._iS * 0.5) + labelExtra;
        const SPACING = this._vertSpacing;
        const PAD_V = 32;
        const N = Math.max(1, count);
        const geo = this._geo;
        const maxH = geo.panelH;
        const contentH = N * ITEM_H + (N - 1) * SPACING + PAD_V * 2;
        const panelH = Math.min(contentH, maxH);
        const panelY = this._pos === 'bottom'
            ? geo.visY
            : geo.visY + Math.round((maxH - panelH) / 2);
        const sI = Math.round(this._iS * 0.8);
        const totH = this._gH + sI - ICON_OVL + 16;
        const contW = this._gW + PAD_H * 2;
        return { ITEM_H, SPACING, PAD_V, panelH, panelY, totH, contW };
    }

    _attachPerspective(grid, _isActive) {
        const taper = this._tiltTaper();
        if (taper <= 0) {
            grid._perspEffect = null;
            return;
        }
        // macOS alignment: all resting sidebar cards share uniform 3D perspective; hover flattens
        let refW = grid._cards[0]?.cW || grid._gridW || this._gW;
        if (grid._cards.length > 1) {
            refW = Math.max(40, ...grid._cards.map(c =>
                this._pos === 'right' ? (grid._gridW - (c.baseX ?? 0)) : ((c.baseX ?? 0) + c.cW)
            ));
        }
        grid._perspEffect = new StagePerspectiveController(grid, {
            pos: this._pos,
            taper,
            refW,
            strength: 1.0,
            animSpeed: this._animSpeed,
        });
    }

    // ── Render ────────────────────────────────────────────────────────────────

    _redraw() {
        if (!this._panel || !this._isVisible) return;
        if (this._layoutMode === 'vertical') { this._redrawVertical(); return; }
        // Cancel any pending fan/close timers before destroying children
        this._clearContainers();
        this._panel.destroy_all_children();
        this._lastRenderSig = this._computeRenderSig();
        if (this._groups.length === 0) {
            this._persistMode = false;
            this._hidePanel();
            return;
        }

        const geo = this._geo;

        // Check which group is currently focused for highlighting
        const focusedWin = global.display.get_focus_window();
        const focusedTracker = Shell.WindowTracker.get_default();
        const focusedApp = focusedWin ? focusedTracker.get_window_app(focusedWin) : null;
        const focusedAppId = focusedApp ? focusedApp.get_id() : null;

        this._groups.forEach((group, idx) => {
            const relIdx   = idx - this._offset;
            const angleDeg = geo.centerAngle + relIdx * this._angleStep;
            const angleRad = angleDeg * Math.PI / 180;

            if (Math.abs(relIdx * this._angleStep) > MAX_ANGLE + this._angleStep) return;

            const arcR   = geo.arcR;
            const itemCX = geo.arcCX + arcR * Math.cos(angleRad);
            const itemCY = geo.arcCY + arcR * Math.sin(angleRad);

            const dist  = Math.abs(relIdx);
            // Smoother depth curve: center item is full size, distant items shrink more gradually
            const scale = 1.0 / (1.0 + dist * 0.28);
            // Depth-based opacity: distant items fade slightly
            const alpha = Math.round(255 * Math.max(0.5, 1.0 - dist * 0.12));

            const sW   = Math.round(this._gW * scale);
            const sH   = Math.round(this._gH * scale);
            const sI   = Math.round(this._iS * scale);
            const sOvl = Math.round(ICON_OVL * scale);
            const sP   = Math.round(PAD_H * scale);
            const labelH = Math.round(16 * scale);
            const totH = sH + sI - sOvl + labelH;

            const baseX = Math.round(itemCX - sW / 2 - sP);
            const baseY = Math.round(itemCY - totH / 2);

            const container = new St.Widget({
                reactive: true, track_hover: true,
                opacity: alpha,
                width: sW + sP * 2,
                height: totH,
            });
            container.set_pivot_point(0.5, 0.5);
            container.set_position(baseX, baseY);
            // Active group detection
            const isActive = focusedAppId && group.appIds.includes(focusedAppId);

            // Inactive scale only on container; 3D perspective applies strictly to grid (keeps icon flat!)
            if (!isActive) {
                container.set_scale(this._inactiveScale, this._inactiveScale);
            }

            container._baseX       = baseX;
            container._baseY       = baseY;
            container._baseOpacity = alpha;
            container._groupRef    = group;
            container._isActive    = isActive;

            const grid = this._buildGrid(group, sW, sH, scale);
            grid.set_position(sP, 0);
            container.add_child(grid);
            container._grid = grid;
            this._attachPerspective(grid, isActive);

            // Active group highlight: bright border on front card
            if (this._highlightActive && isActive && grid._cards[0]) {
                grid._cards[0].card._setActiveHighlight?.(true);
            }

            container._dim = null; // dims are now per-cell inside grid._dimCells

            this._buildIconRow(container, group, sW, sI, sOvl, sP, scale, grid);
            if (this._showBadge) this._buildBadge(container, group, sW, sH, sP, scale);

            // App name label (conditional)
            if (this._showAppLabel) {
                const appName = group.app.get_name() || '';
                // Counter-scale: label renders at 1:1 pixel ratio regardless of container scale
                const counterScale = isActive ? 1.0 : 1.0 / this._inactiveScale;
                const nameLabel = new St.Label({
                    text: appName,
                    style: `color: rgba(255,255,255,${isActive ? '1.0' : '0.82'}); `
                         + `font-size: 13px; `
                         + `font-weight: ${isActive ? '600' : '500'}; `
                         + `text-align: center; `
                         + `text-shadow: 0 1px 3px rgba(0,0,0,0.6);`,
                    x_align: Clutter.ActorAlign.CENTER,
                });
                nameLabel.set_pivot_point(0.5, 0.0);
                nameLabel.set_scale(counterScale, counterScale);
                nameLabel.set_width(sW + sP * 2);
                nameLabel.set_position(0, sH + sI - sOvl + Math.round(3 * scale));
                nameLabel.clutter_text.set_ellipsize(3);
                container.add_child(nameLabel);
                container._nameLabel = nameLabel;
            }

            container.connect('notify::hover', () => {
                if (this._isSwitching || this._manualFadeGuard || container._nexDisposed) return;
                if (container.hover) {
                    this._containers.forEach(c => {
                        const isThis = c === container;
                        const tgtScale = isThis ? 1.05 : 0.90;
                        c.ease({
                            scale_x: tgtScale, scale_y: tgtScale,
                            duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                        c._grid?._perspEffect?.animateTo(isThis ? 0.0 : 1.0, 220);
                        if (c._nameLabel)
                            c._nameLabel.ease({ scale_x: 1 / tgtScale, scale_y: 1 / tgtScale,
                                duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
                    });
                    const frontCard = grid._cards[0]?.card;
                    frontCard?._setHovered?.(true);
                    // Tooltip after short delay
                    if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
                    this._tooltipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                        this._tooltipTimer = null;
                        if (container.hover && this._showTooltipEnabled) this._showTooltip(container, group);
                        return GLib.SOURCE_REMOVE;
                    });
                    // Dim back cards
                    grid._dimCells.forEach((dim, i) => {
                        if (i > 0) dim.ease({ opacity: 100, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                    });
                    // Fan stack after 350ms hold (only for multi-window groups)
                    const g = container._grid;
                    if (g && g._cards.length > 1 && !g._fanned && !g._fanTimer) {
                        g._fanTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                            g._fanTimer = null;
                            if (container.hover) {
                                const { shift, isBottom } = this._positionFan(g);
                                this._containers.forEach(c => {
                                    if (c === container) return;
                                    const after = isBottom
                                        ? c._baseX > container._baseX
                                        : c._baseY > container._baseY;
                                    c.ease({
                                        x: c._baseX + (after && isBottom  ? shift : 0),
                                        y: c._baseY + (after && !isBottom ? shift : 0),
                                        scale_x: 0.90, scale_y: 0.90,
                                        duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK,
                                    });
                                });
                            }
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                } else {
                    // Hide tooltip
                    if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
                    this._hideTooltip();
                    // Un-dim back cards
                    grid._dimCells.forEach((dim, i) => {
                        if (i > 0) dim.ease({ opacity: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                    });
                    const frontCard = grid._cards[0]?.card;
                    frontCard?._setHovered?.(false);
                    // Cancel pending fan; start grace timer before collapsing
                    const g = container._grid;
                    if (g?._fanTimer) { GLib.source_remove(g._fanTimer); g._fanTimer = null; }
                    if (g?._fanned) {
                        if (g._closeTimer) { GLib.source_remove(g._closeTimer); g._closeTimer = null; }
                        g._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 470, () => {
                            g._closeTimer = null;
                            if (!container.hover && !this._isSwitching && !container._nexDisposed) {
                                this._positionStack(g);
                                this._containers.forEach(c => {
                                    c.ease({
                                        x: c._baseX, y: c._baseY,
                                        scale_x: c._isActive ? 1.0 : this._inactiveScale,
                                        scale_y: c._isActive ? 1.0 : this._inactiveScale,
                                        duration: 260, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                                    });
                                    c._grid?._perspEffect?.animateTo(1.0, 260);
                                });
                            }
                            return GLib.SOURCE_REMOVE;
                        });
                    }

                    if (!this._containers.some(c => c.hover)) {
                        this._containers.forEach(c => {
                            c.ease({
                                x: c._baseX, y: c._baseY,
                                scale_x: c._isActive ? 1.0 : this._inactiveScale,
                                scale_y: c._isActive ? 1.0 : this._inactiveScale,
                                duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                            });
                            c._grid?._perspEffect?.animateTo(1.0, 220);
                        });
                    }
                }
            });

            container.connect('button-press-event', (_a, event) => {
                if (this._isSwitching) return Clutter.EVENT_STOP;
                if (event.get_button() === 3) {
                    const [px, py] = global.get_pointer();
                    this._showContextMenu(group, px, py);
                    return Clutter.EVENT_STOP;
                }
                if (event.get_button() === 1) {
                    const [px, py] = global.get_pointer();
                    this._dragStartX    = px;
                    this._dragStartY    = py;
                    this._dragCandidate = group;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            container.connect('button-release-event', (_a, event) => {
                if (this._dragging || this._isSwitching) return Clutter.EVENT_STOP;
                const btn = event.get_button();

                // Middle-click: close front window (only when stacked; cards handle it when fanned)
                if (btn === 2) {
                    if (!container._grid?._fanned) {
                        const win = group.windows[0];
                        if (win) {
                            win.delete(global.get_current_time());
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => { this._refresh(); return GLib.SOURCE_REMOVE; });
                        }
                    }
                    return Clutter.EVENT_STOP;
                }

                if (btn !== 1) return Clutter.EVENT_PROPAGATE;
                this._dragCandidate = null;
                const isShift = Boolean(event.get_state() & Clutter.ModifierType.SHIFT_MASK);
                const runAction = () => isShift ? this._mergeIntoActive(group) : this._activateGroup(group);
                if (idx !== Math.round(this._offset))
                    this._scrollTo(idx, runAction);
                else
                    runAction();
                return Clutter.EVENT_STOP;
            });

            this._containers.push(container);
            this._panel.add_child(container);
        });
    }

    // ── Icon row ──────────────────────────────────────────────────────────────
    // One icon per card; refs stored in grid._cards[i] for fan/stack animation

    _buildIconRow(container, group, gridW, iconSize, iconOvl, padH, scale, grid) {
        const tracker = Shell.WindowTracker.get_default();
        const sz  = Math.round(iconSize * 0.80);
        const sH  = Math.round(this._gH * scale);
        const ovf = Math.round(sz * 0.24);
        const dX  = Math.round(sz * 0.70);  // horizontal spread between icons
        const dY  = Math.round(sz * 0.12);  // vertical adjustment per icon

        // Store sizing on grid so _positionFan can use it
        grid._padH    = padH;
        grid._iconSz  = sz;
        grid._iconOvf = ovf;

        grid._cards.forEach(({ win, cW, cH, baseX, baseY }, i) => {
            const app = tracker.get_window_app(win);
            if (!app) return;

            const cardBottom = (baseY ?? 0) + (cH ?? sH);
            const cardRight  = (baseX ?? 0) + (cW ?? gridW);
            // Base (stacked) position — horizontal fan tightly hugging each card's outer bottom corner
            let bx, by;
            if (this._pos === 'right') {
                bx = padH + cardRight - sz + ovf - i * dX;
                by = cardBottom - sz + ovf - i * dY;
            } else if (this._pos === 'bottom') {
                bx = padH + (baseX ?? 0) - ovf + i * dX;
                by = (baseY ?? 0) - ovf + i * dY;
            } else {
                bx = padH + (baseX ?? 0) - ovf + i * dX;
                by = cardBottom - sz + ovf - i * dY;
            }

            const icon = new St.Widget({
                width: sz, height: sz, reactive: false,
            });
            icon.add_child(app.create_icon_texture(sz));
            icon.set_position(bx, by);
            if (this._justLandedWinIds?.has(win.get_id())) {
                icon.opacity = 0;
                icon.ease({
                    opacity: 255,
                    duration: Math.max(100, Math.round(140 * this._animSpeed)),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            container.add_child(icon);

            // Store for animation
            grid._cards[i].icon      = icon;
            grid._cards[i].iconBaseX = bx;
            grid._cards[i].iconBaseY = by;
        });
    }

    // ── Vertical layout ──────────────────────────────────────────────────────

    _redrawVertical() {
        if (!this._panel || !this._isVisible) return;
        const prevKeys = new Set();
        this._containers.forEach(c => {
            if (c._groupRef?.key) prevKeys.add(c._groupRef.key);
        });
        // Cancel any pending fan/close timers before destroying children
        this._clearContainers();
        this._panel.destroy_all_children();
        this._lastRenderSig = this._computeRenderSig();
        if (this._groups.length === 0) {
            this._persistMode = false;
            this._hidePanel();
            return;
        }

        const N = this._groups.length;
        const { ITEM_H, SPACING, PAD_V, panelH, panelY } = this._computeVerticalMetrics(N);

        this._panel.set_size(this._panelSize, panelH);
        this._panel.set_y(panelY);

        // Scroll: vertOffset in item units
        const maxOffset = Math.max(0, N - Math.floor((panelH - PAD_V * 2) / (ITEM_H + SPACING)));
        this._vertOffset = Math.max(0, Math.min(this._vertOffset, maxOffset));

        const startY = PAD_V - this._vertOffset * (ITEM_H + SPACING);

        // Check which group is currently focused for highlighting
        const focusedWin = global.display.get_focus_window();
        const focusedTracker = Shell.WindowTracker.get_default();
        const focusedApp = focusedWin ? focusedTracker.get_window_app(focusedWin) : null;
        const focusedAppId = focusedApp ? focusedApp.get_id() : null;

        this._groups.forEach((group, idx) => {
            const sW   = this._gW;
            const sH   = this._gH;
            const sI   = Math.round(this._iS * 0.8);
            const sOvl = ICON_OVL;
            const sP   = PAD_H;
            const labelH = 16;
            const totH = sH + sI - sOvl + labelH;
            const posX = this._panelMargin;
            const posY = Math.round(startY + idx * (ITEM_H + SPACING));

            // Skip if completely outside panel
            if (posY + totH < 0 || posY > panelH) return;

            // Active group detection
            const isActive = focusedAppId && group.appIds.includes(focusedAppId);

            const container = new St.Widget({
                reactive: true, track_hover: true,
                width: sW + sP * 2,
                height: totH,
            });
            container.set_pivot_point(0.5, 0.5);
            container.set_position(posX, posY);

            if (!isActive) {
                container.set_scale(this._inactiveScale, this._inactiveScale);
            }

            // Prepare initial off-screen / previous-Y geometry BEFORE mapping; actual ease() MUST run
            // AFTER this._panel.add_child(container) so Clutter maps the actor and does not skip transitions!
            let pendingAnim = null;
            const isJustLanded = group.windows.some(w => this._justLandedWinIds?.has(w.get_id()));
            const shouldSlideIn = group.windows.some(w => this._manualFadeInWinIds?.has(w.get_id()));
            if (shouldSlideIn) {
                group.windows.forEach(w => this._manualFadeInWinIds?.delete(w.get_id()));
                const offX = this._pos === 'right' ? posX + this._panelSize : posX - this._panelSize;
                container.set_position(offX, posY);
                container.opacity = 0;
                pendingAnim = { type: 'slideIn', targetX: posX };
            } else if (this._prevCardScreenY?.has(group.key)) {
                const oldScreenY = this._prevCardScreenY.get(group.key);
                const startLocalY = Math.round(oldScreenY - panelY);
                if (Math.abs(startLocalY - posY) >= 2) {
                    container.set_y(startLocalY);
                    pendingAnim = { type: 'shiftY', targetY: posY };
                }
            } else if (prevKeys.size > 0 && !prevKeys.has(group.key) && !isJustLanded) {
                container.opacity = 0;
                pendingAnim = { type: 'fadeIn' };
            }

            container._baseX       = posX;
            container._baseY       = posY;
            container._baseOpacity = 255;
            container._groupRef    = group;
            container._isActive    = isActive;

            const grid = this._buildGrid(group, sW, sH, 1.0);
            grid.set_position(sP, 0);
            container.add_child(grid);
            container._grid = grid;
            container._dim  = null;
            this._attachPerspective(grid, isActive);

            // Active group highlight: bright border on front card
            if (this._highlightActive && isActive && grid._cards[0]) {
                grid._cards[0].card._setActiveHighlight?.(true);
            }

            this._buildIconRow(container, group, sW, sI, sOvl, sP, 1.0, grid);
            if (this._showBadge) this._buildBadge(container, group, sW, sH, sP, 1.0);

            // App name label (conditional) — counter-scaled for crisp rendering
            if (this._showAppLabel) {
                const appName = group.app.get_name() || '';
                const counterScale = isActive ? 1.0 : 1.0 / this._inactiveScale;
                const nameLabel = new St.Label({
                    text: appName,
                    style: `color: rgba(255,255,255,${isActive ? '1.0' : '0.82'}); `
                         + `font-size: 13px; `
                         + `font-weight: ${isActive ? '600' : '500'}; `
                         + `text-align: center; `
                         + `text-shadow: 0 1px 3px rgba(0,0,0,0.6);`,
                    x_align: Clutter.ActorAlign.CENTER,
                });
                nameLabel.set_pivot_point(0.5, 0.0);
                nameLabel.set_scale(counterScale, counterScale);
                nameLabel.set_width(sW + sP * 2);
                nameLabel.set_position(0, sH + sI - sOvl + 3);
                nameLabel.clutter_text.set_ellipsize(3);
                container.add_child(nameLabel);
                container._nameLabel = nameLabel;
            }

            container.connect('notify::hover', () => {
                if (this._isSwitching || this._manualFadeGuard || container._nexDisposed) return;
                if (container.hover) {
                    this._containers.forEach(c => {
                        const isThis = c === container;
                        const tgtScale = isThis ? 1.05 : 0.90;
                        c.ease({
                            scale_x: tgtScale, scale_y: tgtScale,
                            duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                        c._grid?._perspEffect?.animateTo(isThis ? 0.0 : 1.0, 220);
                        if (c._nameLabel)
                            c._nameLabel.ease({ scale_x: 1 / tgtScale, scale_y: 1 / tgtScale,
                                duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
                    });
                    const frontCard = grid._cards[0]?.card;
                    frontCard?._setHovered?.(true);
                    // Tooltip after short delay
                    if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
                    this._tooltipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                        this._tooltipTimer = null;
                        if (container.hover && this._showTooltipEnabled) this._showTooltip(container, group);
                        return GLib.SOURCE_REMOVE;
                    });
                    // Dim back cards
                    grid._dimCells.forEach((dim, i) => {
                        if (i > 0) dim.ease({ opacity: 100, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                    });
                    // Fan stack after 350ms hold (only for multi-window groups)
                    const g = container._grid;
                    if (g && g._cards.length > 1 && !g._fanned && !g._fanTimer) {
                        g._fanTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                            g._fanTimer = null;
                            if (container.hover) {
                                const { shift, isBottom } = this._positionFan(g);
                                this._containers.forEach(c => {
                                    if (c === container) return;
                                    const after = isBottom
                                        ? c._baseX > container._baseX
                                        : c._baseY > container._baseY;
                                    c.ease({
                                        x: c._baseX + (after && isBottom  ? shift : 0),
                                        y: c._baseY + (after && !isBottom ? shift : 0),
                                        scale_x: 0.90, scale_y: 0.90,
                                        duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK,
                                    });
                                });
                            }
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                } else {
                    // Hide tooltip
                    if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
                    this._hideTooltip();
                    // Un-dim back cards
                    grid._dimCells.forEach((dim, i) => {
                        if (i > 0) dim.ease({ opacity: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                    });
                    const frontCard = grid._cards[0]?.card;
                    frontCard?._setHovered?.(false);
                    // Cancel pending fan; start grace timer before collapsing
                    const g = container._grid;
                    if (g?._fanTimer) { GLib.source_remove(g._fanTimer); g._fanTimer = null; }
                    if (g?._fanned) {
                        if (g._closeTimer) { GLib.source_remove(g._closeTimer); g._closeTimer = null; }
                        g._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 470, () => {
                            g._closeTimer = null;
                            if (!container.hover && !this._isSwitching && !container._nexDisposed) {
                                this._positionStack(g);
                                // Restore tilt for inactive containers
                                this._containers.forEach(c => {
                                    c.ease({
                                        x: c._baseX, y: c._baseY,
                                        scale_x: c._isActive ? 1.0 : this._inactiveScale,
                                        scale_y: c._isActive ? 1.0 : this._inactiveScale,
                                        duration: 260, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                                    });
                                    c._grid?._perspEffect?.animateTo(1.0, 260);
                                });
                            }
                            return GLib.SOURCE_REMOVE;
                        });
                    }

                    if (!this._containers.some(c => c.hover)) {
                        // Restore tilt for inactive containers
                        this._containers.forEach(c => {
                            c.ease({
                                x: c._baseX, y: c._baseY,
                                scale_x: c._isActive ? 1.0 : this._inactiveScale,
                                scale_y: c._isActive ? 1.0 : this._inactiveScale,
                                duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                            });
                            c._grid?._perspEffect?.animateTo(1.0, 220);
                        });
                    }
                }
            });

            container.connect('button-press-event', (_a, event) => {
                if (this._isSwitching) return Clutter.EVENT_STOP;
                if (event.get_button() === 3) {
                    const [px, py] = global.get_pointer();
                    this._showContextMenu(group, px, py);
                    return Clutter.EVENT_STOP;
                }
                if (event.get_button() === 1) {
                    const [px, py] = global.get_pointer();
                    this._dragStartX    = px;
                    this._dragStartY    = py;
                    this._dragCandidate = group;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            container.connect('button-release-event', (_a, event) => {
                if (this._dragging || this._isSwitching) return Clutter.EVENT_STOP;
                const btn = event.get_button();

                // Middle-click: close front window (only when stacked; cards handle it when fanned)
                if (btn === 2) {
                    if (!container._grid?._fanned) {
                        const win = group.windows[0];
                        if (win) {
                            win.delete(global.get_current_time());
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => { this._refresh(); return GLib.SOURCE_REMOVE; });
                        }
                    }
                    return Clutter.EVENT_STOP;
                }

                if (btn !== 1) return Clutter.EVENT_PROPAGATE;
                this._dragCandidate = null;
                const isShift = Boolean(event.get_state() & Clutter.ModifierType.SHIFT_MASK);
                this._scrollVerticalTo(idx, () => isShift ? this._mergeIntoActive(group) : this._activateGroup(group));
                return Clutter.EVENT_STOP;
            });

            this._containers.push(container);
            this._panel.add_child(container);

            // Start drawer slide-in / smooth recenter transitions AFTER container is mapped on stage
            if (pendingAnim?.type === 'slideIn') {
                container.ease({
                    x: pendingAnim.targetX,
                    opacity: 255,
                    duration: Math.max(180, Math.round(240 * this._animSpeed)),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } else if (pendingAnim?.type === 'shiftY') {
                container.ease({
                    y: pendingAnim.targetY,
                    duration: Math.max(190, Math.round(250 * this._animSpeed)),
                    mode: Clutter.AnimationMode.EASE_OUT_QUART,
                });
            } else if (pendingAnim?.type === 'fadeIn') {
                container.ease({
                    opacity: 255,
                    duration: Math.max(140, Math.round(180 * this._animSpeed)),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        });

        // If the pointer is still resting over a newly rebuilt card after a switch settles,
        // sync its hover highlight/un-tilt immediately so consecutive clicks feel native & responsive.
        if (!this._isSwitching && !this._manualFadeGuard && !this._desktopSidebarReceded && !this._dragging && this._containers.length > 0) {
            const [px, py] = global.get_pointer();
            const panelX = this._panel.x;
            const hoveredC = this._containers.find(c =>
                px >= panelX + c._baseX && px <= panelX + c._baseX + c.width &&
                py >= panelY + c._baseY && py <= panelY + c._baseY + c.height
            );
            if (hoveredC) {
                this._containers.forEach(c => {
                    const isThis = c === hoveredC;
                    const tgtScale = isThis ? 1.05 : 0.90;
                    c.ease({
                        scale_x: tgtScale, scale_y: tgtScale,
                        duration: 180, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                    c._grid?._perspEffect?.animateTo(isThis ? 0.0 : 1.0, 180);
                    if (c._nameLabel) {
                        c._nameLabel.ease({
                            scale_x: 1 / tgtScale, scale_y: 1 / tgtScale,
                            duration: 180, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    }
                });
                hoveredC._grid?._cards?.[0]?.card?._setHovered?.(true);
            }
        }
        this._prevCardScreenY = null;
    }

    _scrollVertical(delta) {
        this._vertVelocity += delta * this._scrollStep * 0.5;
        if (this._physicsId) return;
        this._physicsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            this._vertOffset  += this._vertVelocity;
            this._vertVelocity *= SCROLL_FRICTION;
            const N         = this._groups.length;
            const ITEM_H    = this._gH + Math.round(this._iS * 0.5);
            const SPACING   = this._vertSpacing;
            const PAD_V     = 32;
            const panelH    = this._panel.height;
            const maxOffset = Math.max(0, N - Math.floor((panelH - PAD_V * 2) / (ITEM_H + SPACING)));
            if (this._vertOffset < 0)         { this._vertOffset = 0;         this._vertVelocity = 0; }
            if (this._vertOffset > maxOffset) { this._vertOffset = maxOffset; this._vertVelocity = 0; }
            this._redrawVertical();
            if (Math.abs(this._vertVelocity) < SCROLL_MIN_VEL) {
                this._vertVelocity = 0;
                this._physicsId    = null;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _scrollVerticalTo(targetIdx, onComplete) {
        if (this._physicsId) { GLib.source_remove(this._physicsId); this._physicsId = null; }
        this._vertVelocity = 0;

        const N         = this._groups.length;
        const ITEM_H    = this._gH + Math.round(this._iS * 0.5);
        const SPACING   = this._vertSpacing;
        const PAD_V     = 32;
        const panelH    = this._panel ? this._panel.height : 0;
        const maxOffset = Math.max(0, N - Math.floor((panelH - PAD_V * 2) / (ITEM_H + SPACING)));

        // Only scroll if the target item is outside the visible window
        const visibleCount = Math.floor((panelH - PAD_V * 2) / (ITEM_H + SPACING));
        const target = Math.max(0, Math.min(
            targetIdx <= this._vertOffset ? targetIdx :
            targetIdx >= this._vertOffset + visibleCount ? targetIdx - visibleCount + 1 :
            this._vertOffset,
            maxOffset
        ));

        if (Math.abs(target - this._vertOffset) < 0.01) { onComplete?.(); return; }

        const start  = this._vertOffset;
        const frames = Math.max(8, Math.round(Math.abs(target - start) * 10));
        let   frame  = 0;

        this._physicsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            frame++;
            this._vertOffset = start + (target - start) * (1 - Math.pow(1 - frame / frames, 3));
            this._redrawVertical();
            if (frame >= frames) {
                this._vertOffset = target;
                this._physicsId  = null;
                this._redrawVertical();
                onComplete?.();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

        // ── Grid (stacked-papers layout) ─────────────────────────────────────────

    _buildGrid(group, gridW, gridH, scale) {
        const windows = group.windows.slice(0, 4);
        const r = Math.round(6 * scale);
        const theme = this._cardTheme();

        const grid = new St.Widget({
            reactive: false,
            width: gridW,
            height: gridH,
            clip_to_allocation: false,
            style: `border-radius: ${r}px;`,
        });
        grid._dimCells = [];
        grid._cards    = [];
        grid._closeBtns = [];
        grid._fanned   = false;
        grid._fanTimer  = null;
        grid._closeTimer = null;
        grid._gridW    = gridW;
        grid._gridH    = gridH;
        grid._scale    = scale;

        // Pre-compute resting card geometries:
        // - Single window: macOS aspect-fit with max-scale cap for tiny windows
        // - Multi-window: macOS miniature desktop scene preserving relative positions & sizes
        //   (falls back to clean 0-deg stair-step when windows are stacked identically, e.g. maximized)
        const cardGeos = [];
        if (windows.length <= 1) {
            windows.forEach(win => {
                const fr = win.get_frame_rect();
                const { cW, cH } = this._computeCardSize(fr.width || gridW, fr.height || gridH, gridW, gridH);
                const baseX = this._pos === 'right' ? (gridW - cW) : 0;
                const baseY = Math.round((gridH - cH) / 2);
                cardGeos.push({ cW, cH, baseX, baseY });
            });
        } else {
            const rects = windows.map(w => w.get_frame_rect());
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            let maxW = 1, maxH = 1;
            rects.forEach(r => {
                const rw = Math.max(1, r.width || gridW);
                const rh = Math.max(1, r.height || gridH);
                if (r.x < minX) minX = r.x;
                if (r.y < minY) minY = r.y;
                if (r.x + rw > maxX) maxX = r.x + rw;
                if (r.y + rh > maxY) maxY = r.y + rh;
                if (rw > maxW) maxW = rw;
                if (rh > maxH) maxH = rh;
            });
            const unionW = Math.max(1, maxX - minX);
            const unionH = Math.max(1, maxY - minY);
            const isCoincident = (unionW <= maxW * 1.08 && unionH <= maxH * 1.08);

            if (isCoincident) {
                const n = windows.length;
                const stepX = Math.round(8 * scale);
                const stepY = Math.round(5 * scale);
                const availW = Math.max(48, gridW - (n - 1) * stepX);
                const availH = Math.max(38, gridH - (n - 1) * stepY);
                rects.forEach((r, i) => {
                    const { cW, cH } = this._computeCardSize(r.width || availW, r.height || availH, availW, availH);
                    const baseX = this._pos === 'right'
                        ? Math.max(0, gridW - cW - i * stepX)
                        : Math.min(gridW - cW, i * stepX);
                    const rawY = Math.round((gridH - cH) / 2) + Math.round((i - (n - 1) / 2) * stepY);
                    const baseY = Math.max(0, Math.min(gridH - cH, rawY));
                    cardGeos.push({ cW, cH, baseX, baseY });
                });
            } else {
                const wa = this._getWorkArea();
                const baseRatio = Math.max(gridW / Math.max(1, wa.width), gridH / Math.max(1, wa.height));
                const maxScale = baseRatio * 1.40;
                const sceneScale = Math.min(gridW / unionW, gridH / unionH, maxScale);
                const sceneW = Math.round(unionW * sceneScale);
                const sceneH = Math.round(unionH * sceneScale);
                const offX = this._pos === 'right' ? Math.max(0, gridW - sceneW) : 0;
                const offY = Math.max(0, Math.round((gridH - sceneH) / 2));
                rects.forEach(r => {
                    const rw = Math.max(1, r.width || gridW);
                    const rh = Math.max(1, r.height || gridH);
                    const cW = Math.max(28, Math.min(gridW, Math.round(rw * sceneScale)));
                    const cH = Math.max(22, Math.min(gridH, Math.round(rh * sceneScale)));
                    const baseX = Math.max(0, Math.min(gridW - cW, offX + Math.round((r.x - minX) * sceneScale)));
                    const baseY = Math.max(0, Math.min(gridH - cH, offY + Math.round((r.y - minY) * sceneScale)));
                    cardGeos.push({ cW, cH, baseX, baseY });
                });
            }
        }

        windows.forEach((win, idx) => {
            const actor = win.get_compositor_private();
            const { cW, cH, baseX, baseY } = cardGeos[idx];

            // Transparent container; smooth anti-aliased frame + layered shadow are painted
            // inside St.DrawingArea with 16px transparent margin so GPU GL_LINEAR filtering
            // eliminates slanted 3D top/bottom edge jaggies completely (zero offscreen FBOs).
            const card = new St.Widget({
                reactive: true, track_hover: true,
                width: cW, height: cH,
                clip_to_allocation: false,
            });
            card.set_pivot_point(0.5, 0.5);
            card._hovered = false;
            card._activeHighlight = false;

            const PAD = 16;
            const canvasW = cW + PAD * 2;
            const canvasH = cH + PAD * 2;
            const bgCanvas = new St.DrawingArea({
                reactive: false,
                width: canvasW,
                height: canvasH,
            });
            bgCanvas.set_position(-PAD, -PAD);
            bgCanvas.connect('repaint', (area) => {
                const [sw, sh] = area.get_surface_size();
                if (sw <= 0 || sh <= 0) return;
                const cr = area.get_context();
                cr.save();
                cr.scale(sw / canvasW, sh / canvasH);

                // Soft multi-layer macOS drop shadow (also acts as alpha feather around outer edge)
                const shadowLayers = [
                    { spread: 10, dy: 5, a: theme.shadowAlphas[3] },
                    { spread: 6.5, dy: 3.5, a: theme.shadowAlphas[2] },
                    { spread: 3.5, dy: 2.0, a: theme.shadowAlphas[1] },
                    { spread: 1.4, dy: 0.8, a: theme.shadowAlphas[0] },
                ];
                for (const sl of shadowLayers) {
                    drawRoundedRectPath(
                        cr,
                        PAD - sl.spread,
                        PAD - sl.spread + sl.dy,
                        cW + sl.spread * 2,
                        cH + sl.spread * 2,
                        r + sl.spread * 0.6
                    );
                    cr.setSourceRGBA(0, 0, 0, sl.a);
                    cr.fill();
                }

                // Opaque solid rounded backing (100% Cairo anti-aliased inside padded GL_LINEAR canvas)
                drawRoundedRectPath(cr, PAD, PAD, cW, cH, r);
                cr.setSourceRGB(theme.bgRgb[0], theme.bgRgb[1], theme.bgRgb[2]);
                cr.fill();

                // Delicate anti-aliased rim highlight
                const rim = card._hovered
                    ? theme.hoverBorderRgba
                    : (card._activeHighlight ? [120 / 255, 175 / 255, 1.0, 0.55] : theme.borderRgba);
                drawRoundedRectPath(cr, PAD + 0.6, PAD + 0.6, cW - 1.2, cH - 1.2, Math.max(1, r - 0.6));
                cr.setSourceRGBA(rim[0], rim[1], rim[2], rim[3]);
                cr.setLineWidth(card._activeHighlight && !card._hovered ? 1.5 : 1.1);
                cr.stroke();

                cr.restore();
                cr.$dispose();
            });
            card.add_child(bgCanvas);
            card._setHovered = (val) => {
                if (card._hovered === val) return;
                card._hovered = val;
                bgCanvas.queue_repaint();
            };
            card._setActiveHighlight = (val) => {
                if (card._activeHighlight === val) return;
                card._activeHighlight = val;
                bgCanvas.queue_repaint();
            };

            // Inset clone 2px inside card's Cairo-rendered rounded frame (no 1-bit stencil clip)
            const inset = 2;
            const innerW = Math.max(1, cW - inset * 2);
            const innerH = Math.max(1, cH - inset * 2);
            const clone = actor
                ? new Clutter.Clone({ source: actor, width: innerW, height: innerH })
                : new St.Widget({
                    style: `background-color: ${theme.bg}; border-radius: ${Math.max(2, r - inset)}px;`,
                    width: innerW, height: innerH,
                });
            clone.set_position(inset, inset);
            card.add_child(clone);
            card._clone = clone;

            // --- Close button (macOS style, hidden by default) ---
            const btnSize = Math.round(CLOSE_BTN_SIZE * scale);
            const btnMargin = Math.round(CLOSE_BTN_MARGIN * scale);
            const closeBtn = new St.Button({
                width: btnSize, height: btnSize,
                reactive: true,
                opacity: 0,
                style: `border-radius: ${Math.round(btnSize / 2)}px; `
                     + `background-color: rgba(180,40,40,0.85); `
                     + `border: 1px solid rgba(255,255,255,0.2); `
                     + `box-shadow: 0 1px 3px rgba(0,0,0,0.4);`,
            });
            const closeBtnX = this._closeBtnPos === 'left'
                ? btnMargin
                : cW - btnSize - btnMargin;
            closeBtn.set_position(closeBtnX, btnMargin);
            closeBtn.set_pivot_point(0.5, 0.5);

            // X label inside close button
            const xLabel = new St.Label({
                text: '\u00D7',
                style: `color: white; font-size: ${Math.round(14 * scale)}px; font-weight: bold; text-align: center;`,
            });
            xLabel.set_pivot_point(0.5, 0.5);
            closeBtn.set_child(xLabel);

            closeBtn.connect('clicked', () => {
                win.delete(global.get_current_time());
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => { this._refresh(); return GLib.SOURCE_REMOVE; });
            });
            closeBtn.connect('enter-event', () => {
                closeBtn.ease({ scale_x: 1.15, scale_y: 1.15, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            });
            closeBtn.connect('leave-event', () => {
                closeBtn.ease({ scale_x: 1.0, scale_y: 1.0, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            });
            card.add_child(closeBtn);
            grid._closeBtns.push(closeBtn);

            // Show/hide close button and fanned sub-card precision highlight on hover
            card.set_pivot_point(0.5, 0.5);
            card.connect('notify::hover', () => {
                if (this._showCloseBtn) {
                    closeBtn.ease({
                        opacity: card.hover ? 255 : 0,
                        duration: 150,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }
                if (!grid._fanned || this._isSwitching) return;
                if (card.hover) {
                    grid._cards.forEach((entry, ci) => {
                        const isHoveredSub = ci === idx;
                        entry.card._setHovered?.(isHoveredSub);
                        entry.card.ease({
                            scale_x: isHoveredSub ? 1.04 : 0.98,
                            scale_y: isHoveredSub ? 1.04 : 0.98,
                            duration: 140,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                        entry.dim?.ease({
                            opacity: isHoveredSub ? 0 : 75,
                            duration: 140,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                    });
                    if (this._showTooltipEnabled) {
                        if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
                        this._showTooltip(card, group, win);
                    }
                } else if (!grid._cards.some(e => e.card.hover)) {
                    grid._cards.forEach(entry => {
                        entry.card._setHovered?.(false);
                        entry.card.ease({
                            scale_x: 1.0, scale_y: 1.0,
                            duration: 140,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                        entry.dim?.ease({
                            opacity: 0,
                            duration: 140,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                    });
                }
            });

            const dim = new St.Widget({
                reactive: false, width: cW, height: cH,
                style: `background-color: rgba(0,0,0,0.35); border-radius: ${r}px;`,
                opacity: 0,
            });
            grid._dimCells.push(dim);

            card.connect('button-release-event', (_a, ev) => {
                if (this._dragging || this._isSwitching) return Clutter.EVENT_STOP;
                // Middle-click on individual card closes that specific window
                if (ev.get_button() === 2) {
                    win.delete(global.get_current_time());
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => { this._refresh(); return GLib.SOURCE_REMOVE; });
                    return Clutter.EVENT_STOP;
                }
                if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
                this._dragCandidate = null;
                if (idx > 0) { group.windows.splice(idx, 1); group.windows.unshift(win); }
                const isShift = Boolean(ev.get_state() & Clutter.ModifierType.SHIFT_MASK);
                if (isShift) this._mergeIntoActive(group, win);
                else this._activateGroup(group, win);
                return Clutter.EVENT_STOP;
            });

            grid._cards.push({ card, dim, win, cW, cH, baseX, baseY });
        });

        // Add backmost card first so card 0 (front) ends up on top
        [...grid._cards].reverse().forEach(({ card, dim }) => {
            grid.add_child(card);
            grid.add_child(dim);
        });

        // Apply initial stack positions immediately (no animation on first build)
        this._positionStack(grid, false);

        return grid;
    }

    // ── Window count badge ─────────────────────────────────────────────────────

    _buildBadge(container, group, gridW, gridH, padH, scale) {
        const count = group.windows.length;
        if (count <= 1) return;

        const badgeSize = Math.round(18 * scale);
        const badge = new St.Label({
            text: `${count}`,
            style: `background-color: rgba(255,255,255,0.15); `
                 + `color: rgba(255,255,255,0.9); `
                 + `font-size: ${Math.round(10 * scale)}px; `
                 + `font-weight: 700; `
                 + `border-radius: ${Math.round(badgeSize / 2)}px; `
                 + `text-align: center; `
                 + `padding: 0 ${Math.round(4 * scale)}px; `
                 + `min-width: ${badgeSize}px; `
                 + `min-height: ${badgeSize}px;`,
        });
        badge.set_position(padH + gridW - badgeSize - Math.round(4 * scale), gridH - badgeSize - Math.round(2 * scale));
        container.add_child(badge);
    }

    // ── Tooltip ──────────────────────────────────────────────────────────────

    _showTooltip(anchor, group, specificWin = null) {
        this._hideTooltip();

        const win = specificWin ?? group.windows[0];
        const title = win?.get_title?.() || group.app.get_name() || '';
        if (!title) return;

        const tooltip = new St.Label({
            text: title,
            reactive: false,
            style: 'background-color: rgba(20,20,24,0.92); '
                 + 'color: rgba(255,255,255,0.92); '
                 + 'font-size: 12px; '
                 + 'padding: 6px 12px; '
                 + 'border-radius: 8px; '
                 + 'box-shadow: 0 2px 8px rgba(0,0,0,0.4); '
                 + 'border: 1px solid rgba(255,255,255,0.08);',
        });
        tooltip.opacity = 0;

        // Position tooltip next to the anchor (container or fanned sub-card)
        const [x, y] = anchor.get_transformed_position();
        const [aw, ah] = anchor.get_transformed_size();
        const anchorW = aw > 0 ? aw : anchor.width;
        const anchorH = ah > 0 ? ah : anchor.height;
        let tooltipX, tooltipY;
        if (this._pos === 'right') {
            tooltipX = Math.max(8, x - 180);
            tooltipY = y + anchorH / 2 - 14;
        } else if (this._pos === 'bottom') {
            tooltipX = x + 8;
            tooltipY = Math.max(8, y - 36);
        } else {
            tooltipX = x + anchorW + 8;
            tooltipY = y + anchorH / 2 - 14;
        }
        tooltip.set_position(tooltipX, tooltipY);

        Main.uiGroup.add_child(tooltip);
        if (this._pos === 'right') {
            tooltip.set_position(Math.max(8, x - tooltip.width - 8), tooltipY);
        }
        tooltip.ease({ opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        this._tooltip = tooltip;
    }

    _hideTooltip(immediate = false) {
        if (this._tooltip) {
            const t = this._tooltip;
            this._tooltip = null;
            if (immediate) {
                t.remove_all_transitions();
                t.destroy();
            } else {
                t.ease({ opacity: 0, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => t.destroy() });
            }
        }
    }

    // ── Stack / fan animation ─────────────────────────────────────────────────

    _positionStack(grid, animate = true) {
        // Resting layout uses pre-computed macOS desktop miniature positions (0-deg clean geometry)
        grid._cards.forEach(({ card, dim, icon, iconBaseX, iconBaseY, baseX, baseY }) => {
            const px = baseX ?? 0;
            const py = baseY ?? 0;
            card._setHovered?.(false);
            if (animate) {
                card.ease({ x: px, y: py, scale_x: 1.0, scale_y: 1.0, rotation_angle_z: 0, opacity: 255,
                    duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                dim?.ease({ opacity: 0, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            } else {
                card.set_position(px, py);
                card.set_scale(1.0, 1.0);
                card.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, 0);
                card.opacity = 255;
                if (dim) dim.opacity = 0;
            }
            dim.set_position(px, py);

            if (icon && iconBaseX !== undefined) {
                if (animate)
                    icon.ease({ x: iconBaseX, y: iconBaseY,
                        duration: 240, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                else
                    icon.set_position(iconBaseX, iconBaseY);
            }
        });
        grid._fanned = false;
    }

    _positionFan(grid) {
        const count = grid._cards.length;
        if (count <= 1) return { shift: 0, isBottom: false };
        const gridH    = grid._gridH;
        const gridW    = grid._gridW;
        const isBottom = this._pos === 'bottom';
        const step     = isBottom
            ? Math.round(gridW * 0.90)
            : Math.round(gridH * 0.88);

        const padH = grid._padH ?? 0;
        const sz   = grid._iconSz ?? 0;
        const ovf  = grid._iconOvf ?? 0;

        grid._cards.forEach(({ card, dim, icon, cW, cH }, i) => {
            const dx = isBottom ? i * step : 0;
            const dy = isBottom ? 0         : i * step;
            card.ease({ x: dx, y: dy, scale_x: 1.0, scale_y: 1.0, rotation_angle_z: 0, opacity: 255,
                duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            dim.set_position(dx, dy);
            dim.ease({ opacity: 0, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD });

            if (icon && sz) {
                // Icon goes to bottom-left corner of its card (relative to container)
                // grid is at (padH, 0) in container; card at (dx, dy) in grid
                let ix, iy;
                if (isBottom) {
                    ix = padH + dx - ovf;
                    iy = dy - ovf;
                } else if (this._pos === 'right') {
                    ix = padH + dx + cW - sz + ovf;
                    iy = dy + cH - sz + ovf;
                } else {
                    // left panel
                    ix = padH + dx - ovf;
                    iy = dy + cH - sz + ovf;
                }
                icon.ease({ x: ix, y: iy, duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            }
        });
        grid._fanned = true;
        return { shift: (count - 1) * step, isBottom };
    }

    // ── Context Menu ─────────────────────────────────────────────────────────

    _closeContextMenu(resumeHide = false) {
        if (this._contextMenuClickId) {
            try { global.stage.disconnect(this._contextMenuClickId); } catch (_) {}
            this._contextMenuClickId = null;
        }
        if (this._contextMenuKeyId) {
            try { global.stage.disconnect(this._contextMenuKeyId); } catch (_) {}
            this._contextMenuKeyId = null;
        }
        if (this._contextMenu) {
            try { this._contextMenu.destroy(); } catch (_) {}
            this._contextMenu = null;
            if (resumeHide && this._isVisible && !this._dragging && !this._panel?.hover)
                this._startHide();
        }
    }

    _showContextMenu(group, px, py) {
        this._closeContextMenu();
        this._cancelHide();
        this._hideTooltip(true);

        const win = group.windows[0];
        if (!win) return;

        const theme = this._cardTheme();
        const isDark = theme.isDark;
        const menuBg = isDark ? 'rgba(30, 30, 34, 0.94)' : 'rgba(248, 248, 250, 0.96)';
        const menuBorder = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.12)';
        const textColor = isDark ? 'rgba(255, 255, 255, 0.92)' : 'rgba(24, 24, 28, 0.92)';
        const dangerColor = isDark ? 'rgba(255, 118, 112, 0.95)' : 'rgba(205, 42, 36, 0.95)';
        const hoverBg = isDark ? 'rgba(110, 168, 255, 0.26)' : 'rgba(53, 132, 228, 0.14)';
        const sepColor = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.08)';

        const menu = new St.BoxLayout({
            vertical: true,
            reactive: true,
            style: `background-color: ${menuBg}; `
                 + 'border-radius: 12px; '
                 + 'padding: 6px; '
                 + 'min-width: 196px; '
                 + 'box-shadow: 0 8px 28px rgba(0,0,0,0.42); '
                 + `border: 1px solid ${menuBorder};`,
        });

        const ws = global.workspace_manager.get_active_workspace();
        const tracker = Shell.WindowTracker.get_default();
        const activeStageWin = ws?.list_windows().find(w =>
            !w.minimized && this._isStageManageableWindow(w)
        ) ?? null;
        const activeStageAppId = activeStageWin ? tracker.get_window_app(activeStageWin)?.get_id?.() : null;
        const canMergeIntoStage = Boolean(
            activeStageAppId && !group.appIds.includes(activeStageAppId)
        );

        const items = [
            { label: '切换到此组', action: () => {
                this._activateGroup(group, win);
            }},
        ];

        if (canMergeIntoStage) {
            items.push({ label: '加入当前舞台（合组）', action: () => {
                this._mergeIntoActive(group, win);
            }});
        }

        if (group.appIds.length > 1) {
            items.push({ label: '拆散此合组', action: () => {
                this._captureCardPositions?.();
                group.appIds.forEach(id => this._unmergeApp(id));
                this._refresh(true);
            }});
        }

        items.push({ separator: true });

        items.push({ label: win.is_above() ? '取消窗口置顶' : '始终置顶', action: () => {
            if (win.is_above()) win.unmake_above();
            else win.make_above();
            this._refresh();
        }});

        const isSticky = win.is_on_all_workspaces?.() ?? false;
        items.push({ label: isSticky ? '仅在当前工作区显示' : '在所有工作区显示', action: () => {
            group.windows.forEach(w => {
                try {
                    if (isSticky) w.unstick();
                    else w.stick();
                } catch (_) {}
            });
            this._refresh();
        }});

        const nWs = global.workspace_manager.n_workspaces ?? 1;
        if (nWs > 1 && !isSticky) {
            const curWsIdx = ws?.index?.() ?? 0;
            const nextWsIdx = (curWsIdx + 1) % nWs;
            items.push({ label: `移至工作区 ${nextWsIdx + 1}`, action: () => {
                this._captureCardPositions?.();
                const targetWs = global.workspace_manager.get_workspace_by_index(nextWsIdx);
                if (targetWs) {
                    group.windows.forEach(w => {
                        this._stageParkedWins.delete(w);
                        try { w.change_workspace(targetWs); } catch (_) {}
                    });
                    this._refresh(true);
                }
            }});
        }

        const primaryAppId = group.app?.get_id?.() ?? group.appIds?.[0] ?? null;
        if (primaryAppId) {
            items.push({ label: '排除此应用（始终留在舞台）', action: () => {
                this._captureCardPositions?.();
                this._addExcludedApp(primaryAppId);
            }});
        }

        items.push({ separator: true });

        if (group.windows.length > 1) {
            items.push({ label: '关闭首个窗口', danger: true, action: () => {
                this._captureCardPositions?.();
                win.delete(global.get_current_time());
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 280, () => { this._refresh(true); return GLib.SOURCE_REMOVE; });
            }});
            items.push({ label: `关闭组内全部 (${group.windows.length})`, danger: true, action: () => {
                this._captureCardPositions?.();
                group.windows.forEach(w => w.delete(global.get_current_time()));
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 280, () => { this._refresh(true); return GLib.SOURCE_REMOVE; });
            }});
        } else {
            items.push({ label: '关闭窗口', danger: true, action: () => {
                this._captureCardPositions?.();
                win.delete(global.get_current_time());
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 280, () => { this._refresh(true); return GLib.SOURCE_REMOVE; });
            }});
        }

        items.push({ separator: true });
        items.push({ label: '台前调度设置…', action: () => {
            try { this.openPreferences(); } catch (e) {
                console.error('[nexstage] openPreferences failed:', e.message);
            }
        }});

        const baseItemStyle = 'padding: 7px 12px; border-radius: 7px; text-align: left;';
        items.forEach(entry => {
            if (entry.separator) {
                menu.add_child(new St.Widget({
                    height: 1,
                    x_expand: true,
                    style: `background-color: ${sepColor}; margin: 4px 8px;`,
                }));
                return;
            }
            const item = new St.Button({
                reactive: true,
                track_hover: true,
                x_expand: true,
                style: baseItemStyle,
            });
            item.set_child(new St.Label({
                text: entry.label,
                style: `color: ${entry.danger ? dangerColor : textColor}; font-size: 13px;`,
            }));
            item.connect('enter-event', () => {
                item.style = `${baseItemStyle} background-color: ${hoverBg};`;
            });
            item.connect('leave-event', () => {
                item.style = baseItemStyle;
            });
            item.connect('clicked', () => {
                this._closeContextMenu();
                entry.action();
            });
            menu.add_child(item);
        });

        Main.uiGroup.add_child(menu);
        this._contextMenu = menu;

        // Clamp position inside current monitor so menu never clips off screen bottom/right
        const mon = this._monitor ?? Main.layoutManager.primaryMonitor;
        const [, natW] = menu.get_preferred_width(-1);
        const [, natH] = menu.get_preferred_height(-1);
        const margin = 8;
        const clampedX = Math.max(mon.x + margin, Math.min(Math.round(px) + 4, mon.x + mon.width - natW - margin));
        const clampedY = Math.max(mon.y + margin, Math.min(Math.round(py) + 4, mon.y + mon.height - natH - margin));
        menu.set_position(clampedX, clampedY);

        // Auto-close on click outside (captured-event so clicks anywhere dismiss cleanly)
        this._contextMenuClickId = global.stage.connect('captured-event', (_s, event) => {
            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS) {
                if (event.get_key_symbol() === Clutter.KEY_Escape) {
                    this._closeContextMenu(true);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }
            if (type !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = event.get_coords();
            const [mx, my] = menu.get_transformed_position();
            if (ex >= mx && ex <= mx + menu.width && ey >= my && ey <= my + menu.height)
                return Clutter.EVENT_PROPAGATE;
            this._closeContextMenu(true);
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // ── Stage Manager sidebar ↔ window transition (bypasses Magic Lamp/Dock) ──

    _stripUnminimizeMagicLamp(actor) {
        const effect = actor.get_effect('unminimize-magic-lamp-effect');
        if (effect) {
            try { effect.timerId?.stop(); } catch (_) {}
            try { effect.destroy(); } catch (_) {}
        } else {
            actor.remove_all_transitions();
            try { Main.wm._shellwm.completed_unminimize(actor); } catch (_) {}
        }
    }

    // Smoothly shift existing sidebar cards into their exact post-redraw vertical positions
    // when a newly parked group enters MRU Slot 0 (handles both N→N swap and N→N+1 panel recentering).
    _shiftExistingCardsForTopInsert(wokenIdx, futureCount, extraSkipIdx = -1) {
        if (!this._isVisible || this._layoutMode !== 'vertical' || this._containers.length === 0) return;
        const oldM = this._computeVerticalMetrics(this._groups.length);
        const newM = this._computeVerticalMetrics(futureCount);
        const step = newM.ITEM_H + newM.SPACING;
        const panelShift = newM.panelY - oldM.panelY;
        let nextSlot = 1; // Slot 0 is reserved for the newly parked outgoing group
        this._containers.forEach((c, i) => {
            if ((wokenIdx >= 0 && i === wokenIdx) || (extraSkipIdx >= 0 && i === extraSkipIdx))
                return;
            const newIdx = nextSlot++;
            if (c._shiftedThisSwitch) return;
            c._shiftedThisSwitch = true;
            const targetLocalY = c._baseY + panelShift + (newIdx - i) * step;
            // Sync _baseY immediately so nothing (e.g. hover/fan callbacks) can ever pull the card back up!
            c._baseY = targetLocalY;
            if (Math.abs(targetLocalY - c.y) >= 1) {
                c.ease({
                    y: targetLocalY,
                    duration: Math.max(200, Math.round(280 * this._animSpeed)),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        });
    }

    _parkOtherWindowsToSidebar(keepWinsSet, ws, skipFocusWin = null) {
        if (!ws) return false;
        const outgoingWins = [];
        ws.list_windows().forEach(w => {
            if (!w.minimized && this._isStageManageableWindow(w) && !keepWinsSet.has(w) && w !== skipFocusWin) {
                outgoingWins.push(w);
            }
        });
        if (outgoingWins.length === 0) return false;

        // Cancel any pending debounced refresh so it can never interrupt the in-flight switch
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }

        this._isSwitching = true;
        this._externalSwitchGuard = true;
        this._justLandedWinIds = new Set();

        const tracker = Shell.WindowTracker.get_default();
        const primaryOut = outgoingWins[0];
        const outApp = tracker.get_window_app(primaryOut);
        const outAppId = outApp ? outApp.get_id() : null;
        const outKey = outAppId ? (this._runtimeMergeMap.get(outAppId) ?? outAppId) : null;

        // Detect if the woken group or outgoing group already has a card in the sidebar (avoid N+1 double-count)
        const wokenIdx = this._groups.findIndex(g => g.windows.some(w => keepWinsSet.has(w)));
        const existingOutIdx = outKey
            ? this._groups.findIndex((g, idx) => idx !== wokenIdx && g.key === outKey)
            : -1;
        const removedCount = (wokenIdx >= 0 ? 1 : 0) + (existingOutIdx >= 0 ? 1 : 0);
        const futureCount = Math.min(
            this._maxGroups,
            Math.max(1, this._groups.length - removedCount + (outKey ? 1 : 0))
        );

        if (existingOutIdx >= 0 && this._containers[existingOutIdx]) {
            this._containers[existingOutIdx].ease({
                opacity: 0,
                duration: 60,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        if (this._mruOrdering && outKey) {
            this._promoteMruKey(outKey);
            this._vertOffset = 0;
            this._shiftExistingCardsForTopInsert(wokenIdx, futureCount, existingOutIdx);
        }

        outgoingWins.forEach(w => {
            const outRect = this._getSlotRestingTargetRect(w, 0, futureCount);
            this._animateWindowToSidebar(w, outRect);
        });

        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._externalSwitchGuard = false;
            return GLib.SOURCE_REMOVE;
        });
        this._scheduleSwitchSettle(Math.max(520, Math.round(620 * this._animSpeed)));
        return true;
    }

    _installWmBypass() {
        this._teardownWmBypass();
        this._wmMinAfterSig = global.window_manager.connect_after('minimize', (_wm, actor) => {
            const win = actor?.meta_window;
            if (!win) return;
            if (!this._suppressedMinimize.delete(win)) {
                if (!this._stageEnabled) return;
                // Manual minimize ('-' button or Dock click) — Magic Lamp plays into bottom Dock.
                // Freeze sidebar while MagicLampMinimizeEffect is attached so Clutter.Clone NEVER replays
                // a miniature Magic Lamp inside the card; once Magic Lamp finishes, slide the card in from the edge!
                if (!this._isSwitching && this._isStageManageableWindow(win)) {
                    this._manualFadeGuard = true;
                    if (this._manualFadeTo) { GLib.source_remove(this._manualFadeTo); this._manualFadeTo = null; }

                    const mlEffect = actor.get_effect('minimize-magic-lamp-effect');
                    const mlTimer = mlEffect?.timerId ?? null;
                    let settled = false;
                    let compId = 0, stopId = 0;
                    const onMagicLampDone = () => {
                        if (settled) return;
                        settled = true;
                        if (this._manualFadeTo) { GLib.source_remove(this._manualFadeTo); this._manualFadeTo = null; }
                        if (mlTimer) {
                            if (compId) { try { mlTimer.disconnect(compId); } catch (_) {} compId = 0; }
                            if (stopId) { try { mlTimer.disconnect(stopId); } catch (_) {} stopId = 0; }
                        }
                        this._manualFadeGuard = false;
                        if (this._isSwitching) return;

                        const app = Shell.WindowTracker.get_default().get_window_app(win);
                        const appId = app ? app.get_id() : null;
                        const groupKey = appId ? (this._runtimeMergeMap.get(appId) ?? appId) : null;
                        if (this._mruOrdering && groupKey) {
                            this._promoteMruKey(groupKey);
                            this._vertOffset = 0;
                        }

                        if (this._isVisible) {
                            const prevMap = new Map();
                            const panelY = this._panel?.y ?? 0;
                            this._containers.forEach(c => {
                                if (c._groupRef?.key) prevMap.set(c._groupRef.key, panelY + c._baseY);
                            });
                            this._prevCardScreenY = prevMap;
                            this._manualFadeInWinIds.add(win.get_id());
                            this._buildGroups();
                            this._redraw();
                        } else {
                            this._checkPersistence();
                        }
                    };

                    if (mlTimer) {
                        try { compId = mlTimer.connect('completed', onMagicLampDone); } catch (_) {}
                        try { stopId = mlTimer.connect('stopped', onMagicLampDone); } catch (_) {}
                        this._manualFadeTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 650, () => {
                            this._manualFadeTo = null;
                            onMagicLampDone();
                            return GLib.SOURCE_REMOVE;
                        });
                    } else {
                        this._manualFadeTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                            this._manualFadeTo = null;
                            onMagicLampDone();
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                }
                return;
            }
            const effect = actor.get_effect('minimize-magic-lamp-effect');
            if (effect) {
                try { effect.timerId?.stop(); } catch (_) {}
                try { effect.destroy(); } catch (_) {}
            } else {
                actor.remove_all_transitions();
                try { Main.wm._shellwm.completed_minimize(actor); } catch (_) {}
            }
            // Actor is now hidden by Mutter's completed_minimize — finalize & swap sidebar card on this exact frame
            const pending = this._pendingMinimizeFinalizers.get(win);
            if (pending) pending.finalize();
        });
        this._wmUnminAfterSig = global.window_manager.connect_after('unminimize', (_wm, actor) => {
            const win = actor?.meta_window;
            if (!win) return;

            // Silent restore (e.g. pausing Stage Manager or newly excluding an app): strip Magic Lamp & show cleanly
            if (this._silentUnminimize.delete(win)) {
                this._stageParkedWins.delete(win);
                this._stripUnminimizeMagicLamp(actor);
                actor.show();
                return;
            }
            if (!this._stageEnabled) return;

            // Path A: Explicit Stage Manager unminimize (sidebar click / Shift+Click / desktop restore)
            if (this._suppressedUnminimize.has(win)) {
                const srcInfo = this._suppressedUnminimize.get(win);
                this._suppressedUnminimize.delete(win);
                this._stageParkedWins.delete(win);
                this._stripUnminimizeMagicLamp(actor);
                actor.show();
                this._animateWindowFromSidebar(actor, srcInfo);
                return;
            }

            // Path B: External trigger (Dock click / Alt+Tab) waking a Stage-parked window!
            const shouldStageWake = this._interceptSystemSwitch && this._activateMode === 'focus' &&
                !Main.overview.visible && !Main.overview.animationInProgress &&
                this._stageParkedWins.has(win);

            if (!shouldStageWake) {
                // Path C: Manual Magic Lamp restore from Dock.
                // Immediately hide the warped Clutter.Clone so ZERO frames of miniature Magic Lamp play
                // inside the card, then slide the clean card frame + icon smoothly out to the screen edge!
                const manualC = this._isVisible
                    ? this._containers.find(c => c._groupRef?.windows?.includes(win))
                    : null;
                if (manualC) {
                    manualC._grid?._cards?.forEach(item => {
                        if (item.win === win) item.card?._clone?.hide();
                    });
                    const prevMap = new Map();
                    const panelY = this._panel?.y ?? 0;
                    this._containers.forEach(c => {
                        if (c !== manualC && c._groupRef?.key) prevMap.set(c._groupRef.key, panelY + c._baseY);
                    });
                    this._manualFadeGuard = true;
                    const slideOutX = this._pos === 'right'
                        ? manualC._baseX + this._panelSize
                        : manualC._baseX - this._panelSize;
                    const dur = Math.max(130, Math.round(160 * this._animSpeed));
                    manualC.ease({
                        x: slideOutX,
                        opacity: 0,
                        duration: dur,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    });
                    if (this._manualFadeTo) { GLib.source_remove(this._manualFadeTo); this._manualFadeTo = null; }
                    this._manualFadeTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, dur + 15, () => {
                        this._manualFadeTo = null;
                        this._manualFadeGuard = false;
                        if (this._isVisible && !this._isSwitching) {
                            this._prevCardScreenY = prevMap;
                            this._buildGroups();
                            this._redraw();
                        }
                        this._checkPersistence();
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return;
            }

            this._stageParkedWins.delete(win);
            this._clearDesktopRevealState(false);
            this._stripUnminimizeMagicLamp(actor);

            const ws = global.workspace_manager.get_active_workspace();
            const targetGroup = ws ? this._getGroupForWindow(win, ws) : null;
            const container = targetGroup
                ? this._containers.find(c => c._groupRef?.key === targetGroup.key)
                : null;
            const srcRect = container
                ? this._getGroupRect(container._groupRef)
                : this._getFallbackSidebarRect();
            const startTilt = container?._grid?._perspEffect?._strength ?? 1.0;

            if (container) {
                container.ease({
                    opacity: 0, scale_x: 1.03, scale_y: 1.03,
                    duration: 45, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }

            actor.show();
            this._animateWindowFromSidebar(actor, { rect: srcRect, startTilt });

            if (!this._externalSwitchGuard && ws && targetGroup) {
                this._externalSwitchGuard = true;
                const keepSet = new Set(targetGroup.windows);
                // Bring up any parked sibling/merged windows in the same group
                targetGroup.windows.forEach(w => {
                    if (w !== win && w.minimized && this._stageParkedWins.has(w)) {
                        this._stageParkedWins.delete(w);
                        this._suppressedUnminimize.set(w, { rect: srcRect, startTilt });
                        w.unminimize();
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                            this._suppressedUnminimize?.delete(w);
                            return GLib.SOURCE_REMOVE;
                        });
                        w.raise();
                    }
                });
                const parked = this._parkOtherWindowsToSidebar(keepSet, ws, win);
                if (!parked) {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                        this._externalSwitchGuard = false;
                        return GLib.SOURCE_REMOVE;
                    });
                    this._scheduleSwitchSettle(Math.max(160, Math.round(220 * this._animSpeed)));
                }
            }
        });
    }

    _teardownWmBypass() {
        if (this._wmMinAfterSig) {
            try { global.window_manager.disconnect(this._wmMinAfterSig); } catch (_) {}
            this._wmMinAfterSig = null;
        }
        if (this._wmUnminAfterSig) {
            try { global.window_manager.disconnect(this._wmUnminAfterSig); } catch (_) {}
            this._wmUnminAfterSig = null;
        }
        for (const pending of [...this._pendingMinimizeFinalizers.values()]) {
            try { pending.cancel(); } catch (_) {}
        }
        this._pendingMinimizeFinalizers.clear();
        this._suppressedMinimize.clear();
        this._suppressedUnminimize.clear();
        this._silentUnminimize.clear();
    }

    _getFallbackSidebarRect() {
        const geo = this._geo;
        if (this._pos === 'right') {
            return {
                x: geo.visX + PAD_H,
                y: geo.visY + Math.round((geo.panelH - this._gH) / 2),
                w: this._gW,
                h: this._gH,
            };
        } else if (this._pos === 'bottom') {
            return {
                x: geo.visX + Math.round((geo.panelW - this._gW) / 2),
                y: geo.visY + PAD_H,
                w: this._gW,
                h: this._gH,
            };
        }
        return {
            x: geo.visX + this._panelMargin + PAD_H,
            y: geo.visY + Math.round((geo.panelH - this._gH) / 2),
            w: this._gW,
            h: this._gH,
        };
    }

    _getGroupRect(group) {
        if (!group) return this._getFallbackSidebarRect();
        const container = this._containers.find(c => c._groupRef?.key === group.key);
        const frontCard = container?._grid?._cards?.[0]?.card;
        if (frontCard) {
            const [cx, cy] = frontCard.get_transformed_position();
            const [cw, ch] = frontCard.get_transformed_size();
            if (cw > 10 && ch > 10)
                return { x: cx, y: cy, w: cw, h: ch };
        }
        if (container && container._grid) {
            const [gx, gy] = container._grid.get_transformed_position();
            const [gw, gh] = container._grid.get_transformed_size();
            if (gw > 10 && gh > 10)
                return { x: gx, y: gy, w: gw, h: gh };
        }
        return this._getFallbackSidebarRect();
    }

    // Exact mathematical resting (un-hovered, inactiveScale, 2px-inset) clone rect for an outgoing
    // window landing in `container`, eliminating any hover-scale (1.05x vs 0.92x) snap on handoff.
    _getRestingTargetRect(win, container) {
        if (!container || !container._grid || !this._panel)
            return this._getFallbackSidebarRect();

        const grid = container._grid;
        const sW = grid._gridW || this._gW;
        const sH = grid._gridH || this._gH;
        const sP = grid.x;
        const fr = win.get_frame_rect();
        const { cW, cH } = this._computeCardSize(fr.width || sW, fr.height || sH, sW, sH);
        const inset = 2;
        const innerW = Math.max(1, cW - inset * 2);
        const innerH = Math.max(1, cH - inset * 2);
        const cardBaseX = this._pos === 'right' ? (sW - cW) : 0;
        const cardBaseY = Math.round((sH - cH) / 2);

        const contW = container.width;
        const contH = container.height;
        const restScale = this._inactiveScale;
        const lx = sP + cardBaseX + inset;
        const ly = cardBaseY + inset;

        const scaledX = contW / 2 + (lx - contW / 2) * restScale;
        const scaledY = contH / 2 + (ly - contH / 2) * restScale;
        const scaledW = innerW * restScale;
        const scaledH = innerH * restScale;

        const panelX = this._geo ? this._geo.visX : this._panel.x;
        const panelY = this._panel.y;
        return {
            x: panelX + container._baseX + scaledX,
            y: panelY + container._baseY + scaledY,
            w: scaledW,
            h: scaledH,
        };
    }

    // Exact future resting clone rect for `win` landing in vertical slot `slotIdx` (e.g. MRU slot 0)
    _getSlotRestingTargetRect(win, slotIdx, futureGroupCount) {
        if (this._layoutMode !== 'vertical' || !this._geo) {
            return this._getRestingTargetRect(win, this._containers[slotIdx] ?? this._containers[0] ?? null);
        }
        const { ITEM_H, SPACING, PAD_V, panelY, totH, contW } = this._computeVerticalMetrics(futureGroupCount);
        const sW = this._gW;
        const sH = this._gH;
        const fr = win.get_frame_rect();
        const { cW, cH } = this._computeCardSize(fr.width || sW, fr.height || sH, sW, sH);
        const inset = 2;
        const innerW = Math.max(1, cW - inset * 2);
        const innerH = Math.max(1, cH - inset * 2);
        const cardBaseX = this._pos === 'right' ? (sW - cW) : 0;
        const cardBaseY = Math.round((sH - cH) / 2);

        const posX = this._panelMargin;
        const posY = Math.round(PAD_V + slotIdx * (ITEM_H + SPACING));
        const restScale = this._inactiveScale;
        const lx = PAD_H + cardBaseX + inset;
        const ly = cardBaseY + inset;

        const scaledX = contW / 2 + (lx - contW / 2) * restScale;
        const scaledY = totH / 2 + (ly - totH / 2) * restScale;
        return {
            x: this._geo.visX + posX + scaledX,
            y: panelY + posY + scaledY,
            w: innerW * restScale,
            h: innerH * restScale,
        };
    }

    _buildFlightParams(win, actor, targetRect) {
        const fr = win.get_frame_rect();
        const fw = Math.max(1, fr.width);
        const fh = Math.max(1, fr.height);
        const ax = actor.get_x();
        const ay = actor.get_y();
        const sEnd = Math.max(0.06, Math.min(targetRect.w / fw, targetRect.h / fh));
        const tcy = targetRect.y + targetRect.h / 2;
        const lcy = fr.y + fh / 2 - ay;

        let lx0, endX, endY, signK;
        if (this._pos === 'right') {
            lx0 = fr.x + fw - ax;
            endX = targetRect.x + targetRect.w - ax;
            endY = tcy - ay;
            signK = -1.0;
        } else if (this._pos === 'bottom') {
            lx0 = fr.x + fw / 2 - ax;
            endX = targetRect.x + targetRect.w / 2 - ax;
            endY = tcy - ay;
            signK = 0.0;
        } else {
            lx0 = fr.x - ax;
            endX = targetRect.x - ax;
            endY = tcy - ay;
            signK = 1.0;
        }
        return { fw, lx0, lcy, endX, endY, sEnd, signK };
    }

    _applyFlightTransform(actor, fp, p, tiltProgress, arcY = 0) {
        if (p <= 0.0005 && tiltProgress <= 0.0005) {
            actor.set_transform(null);
            return;
        }
        const s = 1.0 + (fp.sEnd - 1.0) * p;
        const curX = fp.lx0 + (fp.endX - fp.lx0) * p;
        const curY = fp.lcy + (fp.endY - fp.lcy) * p + arcY;
        const t = this._tiltTaper() * Math.max(0, Math.min(1, tiltProgress));

        const t1 = new Graphene.Matrix();
        t1.init_translate(new Graphene.Point3D({ x: -fp.lx0, y: -fp.lcy, z: 0 }));

        let m = t1;
        if (t > 0.0005 && fp.signK !== 0) {
            const zRatio = 1.0 / (1.0 - t) - 1.0;
            const xScale = 1.0 + t * 0.55;
            const k = fp.signK * (zRatio / fp.fw);
            const persp = new Graphene.Matrix();
            persp.init_from_float([
                xScale, 0, 0, k,
                0,      1, 0, 0,
                0,      0, 1, 0,
                0,      0, 0, 1,
            ]);
            m = m.multiply(persp);
        }

        const sc = new Graphene.Matrix();
        sc.init_scale(s, s, 1);
        const t2 = new Graphene.Matrix();
        t2.init_translate(new Graphene.Point3D({ x: curX, y: curY, z: 0 }));

        actor.set_transform(m.multiply(sc).multiply(t2));
    }

    _stopFlightEntry(entry) {
        if (entry.tl) {
            try {
                if (entry.newFrameId) entry.tl.disconnect(entry.newFrameId);
                if (entry.completedId) entry.tl.disconnect(entry.completedId);
                entry.tl.stop();
            } catch (_) {}
            entry.tl = null;
        }
        if (entry.actor) {
            try {
                entry.actor.remove_all_transitions();
                entry.actor.set_transform(null);
                entry.actor.set_scale(1, 1);
                entry.actor.set_translation(0, 0, 0);
                entry.actor.opacity = 255;
            } catch (_) {}
        }
        if (entry.shadow && entry.actor) {
            try {
                const win = entry.actor.meta_window;
                entry.shadow.visible = Boolean(entry.actor.visible && !win?.minimized);
            } catch (_) {}
        }
    }

    _cancelOutgoingAnim(win) {
        const pending = this._pendingMinimizeFinalizers.get(win);
        if (pending) {
            try { pending.cancel(); } catch (_) {}
        }
        const entry = this._outgoingAnims.get(win);
        if (!entry) return;
        this._outgoingAnims.delete(win);
        this._stopFlightEntry(entry);
    }

    _cancelIncomingAnim(win) {
        const entry = this._incomingAnims.get(win);
        if (!entry) return;
        this._incomingAnims.delete(win);
        this._incomingAnimCount = Math.max(0, this._incomingAnimCount - 1);
        this._stopFlightEntry(entry);
    }

    _cancelAllStageAnims() {
        for (const pending of [...this._pendingMinimizeFinalizers.values()]) {
            try { pending.cancel(); } catch (_) {}
        }
        this._pendingMinimizeFinalizers.clear();
        for (const win of [...this._outgoingAnims.keys()]) {
            this._cancelOutgoingAnim(win);
        }
        for (const win of [...this._incomingAnims.keys()]) {
            this._cancelIncomingAnim(win);
        }
    }

    _animateWindowToSidebar(win, targetRect) {
        const actor = win.get_compositor_private();
        if (!actor) {
            this._stageParkedWins.add(win);
            this._suppressedMinimize.add(win);
            win.minimize();
            return;
        }
        this._cancelIncomingAnim(win);
        this._cancelOutgoingAnim(win);

        const shadow = actor.rwcCustomData?.shadow ?? null;
        const shadowVis = shadow ? shadow.visible : undefined;
        if (shadow) shadow.visible = false;

        this._disableUnredirect();
        const fp = this._buildFlightParams(win, actor, targetRect);
        const dur = Math.max(260, Math.round(380 * this._animSpeed));
        const tl = new Clutter.Timeline({ actor, duration: dur });
        const entry = { tl, newFrameId: 0, completedId: 0, actor, shadow, shadowVis };
        this._outgoingAnims.set(win, entry);

        actor.remove_all_transitions();
        actor.opacity = 255;
        entry.newFrameId = tl.connect('new-frame', (source) => {
            if (this._outgoingAnims.get(win) !== entry) return;
            const u = source.get_progress();
            const p = appleSpring(u);
            // Tilt banks smoothly into 3D perspective slightly ahead of landing; subtle downward retreat arc
            const tiltP = Math.pow(p, 0.82);
            const arcY = Math.sin(Math.PI * p) * 14;
            try {
                // Keep window 100% solid (opacity 255) through landing so handoff to the 100% opaque
                // sidebar card has zero brightness dip or blank gap.
                this._applyFlightTransform(actor, fp, p, tiltP, arcY);
            } catch (_) {}
        });
        entry.completedId = tl.connect('completed', () => {
            if (this._outgoingAnims.get(win) !== entry) return;
            this._outgoingAnims.delete(win);
            if (entry.tl) {
                try {
                    if (entry.newFrameId) entry.tl.disconnect(entry.newFrameId);
                    if (entry.completedId) entry.tl.disconnect(entry.completedId);
                    entry.tl.stop();
                } catch (_) {}
                entry.tl = null;
            }
            // Park actor pixel-exact at the resting sidebar card until Mutter's minimize signal fires.
            // Never hide or reset transform before completed_minimize — guarantees 0 blank frames & 0 full-size flash!
            try {
                this._applyFlightTransform(actor, fp, 1.0, 1.0, 0);
                actor.opacity = 255;
            } catch (_) {}

            this._justLandedWinIds?.add(win.get_id());

            let done = false;
            let fallbackTo = null;
            const cleanupActor = () => {
                try {
                    actor.remove_all_transitions();
                    actor.set_transform(null);
                    actor.set_scale(1, 1);
                    actor.set_translation(0, 0, 0);
                    actor.opacity = 255;
                } catch (_) {}
                if (shadow) {
                    try { shadow.visible = Boolean(actor.visible && !win?.minimized); } catch (_) {}
                }
            };
            const cancel = () => {
                if (done) return;
                done = true;
                if (fallbackTo) { GLib.source_remove(fallbackTo); fallbackTo = null; }
                this._pendingMinimizeFinalizers.delete(win);
                this._suppressedMinimize.delete(win);
                cleanupActor();
            };
            const finalize = () => {
                if (done) return;
                done = true;
                if (fallbackTo) { GLib.source_remove(fallbackTo); fallbackTo = null; }
                this._pendingMinimizeFinalizers.delete(win);
                cleanupActor();
                this._maybeRestoreUnredirect();
                // Swap in the formal sidebar card synchronously on the exact same frame actor was hidden
                if (this._isSwitching && this._outgoingAnims.size === 0 && this._pendingMinimizeFinalizers.size === 0) {
                    this._settleSwitchNow();
                }
            };

            if (!win.minimized) {
                this._stageParkedWins.add(win);
                this._pendingMinimizeFinalizers.set(win, { finalize, cancel });
                this._suppressedMinimize.add(win);
                fallbackTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                    fallbackTo = null;
                    this._suppressedMinimize?.delete(win);
                    try { actor.hide(); } catch (_) {}
                    finalize();
                    return GLib.SOURCE_REMOVE;
                });
                win.minimize();
            } else {
                this._stageParkedWins.add(win);
                finalize();
            }
        });
        tl.start();
    }

    _settleSwitchNow() {
        if (this._switchRefreshTo) { GLib.source_remove(this._switchRefreshTo); this._switchRefreshTo = null; }
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        this._isSwitching = false;
        if (this._isVisible) {
            // Preserve live screen Y of remaining cards so N→N-1 (e.g. 2→1) recentering glides smoothly
            const prevMap = new Map();
            const panelY = this._panel?.y ?? 0;
            this._containers.forEach(c => {
                if (c._groupRef?.key && c.opacity > 20) prevMap.set(c._groupRef.key, panelY + c.y);
            });
            this._prevCardScreenY = prevMap;
            this._buildGroups();
            this._redraw();
        }
        this._checkPersistence();
        if (this._isDesktopRevealActive() && this._desktopRevealSidebarMode !== 'keep') {
            this._applyDesktopRevealSidebarState(55);
        } else if (!this._persistMode && this._isVisible) {
            this._hidePanel();
        }
        this._justLandedWinIds = null;
    }

    _scheduleSwitchSettle(delayMs) {
        if (this._switchRefreshTo) { GLib.source_remove(this._switchRefreshTo); this._switchRefreshTo = null; }
        this._switchRefreshTo = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._switchRefreshTo = null;
            this._settleSwitchNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _animateWindowFromSidebar(actor, srcInfo) {
        const win = actor?.meta_window;
        const srcRect = srcInfo?.rect ?? srcInfo;
        const startTilt = srcInfo?.startTilt ?? 1.0;
        if (!win || !srcRect) return;
        this._cancelOutgoingAnim(win);
        this._cancelIncomingAnim(win);
        this._stageParkedWins.delete(win);
        this._disableUnredirect();

        const shadow = actor.rwcCustomData?.shadow ?? null;

        const fp = this._buildFlightParams(win, actor, srcRect);
        const dur = Math.max(280, Math.round(420 * this._animSpeed));
        const tl = new Clutter.Timeline({ actor, duration: dur });
        const entry = { tl, newFrameId: 0, completedId: 0, actor, shadow };
        this._incomingAnims.set(win, entry);
        this._incomingAnimCount++;

        actor.remove_all_transitions();
        // Start pixel-exact at the clicked sidebar card's actual visual rect & tilt before first paint
        this._applyFlightTransform(actor, fp, 1.0, startTilt, 0);
        actor.opacity = 255;
        actor.show();
        // Hide RWC shadow AFTER actor.show() so the visible property binding cannot re-show it mid-flight
        if (shadow) shadow.visible = false;

        entry.newFrameId = tl.connect('new-frame', (source) => {
            if (this._incomingAnims.get(win) !== entry) return;
            const u = source.get_progress();
            const s = appleSpring(u);
            const p = 1.0 - s;
            // Un-tilt smoothly out of the card's actual starting tilt into flat stage; subtle forward lift
            const tiltP = startTilt * Math.pow(p, 0.85);
            const arcY = -Math.sin(Math.PI * s) * 12;
            try {
                this._applyFlightTransform(actor, fp, p, tiltP, arcY);
            } catch (_) {}
        });
        entry.completedId = tl.connect('completed', () => {
            if (this._incomingAnims.get(win) !== entry) return;
            this._incomingAnims.delete(win);
            this._incomingAnimCount = Math.max(0, this._incomingAnimCount - 1);
            this._stopFlightEntry(entry);
            this._maybeRestoreUnredirect();
        });
        tl.start();
    }

    // ── Activate ──────────────────────────────────────────────────────────────

    _activateGroup(group, focusWin = null) {
        if (!group || this._isSwitching) return;
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        const tracker = Shell.WindowTracker.get_default();
        // Cancel pending tooltip timer & desktop-reveal restore state
        if (this._tooltipTimer) { GLib.source_remove(this._tooltipTimer); this._tooltipTimer = null; }
        this._hideTooltip(true);
        this._clearDesktopRevealState(false);

        // Capture clicked container, visual launch rect & current tilt BEFORE any focus change
        const clickedContainer = this._containers.find(c => c._groupRef?.key === group.key) ?? null;
        const clickedIdx = this._groups.findIndex(g => g.key === group.key);
        const srcRect = this._getGroupRect(group);
        const startTilt = clickedContainer?._grid?._perspEffect?._strength ?? 1.0;
        const ws = global.workspace_manager.get_active_workspace();
        const focused = global.display.get_focus_window();

        if (focused) {
            const app = tracker.get_window_app(focused);
            if (app) {
                const fid = app.get_id();
                if (!this._groupStates.has(fid))
                    this._groupStates.set(fid, { savedLayout: new Map(), lastFocused: focused });
                const state = this._groupStates.get(fid);
                state.savedLayout.clear();
                ws?.list_windows().forEach(win => {
                    const wa = tracker.get_window_app(win);
                    if (wa && wa.get_id() === fid)
                        state.savedLayout.set(win, win.get_frame_rect());
                });
            }
        }

        // Freeze sidebar redraws during flight so outgoing card doesn't teleport in prematurely
        this._isSwitching = true;
        this._justLandedWinIds = new Set();

        // Immediately dissolve the clicked thumbnail as the real window lifts out of its exact slot
        this._containers.forEach(c => {
            if (c._groupRef === group) {
                c.reactive = false;
                c.ease({
                    opacity: 0,
                    scale_x: 1.03, scale_y: 1.03,
                    duration: 45,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        });

        let hasOutgoing = false;

        if (this._activateMode === 'focus' && ws) {
            // Cancel any in-flight exit for windows returning to the stage
            group.windows.forEach(win => this._cancelOutgoingAnim(win));

            // Map each outgoing window to its own sidebar container (or vacated clickedContainer in hide-active mode)
            const winToContainer = new Map();
            this._containers.forEach(c => c._groupRef?.windows?.forEach(w => winToContainer.set(w, c)));

            const outgoingWins = [];
            ws.list_windows().forEach(win => {
                if (!win.skip_taskbar && !group.windows.includes(win) && !win.is_attached_dialog() && !win.minimized) {
                    outgoingWins.push(win);
                }
            });

            const primaryOut = outgoingWins.length > 0
                ? ((focused && outgoingWins.includes(focused)) ? focused : outgoingWins[0])
                : null;
            const outApp = primaryOut ? tracker.get_window_app(primaryOut) : null;
            const outAppId = outApp ? outApp.get_id() : null;
            const outKey = outAppId ? (this._runtimeMergeMap.get(outAppId) ?? outAppId) : null;

            const useMruTopSlot = this._mruOrdering && this._hideActiveGroup && outgoingWins.length > 0;
            const futureCount = Math.min(
                this._maxGroups,
                Math.max(1, this._groups.length - (clickedIdx >= 0 ? 1 : 0) + (outKey ? 1 : 0))
            );

            if (useMruTopSlot && outKey) {
                this._promoteMruKey(outKey);
                this._vertOffset = 0;
                this._shiftExistingCardsForTopInsert(clickedIdx, futureCount);
            } else if (this._hideActiveGroup && clickedIdx >= 0 && outKey) {
                // Swap-in-place mode when MRU ordering is disabled
                this._slotOrder.clear();
                this._groups.forEach((g, i) => {
                    if (i !== clickedIdx) this._slotOrder.set(g.key, i);
                });
                this._slotOrder.set(outKey, clickedIdx);
            }

            outgoingWins.forEach(win => {
                let outRect;
                if (useMruTopSlot) {
                    outRect = this._getSlotRestingTargetRect(win, 0, futureCount);
                } else {
                    const targetContainer = winToContainer.get(win) ?? clickedContainer;
                    outRect = this._getRestingTargetRect(win, targetContainer);
                }
                this._animateWindowToSidebar(win, outRect);
                hasOutgoing = true;
            });
        }

        // Bring target group windows back from the sidebar (bypassing Magic Lamp)
        group.windows.forEach(win => {
            this._stageParkedWins.delete(win);
            if (win.minimized) {
                this._suppressedUnminimize.set(win, { rect: srcRect, startTilt });
                win.unminimize();
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._suppressedUnminimize?.delete(win);
                    return GLib.SOURCE_REMOVE;
                });
            }
            win.raise();
        });

        let target = focusWin ?? null;
        if (!target) group.appIds.forEach(id => { if (!target) target = this._groupStates.get(id)?.lastFocused; });
        (target ?? group.windows[0])?.activate(global.get_current_time());

        // Outgoing minimize signal triggers exact 0ms synchronous settle; this acts as safety fallback
        const fallbackDelay = hasOutgoing ? Math.max(520, Math.round(620 * this._animSpeed)) : 120;
        this._scheduleSwitchSettle(fallbackDelay);
    }

    // ── Focus tracking ────────────────────────────────────────────────────────

    _trackFocus() {
        const focused = global.display.get_focus_window();
        if (!focused || !this._isStageManageableWindow(focused)) return;
        const tracker = Shell.WindowTracker.get_default();
        const app     = tracker.get_window_app(focused);
        if (!app) return;
        const id = app.get_id();
        this._lastFocusedStageAppId = id;
        if (!this._groupStates.has(id))
            this._groupStates.set(id, { savedLayout: new Map(), lastFocused: focused });
        else
            this._groupStates.get(id).lastFocused = focused;
    }

    // ── Persistence ───────────────────────────────────────────────────────────

    _checkPersistence() {
        if (!this._stageEnabled) {
            if (this._isVisible) this._hidePanel();
            this._persistMode = false;
            return;
        }
        if (this._isSwitching || this._manualFadeGuard) return;
        // During desktop-reveal 'hide' mode, keep sidebar tucked off-screen (edge hover still pops it out temporarily)
        if (this._isDesktopRevealActive() && this._desktopRevealSidebarMode === 'hide') {
            this._persistMode = false;
            return;
        }
        if (!this._persistEnabled) {
            if (this._persistMode) { this._persistMode = false; this._hidePanel(); }
            return;
        }
        const ws  = global.workspace_manager.get_active_workspace();
        const geo = this._geo;

        // Panel's visible rect on screen
        const px1 = geo.visX;
        const py1 = geo.visY;
        const px2 = geo.visX + geo.panelW;
        const py2 = geo.visY + geo.panelH;

        const mon = this._monitor;

        // Check if any visible window on THIS monitor overlaps the panel area
        const overlapsPanel = ws.list_windows().some(win => {
            if (win.minimized || win.skip_taskbar || win.is_attached_dialog()) return false;
            const r = win.get_frame_rect();
            return r.x < px2 && r.x + r.width  > px1 &&
                   r.y < py2 && r.y + r.height > py1;
        });

        // Also check: are there ANY visible windows on this monitor at all?
        const hasWindowsOnMonitor = ws.list_windows().some(win => {
            if (win.minimized || win.skip_taskbar || win.is_attached_dialog()) return false;
            const r = win.get_frame_rect();
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            return cx >= mon.x && cx < mon.x + mon.width &&
                   cy >= mon.y && cy < mon.y + mon.height;
        });

        // Show panel if: no windows overlap panel OR no windows on this monitor at all
        const clear = !overlapsPanel || !hasWindowsOnMonitor;

        if (clear && !this._persistMode) {
            this._persistMode = true;
            if (!this._isVisible) {
                const startPeek = this._isDesktopRevealActive() && this._desktopRevealSidebarMode === 'peek';
                this._showPanel(startPeek);
            }
        } else if (!clear && this._persistMode) {
            this._persistMode = false;
            this._hidePanel();
        }
    }

    // ── Monitor selection ─────────────────────────────────────────────────────
    // Prefer the monitor containing the focused window; fall back to pointer
    // monitor, then primary.

    _pickMonitor() {
        // Single mode: always use primary monitor so edge trigger works from any monitor
        if (this._multiMonMode === 'single') {
            return Main.layoutManager.primaryMonitor;
        }
        // Separate mode: follow focus
        const focused = global.display.get_focus_window?.();
        if (focused) {
            const idx = global.display.get_monitor_index_for_rect?.(focused.get_frame_rect());
            if (idx != null && idx >= 0 && Main.layoutManager.monitors[idx])
                return Main.layoutManager.monitors[idx];
        }
        const ptrIdx = global.display.get_current_monitor?.();
        if (ptrIdx != null && ptrIdx >= 0 && Main.layoutManager.monitors[ptrIdx])
            return Main.layoutManager.monitors[ptrIdx];
        return Main.layoutManager.primaryMonitor;
    }

    // ── Show / Hide ───────────────────────────────────────────────────────────

    _showPanel(startInPeek = false) {
        if (!this._stageEnabled) return;
        if (this._isVisible) return;
        if (Main.overview.visible) return;

        // If the monitor changed since last build, rebuild before showing
        const newMon = this._pickMonitor();
        if (newMon !== this._monitor) {
            this._monitor = newMon;
            this._rebuild();
            return;  // _rebuild → _showPanel will be called by _checkPersistence or next hover
        }

        // Build fresh cards synchronously BEFORE showing; skip if no background groups exist
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        this._buildGroups();
        if (this._groups.length === 0) {
            this._persistMode = false;
            this._syncEdgeBarrier();
            return;
        }

        this._isVisible = true;
        this._desktopSidebarReceded = Boolean(startInPeek);
        this._cancelHide();
        this._cancelDesktopSidebarDelay();
        this._removeEdgeBarrier();
        this._disableUnredirect();
        this._redraw();

        const geo = this._geo;
        const offPad  = 32; // extra offset so 28px card shadow starts completely offscreen
        const targetY = this._pos === 'bottom' ? geo.visY : this._panel.y;
        const startX  = this._pos === 'left'   ? geo.hidX - offPad
                      : this._pos === 'right'  ? geo.hidX + offPad
                      : geo.visX;
        const startY  = this._pos === 'bottom' ? geo.hidY + offPad : targetY;

        const peekCoords = startInPeek ? this._getPeekCoords() : null;
        const destX = startInPeek ? peekCoords.x : geo.visX;
        const destY = startInPeek ? peekCoords.y : targetY;
        const destOpacity = startInPeek ? 215 : 255;

        this._panel.remove_all_transitions();
        this._panel.set_position(startX, startY);
        // Keep opacity non-zero from frame 0
        this._panel.opacity = destOpacity;
        this._panel.show();
        // Cohesive macOS-style single slide-in
        this._panel.ease({
            x: destX,
            y: destY,
            duration: Math.max(160, Math.round(240 * this._animSpeed)),
            mode: Clutter.AnimationMode.EASE_OUT_QUART,
        });
    }

    _hidePanel() {
        if (!this._isVisible) return;
        this._isVisible = false;
        this._desktopSidebarReceded = false;
        this._cancelHide();
        this._cancelDesktopSidebarDelay();
        this._hideTooltip();
        if (this._refreshTo) { GLib.source_remove(this._refreshTo); this._refreshTo = null; }
        const geo = this._geo;
        const offPad = 32;
        const hideX  = this._pos === 'left'   ? geo.hidX - offPad
                     : this._pos === 'right'  ? geo.hidX + offPad
                     : geo.hidX;
        const hideY  = this._pos === 'bottom' ? geo.hidY + offPad : this._panel.y;

        this._panel.remove_all_transitions();
        this._panel.ease({
            x: hideX,
            y: hideY,
            duration: Math.max(140, Math.round(200 * this._animSpeed)),
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                if (!this._panel || this._isVisible) return;
                this._clearContainers();
                this._panel.destroy_all_children();
                this._panel.hide();
                this._syncEdgeBarrier();
                this._maybeRestoreUnredirect();
            },
        });
    }

    _startHide() {
        if (this._contextMenu) return;
        if (this._isDesktopRevealActive() && this._desktopRevealSidebarMode === 'peek') {
            this._cancelHide();
            this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._hideDelay, () => {
                this._hideTimer = null;
                if (this._isDesktopRevealActive() && this._desktopRevealSidebarMode === 'peek' && !this._dragging) {
                    this._recedePanelToPeek(true);
                }
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        if (this._persistMode) return;
        this._cancelHide();
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._hideDelay, () => {
            this._hidePanel();
            this._hideTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHide() {
        if (this._hideTimer) { GLib.source_remove(this._hideTimer); this._hideTimer = null; }
        if (this._hidePanelTimer) { GLib.source_remove(this._hidePanelTimer); this._hidePanelTimer = null; }
    }
}

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Http} from './lib/http.js';
import {Subprocess} from './lib/subprocess.js';
import {CodexProvider} from './lib/codex.js';
import {ClaudeProvider} from './lib/claude.js';
import {AntigravityProvider} from './lib/antigravity.js';
import {ProviderError} from './lib/provider.js';
import {resolveClaudeCredentialsPath, resolveCodexAuthPath} from './lib/auth.js';
import {newServiceState, recordResult, shouldFetch} from './lib/schedule.js';
import {colorFor, formatAgo, formatClock, formatPlan, formatReset, pickPanelWindow} from './lib/model.js';

// St.BoxLayout gained `orientation` in GNOME 48; 46 and 47 only know `vertical`.
const VERTICAL = 'orientation' in St.BoxLayout.prototype
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

const SERVICES = ['codex', 'claude', 'antigravity'];
const SERVICE_TITLES = {codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity'};
const COLORS = ['green', 'yellow', 'red'];
const PANEL_PREFIX = 'ai-limits-';     // bright, for the dark top bar
const POPUP_PREFIX = 'ai-limits-pct-'; // darker, readable on a light popup
const BG_PREFIX = 'ai-limits-bg-';
const MIN_MANUAL_GAP_MS = 5000;
const STALE_OPACITY = 150;
const WINDOW_TITLES = {session: '5-hour', weekly: 'Weekly'};
const PANEL_MODE_SETTINGS = {
    codex: 'codex-panel-window',
    claude: 'claude-panel-window',
    antigravity: 'antigravity-panel-window',
};
const SHOW_SETTINGS = {codex: 'show-codex', claude: 'show-claude', antigravity: 'show-antigravity'};
/** Services that cost too much to poll on every tick get their own minimum gap. */
const MIN_GAP_SETTINGS = {
    claude: 'claude-refresh-interval-seconds',
    antigravity: 'antigravity-refresh-interval-seconds',
};

function setColorClass(actor, prefix, color) {
    for (const name of COLORS)
        actor.remove_style_class_name(prefix + name);
    if (color)
        actor.add_style_class_name(prefix + color);
}

/** One "5-hour" / "Weekly" line: name, progress bar, percent, reset time. */
class WindowRow {
    constructor(title) {
        this.actor = new St.BoxLayout({style_class: 'ai-limits-row', x_expand: true});

        this._name = new St.Label({text: title, style_class: 'ai-limits-row-name', y_align: Clutter.ActorAlign.CENTER});
        // The fill is sized from the track's laid-out width, so the stylesheet
        // alone decides how wide the bar is. The allocation box is read rather
        // than `width`: while the popup is closed `width` falls back to the
        // preferred width (0) and the bars would come out empty.
        this._track = new St.Widget({style_class: 'ai-limits-track', y_align: Clutter.ActorAlign.CENTER});
        this._fill = new St.Widget({style_class: 'ai-limits-fill'});
        this._track.add_child(this._fill);
        this._usedPct = 0;
        this._track.connect('notify::allocation', () => this._sizeFill());
        this._pct = new St.Label({style_class: 'ai-limits-row-pct', y_align: Clutter.ActorAlign.CENTER});
        this._reset = new St.Label({style_class: 'ai-limits-row-reset', y_align: Clutter.ActorAlign.CENTER});

        this.actor.add_child(this._name);
        this.actor.add_child(this._track);
        this.actor.add_child(this._pct);
        this.actor.add_child(this._reset);
    }

    /** The popup always reads like the official usage page: bar and number show what is used. */
    update(window, now) {
        if (!window) {
            this.actor.hide();
            return;
        }
        this.actor.show();

        const color = colorFor(window.remainingPct);
        this._usedPct = window.usedPct;
        this._sizeFill();
        setColorClass(this._fill, BG_PREFIX, color);
        this._pct.text = `${Math.round(window.usedPct)}% used`;
        setColorClass(this._pct, POPUP_PREFIX, color);
        this._reset.text = formatReset(window, now);
    }

    _sizeFill() {
        if (!this._fill)
            return;
        const trackWidth = this._track.get_allocation_box().get_width();
        const width = Math.round(trackWidth * this._usedPct / 100);
        this._fill.width = width;
        this._fill.visible = width > 0;
    }

    destroy() {
        this._fill.destroy();
        this._fill = null;
        this._track.destroy();
        this._track = null;
        this._name.destroy();
        this._name = null;
        this._pct.destroy();
        this._pct = null;
        this._reset.destroy();
        this._reset = null;
        this.actor.destroy();
        this.actor = null;
    }
}

/** Popup section for one service. */
class ServiceSection {
    constructor(title) {
        this.actor = new St.BoxLayout({...VERTICAL, style_class: 'ai-limits-service', x_expand: true});

        // The line between services; the popup hides it on the first visible one.
        this._divider = new St.Widget({style_class: 'ai-limits-service-divider', x_expand: true});
        this.actor.add_child(this._divider);

        const header = new St.BoxLayout({style_class: 'ai-limits-service-header', x_expand: true});
        this._plan = new St.Label({style_class: 'ai-limits-service-plan', y_align: Clutter.ActorAlign.CENTER});
        header.add_child(new St.Label({text: title, style_class: 'ai-limits-service-name', y_align: Clutter.ActorAlign.CENTER}));
        header.add_child(this._plan);
        this.actor.add_child(header);

        const body = new St.BoxLayout({...VERTICAL, style_class: 'ai-limits-service-body', x_expand: true});
        this.actor.add_child(body);

        this._rows = {session: new WindowRow(WINDOW_TITLES.session), weekly: new WindowRow(WINDOW_TITLES.weekly)};
        body.add_child(this._rows.session.actor);
        body.add_child(this._rows.weekly.actor);

        this._details = new St.BoxLayout({...VERTICAL, x_expand: true});
        this._extraRows = [];
        body.add_child(this._details);

        this._message = new St.Label({style_class: 'ai-limits-error'});
        this._message.clutter_text.line_wrap = true;
        this._message.hide();
        body.add_child(this._message);
    }

    update(entry, now) {
        const {usage, error} = entry;
        this._plan.text = usage ? formatPlan(usage.plan) : '';
        // Antigravity reports equal groups, each shown as a block of its own
        // instead of the main pair of rows.
        const groups = usage?.groups ?? null;
        this._rows.session.update(groups ? null : usage?.session ?? null, now);
        this._rows.weekly.update(groups ? null : usage?.weekly ?? null, now);

        this._clearDetails();
        if (groups) {
            for (const group of groups)
                this._addExtra(group, now);
            if (groups.length === 0)
                this._addDetail('No quota reported', 'ai-limits-note');
        } else if (usage) {
            for (const kind of ['session', 'weekly']) {
                if (!usage[kind])
                    this._addDetail(`${WINDOW_TITLES[kind]} window: not provided for this plan`, 'ai-limits-note');
            }
        }
        if (usage) {
            for (const item of usage.extra)
                this._addExtra(item, now);
            for (const note of usage.notes)
                this._addDetail(note, 'ai-limits-note');
        }

        // Transient errors (rate limit, network) are not worth a red line while
        // the last good numbers are still on screen; the footer says when we retry.
        // A permanent error (HTTP 404, an unreadable answer) is shown too: it will not go away on retry.
        if (error && (error.needsUser || error.kind === 'http' || !usage)) {
            this._message.text = error.message;
            this._message.show();
        } else {
            this._message.hide();
        }
    }

    set dividerVisible(visible) {
        this._divider.visible = visible;
    }

    _clearDetails() {
        for (const row of this._extraRows)
            row.destroy();
        this._extraRows = [];
        this._details.destroy_all_children();
    }

    destroy() {
        this._clearDetails();
        this._rows.session.destroy();
        this._rows.weekly.destroy();
        this._rows = null;
        this._divider.destroy();
        this._divider = null;
        this._plan.destroy();
        this._plan = null;
        this._details.destroy();
        this._details = null;
        this._message.destroy();
        this._message = null;
        this.actor.destroy();
        this.actor = null;
    }

    _addDetail(text, styleClass) {
        const label = new St.Label({text, style_class: styleClass});
        label.clutter_text.line_wrap = true;
        this._details.add_child(label);
    }

    /** A model-specific limit: its name, then the same rows as the main windows. */
    _addExtra(item, now) {
        this._details.add_child(new St.Label({text: item.label, style_class: 'ai-limits-extra-name'}));
        if (item.models?.length > 0)
            this._addDetail(item.models.join(' · '), 'ai-limits-models');
        for (const kind of ['session', 'weekly']) {
            if (!item[kind])
                continue;
            const row = new WindowRow(WINDOW_TITLES[kind]);
            row.update(item[kind], now);
            this._details.add_child(row.actor);
            this._extraRows.push(row);
        }
    }
}

/** Panel button plus popup. Wraps a PanelMenu.Button instead of subclassing it. */
class Indicator {
    constructor(extension, settings) {
        this.button = new PanelMenu.Button(0.0, 'AI Limits');

        this._extension = extension;
        this._settings = settings;
        this._state = null;
        this._tickId = 0;

        this._panelBox = new St.BoxLayout({style_class: 'ai-limits-panel'});
        this._panelValues = {};
        this._panelSeparators = {};
        for (const service of SERVICES) {
            // One separator per service, shown only when something precedes it.
            const separator = new St.Label({text: '/', y_align: Clutter.ActorAlign.CENTER});
            separator.hide();
            this._panelSeparators[service] = separator;
            this._panelBox.add_child(separator);

            this._panelValues[service] = new St.Label({text: '--', style_class: 'ai-limits-panel-value', y_align: Clutter.ActorAlign.CENTER});
            this._panelBox.add_child(this._panelValues[service]);
        }
        this.button.add_child(this._panelBox);

        this._buildMenu();

        this._openStateId = this.button.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._extension.refresh({manual: true});
                this._startTick();
            } else {
                this._stopTick();
            }
        });
    }

    _buildMenu() {
        // Reactive so St does not mark it :insensitive (dimmed text), but with no
        // hover highlight and no activation: this is content, not a menu entry.
        const item = new PopupMenu.PopupBaseMenuItem({reactive: true, activate: false, hover: false, can_focus: false});
        item.remove_style_class_name('popup-inactive-menu-item');
        const box = new St.BoxLayout({...VERTICAL, style_class: 'ai-limits-popup', x_expand: true});

        this._version = new St.Label({
            text: `v${this._extension.metadata['version-name'] ?? this._extension.metadata.version}`,
            style_class: 'ai-limits-version',
            x_align: Clutter.ActorAlign.END,
        });
        box.add_child(this._version);

        this._sections = {};
        for (const service of SERVICES) {
            this._sections[service] = new ServiceSection(SERVICE_TITLES[service]);
            box.add_child(this._sections[service].actor);
        }

        this._footer = new St.Label({style_class: 'ai-limits-footer', text: 'Not updated yet'});
        box.add_child(this._footer);

        const menu = this.button.menu;
        item.add_child(box);
        menu.addMenuItem(item);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refresh = new PopupMenu.PopupMenuItem('Refresh now');
        refresh.connect('activate', () => this._extension.refresh({manual: true, force: true}));
        menu.addMenuItem(refresh);

        const prefs = new PopupMenu.PopupMenuItem('Settings…');
        prefs.connect('activate', () => this._extension.openPreferences());
        menu.addMenuItem(prefs);
    }

    update(state) {
        this._state = state;
        this._render();
    }

    _render() {
        if (!this._state)
            return;

        const now = Date.now();
        const valueMode = this._settings.get_string('panel-value');
        const colors = this._settings.get_boolean('color-thresholds');

        for (const service of SERVICES) {
            const show = this._settings.get_boolean(SHOW_SETTINGS[service]);
            const label = this._panelValues[service];
            label.visible = show;
            this._sections[service].actor.visible = show;
            if (!show)
                continue;

            const entry = this._state[service];
            const pick = pickPanelWindow(entry.usage, this._settings.get_string(PANEL_MODE_SETTINGS[service]));
            const needsUser = entry.error?.needsUser ?? false;
            if (pick) {
                // Keep the last known number through transient errors, just dimmed.
                const value = valueMode === 'used' ? pick.window.usedPct : pick.window.remainingPct;
                label.text = `${Math.round(value)}`;
                label.opacity = entry.error ? STALE_OPACITY : 255;
                setColorClass(label, PANEL_PREFIX, colors ? colorFor(pick.window.remainingPct) : null);
            } else {
                // '?' needs the user (sign in, fix the path); '…' will sort itself out (rate limit, network).
                label.text = needsUser ? '?' : entry.error || entry.inflight ? '…' : '--';
                label.opacity = 255;
                setColorClass(label, PANEL_PREFIX, needsUser && colors ? 'red' : null);
            }
            this._sections[service].update(entry, now);
        }

        let shown = 0;
        for (const service of SERVICES) {
            const visibleHere = this._panelValues[service].visible;
            this._panelSeparators[service].visible = visibleHere && shown > 0;
            this._sections[service].dividerVisible = visibleHere && shown > 0;
            if (visibleHere)
                shown++;
        }

        this._footer.text = this._footerText(now);
    }

    _footerText(now) {
        const visible = SERVICES.filter(service => this._settings.get_boolean(SHOW_SETTINGS[service]));
        const parts = [];
        if (visible.some(service => this._state[service].inflight)) {
            parts.push('Updating…');
        } else {
            const last = Math.max(0, ...visible.map(service => this._state[service].succeededAt));
            parts.push(`Updated ${formatAgo(last, now)}`);
        }
        // Each service backs off on its own; say which one waits and until when.
        for (const service of visible) {
            const entry = this._state[service];
            if (entry.backoffUntil <= now)
                continue;
            const reason = entry.error?.kind === 'server' ? 'server trouble' : 'rate limited';
            parts.push(`${SERVICE_TITLES[service]}: ${reason}, retry at ${formatClock(entry.backoffUntil, now)}`);
        }
        return parts.join(' · ');
    }

    _startTick() {
        this._stopTick();
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._render();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTick() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    destroy() {
        this._stopTick();
        if (this._openStateId) {
            this.button.menu.disconnect(this._openStateId);
            this._openStateId = 0;
        }
        for (const service of SERVICES)
            this._sections[service].destroy();
        this._sections = null;
        this._footer.destroy();
        this._footer = null;
        this._version.destroy();
        this._version = null;
        for (const service of SERVICES)
            this._panelValues[service].destroy();
        this._panelValues = null;
        for (const service of SERVICES)
            this._panelSeparators[service].destroy();
        this._panelSeparators = null;
        this._panelBox.destroy();
        this._panelBox = null;
        this.button.destroy();
        this.button = null;
        this._extension = null;
        this._settings = null;
    }
}

export default class AiLimitsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._http = new Http();
        this._subprocess = new Subprocess();
        this._providers = {
            codex: new CodexProvider(this._http, {
                getPath: () => resolveCodexAuthPath(this._settings.get_string('codex-auth-path')),
                autoRefresh: () => this._settings.get_boolean('auto-refresh-tokens'),
            }),
            claude: new ClaudeProvider(this._http, {
                getPath: () => resolveClaudeCredentialsPath(this._settings.get_string('claude-credentials-path')),
                autoRefresh: () => this._settings.get_boolean('auto-refresh-tokens'),
            }),
            antigravity: new AntigravityProvider(this._subprocess),
        };

        this._state = {};
        for (const service of SERVICES)
            this._state[service] = newServiceState();
        this._timerId = 0;

        this._indicator = new Indicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator.button, 0, 'right');
        this._indicator.update(this._state);

        const refetch = () => {
            this._indicator?.update(this._state); // hide or show a service right away
            this.refresh({force: true});
        };
        const rerender = () => this._indicator?.update(this._state);
        this._settingsIds = [
            this._settings.connect('changed::refresh-interval-seconds', () => this._schedule()),
            this._settings.connect('changed::claude-refresh-interval-seconds', refetch),
            this._settings.connect('changed::antigravity-refresh-interval-seconds', refetch),
            this._settings.connect('changed::show-antigravity', refetch),
            this._settings.connect('changed::antigravity-panel-window', rerender),
            this._settings.connect('changed::codex-auth-path', refetch),
            this._settings.connect('changed::claude-credentials-path', refetch),
            this._settings.connect('changed::auto-refresh-tokens', refetch),
            this._settings.connect('changed::show-codex', refetch),
            this._settings.connect('changed::show-claude', refetch),
            this._settings.connect('changed::codex-panel-window', rerender),
            this._settings.connect('changed::claude-panel-window', rerender),
            this._settings.connect('changed::panel-value', rerender),
            this._settings.connect('changed::color-thresholds', rerender),
        ];

        this.refresh({force: true});
        this._schedule();
    }

    disable() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = null;

        this._indicator?.destroy();
        this._indicator = null;

        this._http?.dispose();
        this._http = null;
        this._subprocess?.dispose();
        this._subprocess = null;
        this._providers = null;
        this._state = null;
        this._settings = null;
    }

    _schedule() {
        if (this._timerId)
            GLib.source_remove(this._timerId);

        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('refresh-interval-seconds'), () => {
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
    }

    /** The service's normal interval: the global one, or its own minimum gap if that is longer. */
    _baseSeconds(service) {
        const base = this._settings.get_int('refresh-interval-seconds');
        const gap = MIN_GAP_SETTINGS[service] ? this._settings.get_int(MIN_GAP_SETTINGS[service]) : 0;
        return Math.max(base, gap);
    }

    /**
     * Ask the visible services that are due. Each one is fetched and drawn on
     * its own, so a slow Antigravity CLI does not hold back the other numbers,
     * and each one backs off on its own: Claude answering 429 does not slow
     * Codex down.
     * manual: the user opened the popup — skipped when data is very fresh.
     * force:  "Refresh now" or a settings change — ignores gaps and backoff.
     */
    refresh({manual = false, force = false} = {}) {
        if (!this._state)
            return;

        const now = Date.now();
        if (manual && !force) {
            const last = Math.max(...SERVICES.map(service => this._state[service].fetchedAt));
            if (now - last < MIN_MANUAL_GAP_MS)
                return;
        }

        for (const service of SERVICES) {
            if (!this._settings.get_boolean(SHOW_SETTINGS[service]))
                continue;
            const gapSetting = MIN_GAP_SETTINGS[service];
            const minGapMs = gapSetting ? this._settings.get_int(gapSetting) * 1000 : 0;
            if (shouldFetch(this._state[service], {now, force, minGapMs}))
                this._fetch(service);
        }
    }

    async _fetch(service) {
        const entry = this._state[service];
        entry.inflight = true;
        this._indicator?.update(this._state);

        let result;
        try {
            result = {usage: await this._providers[service].fetch()};
        } catch (error) {
            result = {error: ProviderError.from(error)};
        }

        if (this._state?.[service] !== entry)
            return; // disabled (or re-enabled) while the request was in flight

        recordResult(entry, result, {now: Date.now(), baseSeconds: this._baseSeconds(service)});
        if (result.error) {
            // Log a given failure once; the popup keeps showing it either way.
            if (entry.loggedError !== result.error.message)
                console.warn(`[AI Limits] ${service}: ${result.error.message}`);
            entry.loggedError = result.error.message;
        }
        this._indicator?.update(this._state);
    }
}

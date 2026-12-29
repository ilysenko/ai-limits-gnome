import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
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
import {elapsedFraction, formatAgo, formatClock, formatPlan, formatReset, panelWindows, windowColor} from './lib/model.js';

// St.BoxLayout gained `orientation` in GNOME 48; 46 and 47 only know `vertical`.
const VERTICAL = 'orientation' in St.BoxLayout.prototype
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

const SERVICES = ['codex', 'claude', 'antigravity'];
const SERVICE_TITLES = {codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity'};
// Shown in the panel once a service displays both of its windows.
const PANEL_LABELS = {codex: 'Cx:', claude: 'C:', antigravity: 'A:'};
// Icon files per 'panel-label-style'; 'letters' has none. Only files named
// "-symbolic" are recolored by St to match the text around them.
const ICON_SUFFIXES = {mono: '-mono-symbolic.svg', gnome: '-gnome-symbolic.svg', color: '-color.svg'};
const COLORS = ['green', 'yellow', 'red'];
const PANEL_PREFIX = 'ai-limits-';     // bright, for the dark top bar
const POPUP_PREFIX = 'ai-limits-pct-'; // darker, readable on a light popup
const BG_PREFIX = 'ai-limits-bg-';
const TRACK_WIDTH = 110; // keep in sync with .ai-limits-track in stylesheet.css
const MARKER_WIDTH = 2; // keep in sync with .ai-limits-marker in stylesheet.css
const MARKER_OVERHANG = 3; // above and below the track; (marker height - track height) / 2
const MIN_MANUAL_GAP_MS = 5000;
const STALE_OPACITY = 150;
const MAX_BACKOFF_SECONDS = 1800;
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
/** Only a remote service can rate-limit us; a failing local tool must not slow the others down. */
const BACKOFF_SERVICES = new Set(['codex', 'claude']);

function setColorClass(actor, prefix, color) {
    for (const name of COLORS)
        actor.remove_style_class_name(prefix + name);
    if (color)
        actor.add_style_class_name(prefix + color);
}

/** The service's icon in the given style, or null when the style uses letters. */
function serviceIcon(extension, service, style) {
    const suffix = ICON_SUFFIXES[style];
    if (!suffix)
        return null;
    return new Gio.FileIcon({file: extension.dir.resolve_relative_path(`icons/${service}${suffix}`)});
}

/** One service in the panel: "41", or "C:41/18" when both windows are shown; an icon can replace "C:". */
class PanelValue {
    constructor(label) {
        this.actor = new St.BoxLayout({style_class: 'ai-limits-panel'});
        this._icon = new St.Icon({style_class: 'ai-limits-panel-icon', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this.actor.add_child(this._icon);
        this._label = this._addLabel(label);
        this._first = this._addLabel('--', 'ai-limits-panel-value');
        this._slash = this._addLabel('/');
        this._second = this._addLabel('', 'ai-limits-panel-value');
        this._slash.hide();
        this._second.hide();
    }

    set labelVisible(visible) {
        this._label.visible = visible;
    }

    /** gicon: null hides the icon. */
    setIcon(gicon) {
        this._icon.visible = gicon !== null;
        if (gicon)
            this._icon.gicon = gicon;
    }

    /** values: one or two of {text, color}. */
    update(values, opacity) {
        const [first, second] = values;
        this._setValue(this._first, first);
        this._slash.visible = Boolean(second);
        this._second.visible = Boolean(second);
        if (second)
            this._setValue(this._second, second);
        this.actor.opacity = opacity;
    }

    _addLabel(text, styleClass = '') {
        const label = new St.Label({text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER});
        this.actor.add_child(label);
        return label;
    }

    _setValue(label, {text, color}) {
        label.text = text;
        setColorClass(label, PANEL_PREFIX, color);
    }

    destroy() {
        this._icon.destroy();
        this._icon = null;
        this._label.destroy();
        this._label = null;
        this._first.destroy();
        this._first = null;
        this._slash.destroy();
        this._slash = null;
        this._second.destroy();
        this._second = null;
        this.actor.destroy();
        this.actor = null;
    }
}

/** One "5-hour" / "Weekly" line: name, progress bar, percent, reset time. */
class WindowRow {
    constructor(title) {
        this.actor = new St.BoxLayout({style_class: 'ai-limits-row', x_expand: true});

        this._name = new St.Label({text: title, style_class: 'ai-limits-row-name', y_align: Clutter.ActorAlign.CENTER});
        this._track = new St.Widget({style_class: 'ai-limits-track', y_align: Clutter.ActorAlign.CENTER});
        this._fill = new St.Widget({style_class: 'ai-limits-fill'});
        this._track.add_child(this._fill);
        // How much of the window has passed: a fill beyond it is ahead of an even pace.
        this._marker = new St.Widget({style_class: 'ai-limits-marker'});
        this._track.add_child(this._marker);
        this._pct = new St.Label({style_class: 'ai-limits-row-pct', y_align: Clutter.ActorAlign.CENTER});
        this._reset = new St.Label({style_class: 'ai-limits-row-reset', y_align: Clutter.ActorAlign.CENTER});

        this.actor.add_child(this._name);
        this.actor.add_child(this._track);
        this.actor.add_child(this._pct);
        this.actor.add_child(this._reset);
    }

    /** The popup always reads like the official usage page: bar and number show what is used. */
    update(window, now, colorMode) {
        if (!window) {
            this.actor.hide();
            return;
        }
        this.actor.show();

        const color = windowColor(window, colorMode, now);
        this._fill.style = `width: ${Math.round(TRACK_WIDTH * window.usedPct / 100)}px;`;
        setColorClass(this._fill, BG_PREFIX, color);
        this._updateMarker(elapsedFraction(window, now));
        this._pct.text = `${Math.round(window.usedPct)}% used`;
        setColorClass(this._pct, POPUP_PREFIX, color);
        this._reset.text = formatReset(window, now);
    }

    _updateMarker(elapsed) {
        this._marker.visible = elapsed !== null;
        if (elapsed === null)
            return;
        // Positions are in physical pixels, unlike the sizes in the stylesheet.
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        this._marker.set_position(
            Math.round((TRACK_WIDTH - MARKER_WIDTH) * elapsed) * scaleFactor,
            -MARKER_OVERHANG * scaleFactor);
    }

    destroy() {
        this._fill.destroy();
        this._fill = null;
        this._marker.destroy();
        this._marker = null;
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
        this._icon = new St.Icon({style_class: 'ai-limits-service-icon', y_align: Clutter.ActorAlign.CENTER, visible: false});
        header.add_child(this._icon);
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

    update(entry, now, colorMode) {
        const {usage, error} = entry;
        this._plan.text = usage ? formatPlan(usage.plan) : '';
        // Antigravity reports equal groups, each shown as a block of its own
        // instead of the main pair of rows.
        const groups = usage?.groups ?? null;
        this._rows.session.update(groups ? null : usage?.session ?? null, now, colorMode);
        this._rows.weekly.update(groups ? null : usage?.weekly ?? null, now, colorMode);

        this._clearDetails();
        if (groups) {
            for (const group of groups)
                this._addExtra(group, now, colorMode);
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
                this._addExtra(item, now, colorMode);
            for (const note of usage.notes)
                this._addDetail(note, 'ai-limits-note');
        }

        // Transient errors (rate limit, network) are not worth a red line while
        // the last good numbers are still on screen; the footer says when we retry.
        const needsUser = error && (error.kind === 'auth' || error.kind === 'file');
        if (error && (needsUser || !usage)) {
            this._message.text = error.message;
            this._message.show();
        } else {
            this._message.hide();
        }
    }

    /** gicon: null hides the icon. */
    setIcon(gicon) {
        this._icon.visible = gicon !== null;
        if (gicon)
            this._icon.gicon = gicon;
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
        this._icon.destroy();
        this._icon = null;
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
    _addExtra(item, now, colorMode) {
        this._details.add_child(new St.Label({text: item.label, style_class: 'ai-limits-extra-name'}));
        if (item.models?.length > 0)
            this._addDetail(item.models.join(' · '), 'ai-limits-models');
        for (const kind of ['session', 'weekly']) {
            if (!item[kind])
                continue;
            const row = new WindowRow(WINDOW_TITLES[kind]);
            row.update(item[kind], now, colorMode);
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

            this._panelValues[service] = new PanelValue(PANEL_LABELS[service]);
            this._panelBox.add_child(this._panelValues[service].actor);
        }
        this.button.add_child(this._panelBox);

        this._buildMenu();
        this.updateIcons();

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

    /** Apply the label style; separate from _render() so the icons are not reloaded on every tick. */
    updateIcons() {
        const style = this._settings.get_string('panel-label-style');
        for (const service of SERVICES) {
            const gicon = serviceIcon(this._extension, service, style);
            this._panelValues[service].setIcon(gicon);
            this._sections[service].setIcon(gicon);
        }
        this._render();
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
        const colorMode = this._settings.get_string('color-mode');

        // "41/18 / 18/69" would be unreadable, so once any service shows both
        // windows they are all labelled and set apart by a space instead.
        // Icons label every service, whichever windows are shown.
        const icons = this._settings.get_string('panel-label-style') in ICON_SUFFIXES;
        const labelled = !icons && SERVICES.some(service =>
            this._settings.get_boolean(SHOW_SETTINGS[service]) &&
            this._settings.get_string(PANEL_MODE_SETTINGS[service]) === 'both');

        for (const service of SERVICES) {
            const show = this._settings.get_boolean(SHOW_SETTINGS[service]);
            const panelValue = this._panelValues[service];
            panelValue.actor.visible = show;
            panelValue.labelVisible = labelled;
            this._sections[service].actor.visible = show;
            if (!show)
                continue;

            const entry = this._state[service];
            const windows = panelWindows(entry.usage, this._settings.get_string(PANEL_MODE_SETTINGS[service]));
            if (windows) {
                // Keep the last known number through transient errors, just dimmed.
                panelValue.update(windows.map(window => window ? {
                    text: `${Math.round(valueMode === 'used' ? window.usedPct : window.remainingPct)}`,
                    color: colors ? windowColor(window, colorMode, now) : null,
                } : {text: '–', color: null}), entry.error ? STALE_OPACITY : 255);
            } else {
                // '?' needs the user (sign in, fix the path); '…' will sort itself out (rate limit, network).
                const needsUser = entry.error && (entry.error.kind === 'auth' || entry.error.kind === 'file');
                panelValue.update([{
                    text: entry.error ? (needsUser ? '?' : '…') : '--',
                    color: needsUser && colors ? 'red' : null,
                }], 255);
            }
            this._sections[service].update(entry, now, colorMode);
        }

        let shown = 0;
        for (const service of SERVICES) {
            const visibleHere = this._panelValues[service].actor.visible;
            this._panelSeparators[service].text = icons ? '  ' : labelled ? ' ' : '/';
            this._panelSeparators[service].visible = visibleHere && shown > 0;
            this._sections[service].dividerVisible = visibleHere && shown > 0;
            if (visibleHere)
                shown++;
        }

        this._footer.text = this._footerText(now);
    }

    _footerText(now) {
        const {updating, backoffUntil, lastSuccess} = this._state;
        const parts = [];
        if (updating)
            parts.push('Updating…');
        else
            parts.push(`Updated ${formatAgo(lastSuccess, now)}`);
        if (backoffUntil > now)
            parts.push(`rate limited, retry at ${formatClock(backoffUntil, now)}`);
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

        this._state = {updating: false, backoffUntil: 0, lastSuccess: 0};
        for (const service of SERVICES)
            this._state[service] = {usage: null, error: null, loggedError: null, fetchedAt: 0};
        this._failures = 0;
        this._timerId = 0;
        this._inflight = null;

        this._indicator = new Indicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator.button, 0, 'right');
        this._indicator.update(this._state);

        const refetch = () => this.refresh({force: true});
        const rerender = () => this._indicator?.update(this._state);
        this._settingsIds = [
            this._settings.connect('changed::refresh-interval-seconds', () => this._schedule()),
            this._settings.connect('changed::claude-refresh-interval-seconds', refetch),
            this._settings.connect('changed::antigravity-refresh-interval-seconds', refetch),
            this._settings.connect('changed::show-antigravity', refetch),
            this._settings.connect('changed::antigravity-panel-window', rerender),
            this._settings.connect('changed::codex-auth-path', refetch),
            this._settings.connect('changed::claude-credentials-path', refetch),
            this._settings.connect('changed::show-codex', refetch),
            this._settings.connect('changed::show-claude', refetch),
            this._settings.connect('changed::codex-panel-window', rerender),
            this._settings.connect('changed::claude-panel-window', rerender),
            this._settings.connect('changed::panel-label-style', () => this._indicator?.updateIcons()),
            this._settings.connect('changed::panel-value', rerender),
            this._settings.connect('changed::color-thresholds', rerender),
            this._settings.connect('changed::color-mode', rerender),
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

        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._intervalSeconds(), () => {
            this._timerId = 0;
            this.refresh();
            this._schedule();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Configured interval, doubled for every consecutive rate-limit failure. */
    _intervalSeconds() {
        const seconds = this._settings.get_int('refresh-interval-seconds');
        return Math.min(MAX_BACKOFF_SECONDS, seconds * 2 ** this._failures);
    }

    /**
     * Fetch usage for the visible services.
     * manual: triggered by the user (menu opened) — skipped when data is very fresh.
     * force: always fetch, even inside a rate-limit backoff.
     */
    refresh({manual = false, force = false} = {}) {
        if (!this._state || this._inflight)
            return;

        const now = Date.now();
        if (!force && manual && now - this._state.lastSuccess < MIN_MANUAL_GAP_MS)
            return;
        if (!force && this._state.backoffUntil > now)
            return;

        this._inflight = this._fetchAll(force).finally(() => {
            this._inflight = null;
        });
    }

    async _fetchAll(force) {
        this._state.updating = true;
        this._indicator?.update(this._state);

        const started = Date.now();
        const results = await Promise.all(SERVICES.map(async service => {
            if (!this._settings?.get_boolean(SHOW_SETTINGS[service]))
                return null;
            // Claude rate-limits eager polling and Antigravity costs a process
            // start, so both keep a minimum gap of their own.
            const gapSetting = MIN_GAP_SETTINGS[service];
            if (gapSetting && !force &&
                started - this._state[service].fetchedAt < this._settings.get_int(gapSetting) * 1000)
                return null;
            try {
                return {service, usage: await this._providers[service].fetch()};
            } catch (error) {
                return {service, error: ProviderError.from(error)};
            }
        }));

        if (!this._state)
            return; // disabled while the requests were in flight

        const now = Date.now();
        let rateLimited = false;
        let anySuccess = false;
        for (const result of results) {
            if (!result)
                continue;
            const entry = this._state[result.service];
            if (result.usage) {
                entry.usage = result.usage;
                entry.error = null;
                entry.loggedError = null;
                entry.fetchedAt = now;
                anySuccess = true;
            } else {
                entry.error = result.error;
                // Count the attempt so a service with its own gap does not retry every tick.
                entry.fetchedAt = now;
                const remote = BACKOFF_SERVICES.has(result.service);
                if (remote && (result.error.kind === 'ratelimit' || result.error.kind === 'http'))
                    rateLimited = true;
                else if (entry.loggedError !== result.error.message)
                    console.warn(`[AI Limits] ${result.service}: ${result.error.message}`);
                // Log a given failure once; the popup keeps showing it either way.
                entry.loggedError = result.error.message;
            }
        }

        if (anySuccess)
            this._state.lastSuccess = now;

        const previousFailures = this._failures;
        if (rateLimited) {
            this._failures = Math.min(this._failures + 1, 6);
            this._state.backoffUntil = now + this._intervalSeconds() * 1000;
        } else {
            this._failures = 0;
            this._state.backoffUntil = 0;
        }
        if (this._failures !== previousFailures)
            this._schedule();

        this._state.updating = false;
        this._indicator?.update(this._state);
    }
}

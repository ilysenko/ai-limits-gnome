import GLib from 'gi://GLib';

import {
    colorFor,
    elapsedFraction,
    formatDuration,
    formatReset,
    normalizeAntigravity,
    normalizeClaude,
    normalizeCodex,
    panelWindows,
    pickPanelWindow,
    projectedUsedPct,
    windowColor,
} from '../extension/lib/model.js';

let failures = 0;
function check(condition, message) {
    if (!condition) {
        failures++;
        printerr(`FAIL: ${message}`);
    }
}

function loadFixture(name) {
    const path = GLib.build_filenamev([GLib.path_get_dirname(import.meta.url.replace('file://', '')), '..', 'fixtures', name]);
    const [, contents] = GLib.file_get_contents(path);
    return JSON.parse(new TextDecoder().decode(contents));
}

// Codex Pro: only a weekly window at the top level, 5h window missing.
const pro = normalizeCodex(loadFixture('codex-usage.json'));
check(pro.plan === 'pro', 'codex pro plan');
check(pro.session === null, 'codex pro has no session window');
check(pro.weekly?.usedPct === 72 && pro.weekly.remainingPct === 28, 'codex pro weekly window from primary slot');
check(pro.weekly.resetsAt === 1788750437000, 'codex reset_at converted to ms');
check(pro.extra.length === 1 && pro.extra[0].label === 'GPT-5.3-Codex-Spark', 'codex additional limit kept');
check(pro.extra[0].session?.remainingPct === 100 && pro.extra[0].weekly?.usedPct === 23, 'codex additional windows classified');
check(pro.notes.includes('3 limit reset credits available'), 'codex reset credits note');

const proSession = pickPanelWindow(pro, 'session');
check(proSession.kind === 'weekly' && proSession.fallback === true, 'session mode falls back to weekly when missing');
check(pickPanelWindow(pro, 'weekly').fallback === false, 'weekly mode direct');
check(pickPanelWindow(pro, 'lowest').kind === 'weekly', 'lowest mode with single window');

// Codex Plus: both windows present.
const plus = normalizeCodex(loadFixture('codex-usage-plus.json'));
check(plus.session?.usedPct === 35 && plus.weekly?.usedPct === 90, 'codex plus both windows');
check(pickPanelWindow(plus, 'session').window.remainingPct === 65, 'session pick');
check(pickPanelWindow(plus, 'lowest').kind === 'weekly', 'lowest picks the tighter window');
check(plus.notes.includes('Credits balance: 12.50'), 'codex credits note');
check(normalizeCodex({credits: {has_credits: true, balance: '62500.0000000000'}}).notes.includes('Credits balance: 62500'), 'codex trims a fixed-point balance');

// Claude
const claude = normalizeClaude(loadFixture('claude-usage.json'), {plan: 'max'});
check(claude.plan === 'max', 'claude plan from credentials');
check(claude.session?.usedPct === 41 && claude.session.remainingPct === 59, 'claude five_hour');
check(claude.session.resetsAt === Date.parse('2026-09-05T18:00:00+00:00'), 'claude resets_at parsed');
check(claude.weekly?.usedPct === 18, 'claude seven_day');
check(claude.extra.length === 2, 'claude extra: opus + scoped limit');
check(claude.extra[0].label === 'Opus' && claude.extra[0].weekly.usedPct === 5, 'claude opus weekly');
check(claude.extra[1].label === 'Opus 5' && claude.extra[1].weekly.usedPct === 12, 'claude scoped limit');

// Antigravity: quota comes as "fraction left", grouped by model family.
const agy = normalizeAntigravity(loadFixture('antigravity-usage.json'));
check(agy.service === 'antigravity', 'antigravity service tag');
check(agy.session?.usedPct === 18 && agy.session.remainingPct === 82, 'antigravity 5h bucket inverted to used%');
check(Math.round(agy.weekly?.usedPct) === 69, 'antigravity weekly bucket');
check(agy.weekly.resetsAt === Date.parse('2026-10-13T09:15:45Z'), 'antigravity reset_time parsed');
check(agy.plan === null && agy.extra.length === 0, 'antigravity shows equal groups, no plan and no extras');
check(agy.groups.map(g => g.label).join('|') === 'Gemini|Argon|Claude · GPT',
    'antigravity groups: short names, Gemini first, Claude/GPT last');
check(agy.groups[0].models.join('|') === 'Gemini 4 Neon|Gemini 4 Hydrogen|Orchestrator (Neon)|Gemini 3.8 Flash',
    'antigravity lists the models sharing the Gemini quota');
check(agy.groups[0].session === agy.session && agy.groups[0].weekly === agy.weekly, 'the Gemini group drives the panel');
check(agy.groups[1].weekly?.usedPct === 75 && agy.groups[1].session === null, 'antigravity Argon has its own weekly quota');
check(agy.groups[1].models.length === 0, 'a group without a model list (Argon) names no models');
check(agy.groups[2].models.join('|') === 'Claude Opus 5.5|Claude Sonnet 5.5|GPT-OSS 120B', 'antigravity Claude/GPT group models');
check(agy.groups[2].weekly?.usedPct === 0 && agy.groups[2].session === null, 'antigravity Claude/GPT group windows');
check(pickPanelWindow(agy, 'lowest').kind === 'weekly', 'antigravity lowest picks weekly');

// A bucket with no window field is treated as the session one.
const agyBare = normalizeAntigravity({command: {data: {groups: [{name: 'G', buckets: [{remaining_fraction: 0.5}]}]}}});
check(agyBare.session?.usedPct === 50 && agyBare.weekly === null, 'antigravity bucket without a window');
check(agyBare.groups[0].label === 'G' && agyBare.groups[0].models.length === 0, 'antigravity group without a description names no models');
check(normalizeAntigravity(null).session === null && normalizeAntigravity({}).groups.length === 0, 'antigravity empty payload');

// Empty / broken payloads do not throw.
check(normalizeCodex(null).session === null && normalizeClaude({}).weekly === null, 'empty payloads');
check(pickPanelWindow(normalizeCodex({}), 'session') === null, 'no windows -> null');

// Panel windows: one for the single modes, a fixed [5-hour, weekly] pair for 'both'.
const both = panelWindows(claude, 'both');
check(both.length === 2 && both[0] === claude.session && both[1] === claude.weekly, 'both mode: 5-hour, then weekly');
const bothPro = panelWindows(pro, 'both');
check(bothPro.length === 2 && bothPro[0] === null && bothPro[1] === pro.weekly, 'both mode keeps the place of a missing window');
check(panelWindows(normalizeCodex({}), 'both') === null && panelWindows(null, 'both') === null, 'both mode without windows -> null');
check(panelWindows(claude, 'weekly').length === 1 && panelWindows(claude, 'weekly')[0] === claude.weekly, 'single mode: one window');
check(panelWindows(null, 'session') === null, 'single mode without usage -> null');

// Helpers
check(colorFor(50) === 'green' && colorFor(49.9) === 'yellow' && colorFor(19) === 'red', 'color thresholds');

// Pace colors: [window hours, % left, hours to reset, expected color].
const HOUR = 3_600_000;
const at = Date.now();
const paceWindow = (hours, left, toReset) =>
    ({usedPct: 100 - left, remainingPct: left, resetsAt: at + toReset * HOUR, windowSeconds: hours * 3600});
for (const [hours, left, toReset, expected] of [
    [168, 30, 1, 'green'], [168, 50, 144, 'red'], [168, 45, 72, 'yellow'], [168, 40, 72, 'red'],
    [168, 54, 68, 'green'], [168, 45, 96, 'red'], [5, 1, 0.85, 'red'],
    [5, 20, 0.25, 'yellow'], [5, 50, 4, 'red'], [5, 50, 2.25, 'yellow'], [5, 45, 2.5, 'red'],
    [5, 60, 2.5, 'green'], [5, 50, 2.5, 'yellow'], // exactly 80% and 100%
    [5, 95, 4.9, 'green'], [5, 80, 4.9, 'red'],
    [5, 4, 0.05, 'yellow'], [5, 0, 0.05, 'red'], [168, 100, 168, 'green'],
])
    check(windowColor(paceWindow(hours, left, toReset), 'pace', at) === expected, `pace: ${left}% left of ${hours}h, reset in ${toReset}h -> ${expected}`);
check(windowColor(paceWindow(168, 20, 1), 'level', at) === 'yellow', 'level mode ignores the reset time');
check(projectedUsedPct(paceWindow(5, 50, 2.5), at) === 100, 'half used at half time -> 100% at the reset');
check(elapsedFraction(paceWindow(168, 50, 42), at) === 0.75, 'elapsed: three quarters of the week');
check(elapsedFraction(paceWindow(5, 50, 6), at) === 0, 'elapsed never goes below zero');
check(elapsedFraction({...paceWindow(5, 50, 1), resetsAt: at - 1}, at) === null &&
    elapsedFraction({...paceWindow(5, 50, 1), windowSeconds: null}, at) === null, 'elapsed unknown -> null');
for (const patch of [{resetsAt: null}, {windowSeconds: null}, {resetsAt: at - 1}])
    check(windowColor({...paceWindow(168, 50, 144), ...patch}, 'pace', at) === 'green', 'pace falls back to the level');
check(formatDuration(45_000) === '45s', 'duration seconds');
check(formatDuration(8 * 60_000) === '8m', 'duration minutes');
check(formatDuration((2 * 3600 + 15 * 60) * 1000) === '2h 15m', 'duration hours');
check(formatDuration((26 * 3600) * 1000) === '1d 2h', 'duration days');
const now = Date.now();
check(formatReset({resetsAt: now - 1000}, now) === 'reset pending', 'past reset');
check(formatReset({resetsAt: now + 3_600_000}, now).startsWith('resets in 1h 0m ('), 'future reset');
check(formatReset({resetsAt: null}, now) === '', 'no reset');

if (failures > 0) {
    printerr(`${failures} check(s) failed`);
    imports.system.exit(1);
}
print('model.test.js: all checks passed');

import GLib from 'gi://GLib';
import {openRouterRanges} from '../extension/lib/openrouter.js';

import {
    colorFor,
    formatDuration,
    formatCost,
    formatReset,
    normalizeAntigravity,
    normalizeClaude,
    normalizeCodex,
    normalizeOpenRouter,
    pickPanelWindow,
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

const analytics = rows => ({data: {data: rows, metadata: {truncated: false}}});
check(normalizeOpenRouter(analytics([])) === 0, 'OpenRouter zero usage');
check(normalizeOpenRouter(loadFixture('openrouter-analytics.json')) === 2.123456, 'OpenRouter analytics usage');
check(normalizeOpenRouter(analytics([{total_usage: 1.25}, {total_usage: 0.5}])) === 1.75, 'OpenRouter sums usage');
const ranges = openRouterRanges(new Date('2026-03-01T12:34:56Z'));
check(new Date(ranges.today).toISOString() === '2026-03-01T00:00:00.000Z', 'OpenRouter UTC today');
check(new Date(ranges.week).toISOString() === '2026-02-23T00:00:00.000Z', 'OpenRouter Monday week');
check(new Date(ranges.month).toISOString() === '2026-03-01T00:00:00.000Z', 'OpenRouter month');
check(new Date(ranges.days90).toISOString() === '2025-12-02T00:00:00.000Z', 'OpenRouter 90 UTC days');
for (const raw of [null, {data: {data: [], metadata: {truncated: true}}},
    ...[undefined, null, '1', -1, NaN, Infinity].map(value => analytics([{total_usage: value}]))]) {
    let rejected = false;
    try {
        normalizeOpenRouter(raw);
    } catch (_error) {
        rejected = true;
    }
    check(rejected, 'OpenRouter rejects invalid or truncated usage');
}
check(formatCost(0) === '$0.00', 'zero daily cost');
check(formatCost(2.5) === '$2.50', 'daily cost in dollars');
check(formatCost(0.0012) === '$0.0012', 'small daily cost');
check(formatCost(0.00001) === '<$0.0001', 'tiny daily cost is not zero');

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

// Helpers
check(colorFor(50) === 'green' && colorFor(49.9) === 'yellow' && colorFor(19) === 'red', 'color thresholds');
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

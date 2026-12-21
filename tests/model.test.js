import {
    colorFor,
    formatAgo,
    formatDuration,
    formatReset,
    normalizeAntigravity,
    normalizeClaude,
    normalizeCodex,
    pickPanelWindow,
} from '../extension/lib/model.js';
import {check, finish, loadFixture} from './harness.js';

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
// The fixture fills both the old seven_day_opus field and a model-scoped
// limits[] entry: only the scoped one is listed, not the same cap twice.
check(claude.extra.length === 1, 'claude extra: the scoped limit replaces seven_day_opus');
check(claude.extra[0].label === 'Opus 5' && claude.extra[0].weekly.usedPct === 12, 'claude scoped limit');
const legacy = normalizeClaude({seven_day_opus: {utilization: 5}, limits: [{group: 'weekly', percent: 9, scope: null}]});
check(legacy.extra.length === 1 && legacy.extra[0].label === 'Opus' && legacy.extra[0].weekly.usedPct === 5,
    'claude seven_day_opus still used when limits[] names no model');

// The answer as the server sent it in December 2026: limits[] repeats the
// plan-wide windows with scope null, which must not turn into extra rows.
const current = normalizeClaude(loadFixture('claude-usage-2026-12.json'));
check(current.session?.usedPct === 4 && current.weekly?.usedPct === 19, 'claude current format windows');
check(current.extra.length === 0, 'claude plan-wide limits[] entries are not listed again');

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

check(formatAgo(0) === 'never' && formatAgo(now - 1000, now) === 'just now' && formatAgo(now - 120_000, now) === '2m ago', 'formatAgo');

finish('model.test.js');

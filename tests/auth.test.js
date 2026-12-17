import GLib from 'gi://GLib';

import {isExpired, jwtExpiryMs, parseClaudeCredentials, parseCodexAuth, resolveCodexAuthPath} from '../extension/lib/auth.js';
import {expandPath} from '../extension/lib/files.js';
import {TokenRefresher} from '../extension/lib/provider.js';
import {OpenRouterProvider} from '../extension/lib/openrouter.js';

let failures = 0;
function check(condition, message) {
    if (!condition) {
        failures++;
        printerr(`FAIL: ${message}`);
    }
}

function fakeJwt(exp) {
    const encode = obj => GLib.base64_encode(new TextEncoder().encode(JSON.stringify(obj)))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    return `${encode({alg: 'none'})}.${encode({exp})}.sig`;
}

const home = GLib.get_home_dir();
check(expandPath('~/x') === `${home}/x`, 'tilde expansion');
check(expandPath('$HOME/y') === `${home}/y`, 'env expansion');
check(expandPath('  ') === '', 'blank path');
check(resolveCodexAuthPath('').endsWith('/auth.json'), 'default codex path');
check(resolveCodexAuthPath('~/custom.json') === `${home}/custom.json`, 'custom codex path');

const future = Math.floor(Date.now() / 1000) + 3600;
const codex = parseCodexAuth({tokens: {access_token: fakeJwt(future), refresh_token: 'r', account_id: 'acc'}});
check(codex.accountId === 'acc' && codex.expiresAtMs === future * 1000, 'codex auth parsed');
check(!isExpired(codex), 'codex token valid');
check(jwtExpiryMs('garbage') === null, 'bad jwt');

let threw = false;
try {
    parseCodexAuth({tokens: {}});
} catch (e) {
    threw = e.name === 'AuthError';
}
check(threw, 'missing codex token throws AuthError');

const claude = parseClaudeCredentials({claudeAiOauth: {accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 1000, subscriptionType: 'max'}});
check(claude.plan === 'max' && isExpired(claude), 'claude expired credentials');

// TokenRefresher: expired token -> refresh -> written back; a second load reuses the file.
async function refresherScenario() {
    let file = {claudeAiOauth: {accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() - 1000, scopes: ['x']}};
    let writes = 0;
    let refreshes = 0;
    const refresher = new TokenRefresher({
        parse: parseClaudeCredentials,
        refresh: async auth => {
            refreshes++;
            check(auth.refreshToken === 'r1', 'refresh uses stored refresh token');
            return {access_token: 'new', refresh_token: 'r2', expires_in: 3600};
        },
        apply: (data, tokens) => {
            data.claudeAiOauth = {...data.claudeAiOauth, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000};
        },
        readJson: async () => ({data: JSON.parse(JSON.stringify(file)), pretty: false}),
        writeJson: async (_path, data) => {
            writes++;
            file = data;
        },
    });

    const first = await refresher.load('/fake', {autoRefresh: true});
    check(first.accessToken === 'new' && refreshes === 1 && writes === 1, 'expired token refreshed and written');
    check(file.claudeAiOauth.scopes[0] === 'x' && file.claudeAiOauth.refreshToken === 'r2', 'other fields preserved, refresh token rotated');

    const second = await refresher.load('/fake', {autoRefresh: true});
    check(second.accessToken === 'new' && refreshes === 1, 'valid token not refreshed again');

    file.claudeAiOauth.expiresAt = Date.now() - 1;
    let denied = false;
    try {
        await refresher.load('/fake', {autoRefresh: false});
    } catch (e) {
        denied = e.name === 'AuthError';
    }
    check(denied, 'expired token without auto refresh throws');
}

async function openRouterScenario() {
    let requests = 0;
    const calls = [];
    const fixtures = ['openrouter-analytics.json', 'openrouter-week.json', 'openrouter-month.json', 'openrouter-days90.json'].map(name => {
        const path = GLib.build_filenamev([GLib.path_get_dirname(import.meta.url.replace('file://', '')), '..', 'fixtures', name]);
        const [, contents] = GLib.file_get_contents(path);
        return JSON.parse(new TextDecoder().decode(contents));
    });
    const http = {request: async (method, url, options) => {
        requests++;
        calls.push({method, url, options});
        const period = requests <= 4 ? requests - 1 : 0;
        return {ok: true, status: 200, json: () => fixtures[period]};
    }};
    const provider = new OpenRouterProvider(http, async () => 'test-key');
    const start = Date.parse('2026-03-03T12:00:00Z');
    const fetch = (seconds, force = false) => provider.fetch({now: new Date(start + seconds * 1000), todayInterval: 300, historyInterval: 3600, force});
    const first = (await fetch(0)).usage;
    check(requests === 4 && first.costs.today === fixtures[0].data.data[0].total_usage && first.costs.week === fixtures[1].data.data[0].total_usage &&
        first.costs.month === fixtures[2].data.data[0].total_usage && first.costs.days90 === fixtures[3].data.data[0].total_usage, 'OpenRouter fetches and stores all periods initially');
    check(calls.every(call => call.method === 'POST' && call.url === 'https://openrouter.ai/api/v1/analytics/query' &&
        call.options.headers.Authorization === 'Bearer test-key' && call.options.json.metrics[0] === 'total_usage'),
    'OpenRouter sends authenticated analytics requests');
    check(calls.map(call => call.options.json.time_range.start).join(',') ===
        '2026-03-03T00:00:00.000Z,2026-03-02T00:00:00.000Z,2026-03-01T00:00:00.000Z,2025-12-04T00:00:00.000Z',
    'OpenRouter requests UTC period boundaries');
    check(calls.every(call => call.options.json.time_range.end === '2026-03-03T12:00:00.000Z'), 'OpenRouter requests share end time');
    check(await fetch(100) === null && requests === 4, 'OpenRouter skips requests inside intervals');
    const today = (await fetch(300)).usage;
    check(requests === 5 && today.costs.week === first.costs.week, 'OpenRouter refreshes today only');
    await fetch(3600);
    check(requests === 9, 'OpenRouter refreshes both groups when due');
    await fetch(3601, true);
    check(requests === 13, 'OpenRouter force refresh bypasses intervals');
    provider.reset();
    await fetch(3602);
    check(requests === 17, 'OpenRouter key change invalidates all periods');

    const beforeMidnight = new Date('2026-03-03T23:59:59Z');
    const afterMidnight = new Date('2026-03-04T00:00:01Z');
    provider.reset();
    await provider.fetch({now: beforeMidnight, todayInterval: 300, historyInterval: 3600});
    await provider.fetch({now: afterMidnight, todayInterval: 300, historyInterval: 3600});
    check(requests === 25, 'OpenRouter refreshes all periods at UTC midnight');
}

async function openRouterErrors() {
    const now = new Date('2026-03-03T12:00:00Z');
    let requests = 0;
    const http = {request: async () => {
        requests++;
        return {ok: true, status: 200, json: () => ({data: {data: [], metadata: {truncated: false}}})};
    }};
    for (const [lookup, message] of [
        [async () => null, 'Add an OpenRouter management key'],
        [async () => { throw new Error('keyring failure'); }, 'Cannot access GNOME Keyring'],
    ]) {
        let error = null;
        try {
            error = (await new OpenRouterProvider(http, lookup).fetch({now})).error;
        } catch (e) {
            error = e;
        }
        check(error?.kind === 'auth' && error.message.includes(message), 'OpenRouter reports missing key or keyring failure');
    }
    check(requests === 0, 'OpenRouter does not request without key');
    for (const [status, kind] of [[401, 'auth'], [403, 'auth'], [429, 'ratelimit'], [500, 'http']]) {
        const failing = {request: async () => ({ok: false, status})};
        let error = null;
        try {
            error = (await new OpenRouterProvider(failing, async () => 'test-key').fetch({now})).error;
        } catch (e) {
            error = e;
        }
        check(error?.kind === kind, `OpenRouter HTTP ${status} classified as ${kind}`);
    }
    const invalid = {request: async () => ({ok: true, status: 200, json: () => ({data: {data: [], metadata: {truncated: true}}})})};
    let error = null;
    try {
        error = (await new OpenRouterProvider(invalid, async () => 'test-key').fetch({now})).error;
    } catch (e) {
        error = e;
    }
    check(error?.kind === 'http', 'OpenRouter rejects truncated analytics response');
}

async function openRouterPartialFailure() {
    let failHistory = true;
    const http = {request: async (_method, _url, options) => {
        const start = options.json.time_range.start;
        const end = options.json.time_range.end;
        const isToday = start.slice(0, 10) === end.slice(0, 10);
        if (!isToday && failHistory)
            return {ok: false, status: 500};
        return {ok: true, status: 200, json: () => ({data: {data: [{total_usage: isToday ? 1 : 2}], metadata: {truncated: false}}})};
    }};
    const provider = new OpenRouterProvider(http, async () => 'test-key');
    const start = Date.parse('2026-03-03T23:58:00Z');
    const fetch = seconds => provider.fetch({now: new Date(start + seconds * 1000), todayInterval: 180, historyInterval: 3600});
    let result = await fetch(0);
    check(result.usage.costs.today === 1 && result.usage.costs.week === undefined && result.error?.kind === 'http', 'OpenRouter shows today on initial history failure');
    result = await fetch(120);
    check(result.usage.costs.today === 1 && result.usage.costs.week === undefined && result.error?.kind === 'http', 'OpenRouter preserves history error at midnight');
    failHistory = false;
    result = await fetch(300);
    check(result.usage.costs.week === 2 && result.error === null, 'OpenRouter retries history after today interval');
    failHistory = true;
    result = await fetch(86400 + 120);
    check(result.usage.costs.days90 === undefined && result.error?.kind === 'http', 'OpenRouter invalidates old history on rollover');
    result = await fetch(86400 + 300);
    check(result.usage.costs.days90 === undefined && result.error?.kind === 'http', 'OpenRouter never clears failed history error with today success');
}

const loop = new GLib.MainLoop(null, false);
Promise.all([refresherScenario(), openRouterScenario(), openRouterErrors(), openRouterPartialFailure()]).catch(e => {
    failures++;
    printerr(`FAIL: async scenario threw ${e}`);
}).finally(() => loop.quit());
loop.run();

if (failures > 0) {
    printerr(`${failures} check(s) failed`);
    imports.system.exit(1);
}
print('auth.test.js: all checks passed');

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {AuthError, parseClaudeCredentials} from '../extension/lib/auth.js';
import {ClaudeProvider} from '../extension/lib/claude.js';
import {CodexProvider} from '../extension/lib/codex.js';
import {FileError} from '../extension/lib/files.js';
import {ProviderError, TokenRefresher} from '../extension/lib/provider.js';
import {FakeHttp, check, fakeJwt, finish, loadFixture, readText, run, tempDir, writeText} from './harness.js';

const HOUR = 3600 * 1000;

/* ---------- ProviderError ---------- */

function kindOf(status) {
    try {
        ProviderError.throwIfFailed({ok: false, status}, 'Claude', 'claude');
    } catch (error) {
        return error.kind;
    }
    return 'ok';
}

check(kindOf(401) === 'auth' && kindOf(403) === 'auth', '401/403 are auth errors');
check(kindOf(429) === 'ratelimit', '429 is a rate limit');
check(kindOf(500) === 'server' && kindOf(503) === 'server', '5xx is a server error');
check(kindOf(404) === 'http' && kindOf(400) === 'http', 'other 4xx is an http error');
check(new ProviderError('x', 'auth').needsUser && new ProviderError('x', 'file').needsUser, 'auth/file need the user');
check(!new ProviderError('x', 'ratelimit').needsUser, 'rate limit does not need the user');
check(new ProviderError('x', 'ratelimit').backsOff && new ProviderError('x', 'server').backsOff, '429 and 5xx back off');
check(!new ProviderError('x', 'http').backsOff && !new ProviderError('x', 'network').backsOff, 'http and network do not back off');
check(ProviderError.from(new FileError('gone')).kind === 'file', 'FileError -> file');
check(ProviderError.from(new AuthError('no')).kind === 'auth', 'AuthError -> auth');
check(ProviderError.from(new Error('boom')).kind === 'network', 'anything else -> network');
let unreadable = null;
try {
    ProviderError.readJson({json: () => JSON.parse('<html>')}, 'Claude');
} catch (error) {
    unreadable = error;
}
check(unreadable?.kind === 'http', 'an unreadable answer is an http error, not a network one');

/* ---------- TokenRefresher races ---------- */

/** A login "file" in memory, with hooks to change it while an exchange is in flight. */
function memoryFile(initial) {
    const store = {data: JSON.parse(JSON.stringify(initial)), writes: 0, failRead: false};
    store.readJson = async () => {
        if (store.failRead)
            throw new FileError('cannot read');
        return {data: JSON.parse(JSON.stringify(store.data)), pretty: true};
    };
    store.writeJson = async (_path, data) => {
        store.writes++;
        store.data = JSON.parse(JSON.stringify(data));
    };
    return store;
}

const applyClaude = (data, tokens) => {
    data.claudeAiOauth = {
        ...data.claudeAiOauth,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + HOUR,
    };
};

const expired = () => ({claudeAiOauth: {accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() - 1000}});

function refresherFor(store, refresh) {
    return new TokenRefresher({
        parse: parseClaudeCredentials,
        refresh,
        apply: applyClaude,
        readJson: store.readJson,
        writeJson: store.writeJson,
    });
}

async function cliRotatesDuringExchange() {
    const store = memoryFile(expired());
    const refresher = refresherFor(store, async () => {
        // The CLI refreshes the same file while our request is out.
        store.data.claudeAiOauth = {accessToken: 'cli', refreshToken: 'r-cli', expiresAt: Date.now() + HOUR};
        return {access_token: 'ours', refresh_token: 'r-ours'};
    });
    const auth = await refresher.load('/fake', {autoRefresh: true});
    check(auth.accessToken === 'cli', 'the CLI\'s newer token wins');
    check(store.writes === 0 && store.data.claudeAiOauth.refreshToken === 'r-cli', 'the CLI\'s tokens are not overwritten');
}

async function cliWritesOtherFieldsDuringExchange() {
    const store = memoryFile(expired());
    const refresher = refresherFor(store, async () => {
        store.data.mcpOAuth = {added: 'by the CLI'};
        return {access_token: 'ours', refresh_token: 'r2'};
    });
    const auth = await refresher.load('/fake', {autoRefresh: true});
    check(auth.accessToken === 'ours' && store.writes === 1, 'our token is written');
    check(store.data.mcpOAuth?.added === 'by the CLI', 'what the CLI stored meanwhile is kept');
    check(store.data.claudeAiOauth.refreshToken === 'r2', 'rotated refresh token stored');
}

async function failedExchangeButCliRotated() {
    const store = memoryFile(expired());
    const refresher = refresherFor(store, async () => {
        store.data.claudeAiOauth = {accessToken: 'cli', refreshToken: 'r-cli', expiresAt: Date.now() + HOUR};
        throw new AuthError('invalid_grant');
    });
    const auth = await refresher.load('/fake', {autoRefresh: true});
    check(auth.accessToken === 'cli' && store.writes === 0, 'a lost race falls back to the CLI\'s token');
}

async function failedExchange() {
    const store = memoryFile(expired());
    const refresher = refresherFor(store, async () => {
        throw new AuthError('invalid_grant');
    });
    let error = null;
    try {
        await refresher.load('/fake', {autoRefresh: true});
    } catch (e) {
        error = e;
    }
    check(error?.message === 'invalid_grant' && store.writes === 0, 'a failed exchange is reported, nothing written');
}

async function unreadableAfterExchange() {
    const store = memoryFile(expired());
    const refresher = refresherFor(store, async () => {
        store.failRead = true;
        return {access_token: 'ours', refresh_token: 'r2'};
    });
    const auth = await refresher.load('/fake', {autoRefresh: true});
    check(auth.accessToken === 'ours' && store.writes === 1 && store.data.claudeAiOauth.refreshToken === 'r2',
        'the spent refresh token is replaced even when the file cannot be read back');
}

async function newerTokenInFileIsUsedAfter401() {
    const store = memoryFile({claudeAiOauth: {accessToken: 'cli', refreshToken: 'r-cli', expiresAt: Date.now() + HOUR}});
    let exchanges = 0;
    const refresher = refresherFor(store, async () => {
        exchanges++;
        return {access_token: 'ours', refresh_token: 'r2'};
    });
    const auth = await refresher.forceRefresh('/fake', 'stale');
    check(auth.accessToken === 'cli' && exchanges === 0, 'after a 401 a newer token already in the file is used as is');
}

async function concurrentRefreshesShareOneExchange() {
    const store = memoryFile(expired());
    let exchanges = 0;
    const refresher = refresherFor(store, async () => {
        exchanges++;
        return {access_token: 'ours', refresh_token: 'r2'};
    });
    const [a, b] = await Promise.all([refresher.forceRefresh('/fake'), refresher.forceRefresh('/fake')]);
    check(exchanges === 1 && a.accessToken === 'ours' && b.accessToken === 'ours', 'concurrent refreshes share one exchange');
}

/* ---------- Claude and Codex providers, against a real file ---------- */

function fileMode(path) {
    const info = Gio.File.new_for_path(path).query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
    return info.get_attribute_uint32('unix::mode') & 0o777;
}

async function claudeRefreshesAndFetches() {
    const path = GLib.build_filenamev([tempDir(), '.credentials.json']);
    writeText(path, JSON.stringify({
        claudeAiOauth: {accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() - 1000, subscriptionType: 'max', scopes: ['user:inference']},
        other: 'kept',
    }, null, 2));

    const http = new FakeHttp([
        {status: 404},                                                      // first token URL gone
        {status: 200, body: {access_token: 'new', refresh_token: 'r2', expires_in: 3600}},
        {status: 200, body: loadFixture('claude-usage-2026-12.json')},
    ]);
    const provider = new ClaudeProvider(http, {getPath: () => path, autoRefresh: () => true});
    const usage = await provider.fetch();

    check(usage.service === 'claude' && usage.plan === 'max' && usage.weekly.usedPct === 19, 'claude usage after refresh');
    check(http.requests.length === 3 && http.requests[1].json.refresh_token === 'r1', 'second token URL used with the stored refresh token');
    check(http.requests[2].headers.Authorization === 'Bearer new', 'usage asked with the new token');
    const stored = JSON.parse(readText(path));
    check(stored.claudeAiOauth.refreshToken === 'r2' && stored.other === 'kept', 'credentials rotated, other fields kept');
    check(readText(path).includes('\n'), 'pretty-printed file stays pretty');
    check(fileMode(path) === 0o600, `credentials file is private (${fileMode(path).toString(8)})`);
}

async function claudeRetriesOnceAfter401() {
    const path = GLib.build_filenamev([tempDir(), '.credentials.json']);
    writeText(path, JSON.stringify({claudeAiOauth: {accessToken: 'revoked', refreshToken: 'r1', expiresAt: Date.now() + HOUR}}));
    // The token has not expired but the server refuses it: exchange it once and retry.
    const http = new FakeHttp([
        {status: 401},
        {status: 200, body: {access_token: 'new', refresh_token: 'r2', expires_in: 3600}},
        {status: 200, body: loadFixture('claude-usage.json')},
    ]);
    const provider = new ClaudeProvider(http, {getPath: () => path, autoRefresh: () => true});
    const usage = await provider.fetch();
    check(usage.session?.usedPct === 41, 'usage fetched after a 401');
    check(http.requests[1].method === 'POST' && http.requests[2].headers.Authorization === 'Bearer new',
        'a refused but unexpired token is exchanged, then the request is retried');
    check(JSON.parse(readText(path)).claudeAiOauth.refreshToken === 'r2', 'new tokens stored after a 401');
}

async function claudeRefusedTwice() {
    const path = GLib.build_filenamev([tempDir(), '.credentials.json']);
    writeText(path, JSON.stringify({claudeAiOauth: {accessToken: 'revoked', refreshToken: 'r1', expiresAt: Date.now() + HOUR}}));
    const http = new FakeHttp([
        {status: 401},
        {status: 200, body: {access_token: 'new', refresh_token: 'r2', expires_in: 3600}},
        {status: 401},
    ]);
    const provider = new ClaudeProvider(http, {getPath: () => path, autoRefresh: () => true});
    let error = null;
    try {
        await provider.fetch();
    } catch (e) {
        error = ProviderError.from(e);
    }
    check(error?.kind === 'auth' && http.requests.length === 3, 'a second 401 is reported, not retried forever');
}

async function claude401WithoutAutoRefresh() {
    const path = GLib.build_filenamev([tempDir(), '.credentials.json']);
    writeText(path, JSON.stringify({claudeAiOauth: {accessToken: 'revoked', refreshToken: 'r1', expiresAt: Date.now() + HOUR}}));
    const http = new FakeHttp([{status: 401}]);
    const provider = new ClaudeProvider(http, {getPath: () => path, autoRefresh: () => false});
    let error = null;
    try {
        await provider.fetch();
    } catch (e) {
        error = ProviderError.from(e);
    }
    check(error?.kind === 'auth' && http.requests.length === 1, 'with token refresh off a 401 touches nothing');
    check(JSON.parse(readText(path)).claudeAiOauth.refreshToken === 'r1', 'file untouched with token refresh off');
}

async function claudeTokenEndpointRateLimited() {
    const path = GLib.build_filenamev([tempDir(), '.credentials.json']);
    writeText(path, JSON.stringify({claudeAiOauth: {accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() - 1000}}));
    const http = new FakeHttp([{status: 429}]);
    const provider = new ClaudeProvider(http, {getPath: () => path, autoRefresh: () => true});
    let error = null;
    try {
        await provider.fetch();
    } catch (e) {
        error = ProviderError.from(e);
    }
    check(error?.kind === 'ratelimit', `a 429 from the token endpoint backs off instead of asking to sign in (${error?.kind})`);
}

async function claudeMissingFile() {
    const provider = new ClaudeProvider(new FakeHttp([]), {getPath: () => '/nonexistent/.credentials.json', autoRefresh: () => true});
    let error = null;
    try {
        await provider.fetch();
    } catch (e) {
        error = ProviderError.from(e);
    }
    check(error?.kind === 'file', 'missing credentials file is a file error');
}

async function codexFetches() {
    const path = GLib.build_filenamev([tempDir(), 'auth.json']);
    const valid = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    writeText(path, JSON.stringify({tokens: {access_token: valid, refresh_token: 'r', account_id: 'acc'}}));
    const http = new FakeHttp([
        {status: 200, body: loadFixture('codex-usage-plus.json')},
        {status: 503},
    ]);
    const provider = new CodexProvider(http, {getPath: () => path, autoRefresh: () => true});
    const usage = await provider.fetch();
    check(usage.service === 'codex' && usage.session !== null, 'codex usage');
    check(http.requests[0].headers['ChatGPT-Account-Id'] === 'acc', 'codex sends the account id');

    let error = null;
    try {
        await provider.fetch();
    } catch (e) {
        error = ProviderError.from(e);
    }
    check(error?.kind === 'server', 'codex 503 is a server error');
}

run(
    cliRotatesDuringExchange,
    cliWritesOtherFieldsDuringExchange,
    failedExchangeButCliRotated,
    failedExchange,
    unreadableAfterExchange,
    newerTokenInFileIsUsedAfter401,
    concurrentRefreshesShareOneExchange,
    claudeRefreshesAndFetches,
    claudeRetriesOnceAfter401,
    claudeRefusedTwice,
    claude401WithoutAutoRefresh,
    claudeTokenEndpointRateLimited,
    claudeMissingFile,
    codexFetches,
);
finish('provider.test.js');

import {AntigravityProvider, looksSignedOut} from '../extension/lib/antigravity.js';
import {ProviderError} from '../extension/lib/provider.js';
import {check, finish, loadFixture, run} from './harness.js';

// Sign-in detection: whole phrases only.
for (const text of [
    'Error: not signed in. Run agy to sign in.',
    'You are not logged in',
    'Please log in first',
    'Login required',
    'UNAUTHENTICATED: request had invalid authentication credentials',
    '401 Unauthorized',
    'Authentication failed',
    'invalid_grant',
    'credentials not found',
    'token expired',
])
    check(looksSignedOut(text), `signed out: "${text}"`);

for (const text of [
    'unexpected field "author" in response',
    'GET https://example.com/oauth/login/status 500',
    'could not resolve host',
    'panic: index out of range',
    '',
])
    check(!looksSignedOut(text), `not a sign-in problem: "${text}"`);

class FakeSubprocess {
    constructor(result) {
        this.result = result;
        this.argv = null;
    }

    async run(argv) {
        this.argv = argv;
        if (this.result instanceof Error)
            throw this.result;
        return {ok: true, timedOut: false, status: 0, stdout: '', stderr: '', ...this.result};
    }
}

async function outcome(result, findCli = () => '/usr/bin/agy') {
    const provider = new AntigravityProvider(new FakeSubprocess(result), {findCli});
    try {
        return {usage: await provider.fetch()};
    } catch (error) {
        return {error: ProviderError.from(error)};
    }
}

async function scenarios() {
    const ok = await outcome({stdout: JSON.stringify(loadFixture('antigravity-usage.json'))});
    check(ok.usage?.groups.length === 3, 'antigravity usage parsed');

    check((await outcome({}, () => '')).error?.kind === 'file', 'missing CLI is a file error');
    check((await outcome(new Error('spawn failed'))).error?.kind === 'file', 'CLI that cannot start is a file error');
    check((await outcome({ok: false, timedOut: true})).error?.kind === 'network', 'timeout is transient');
    check((await outcome({ok: false, status: 1, stderr: 'Error: not signed in'})).error?.kind === 'auth', 'signed out on stderr');
    check((await outcome({stdout: 'Please sign in to continue'})).error?.kind === 'auth', 'signed out on stdout with status 0');

    const crash = await outcome({ok: false, status: 2, stderr: 'unexpected field "author"\nmore'});
    check(crash.error?.kind === 'http' && crash.error.message.endsWith('unexpected field "author"'),
        'an unrelated failure is not mistaken for a sign-in problem');
    check((await outcome({stdout: 'not json'})).error?.kind === 'http', 'unreadable output');
    check((await outcome({stdout: JSON.stringify({status: 'UNAUTHENTICATED'})})).error?.kind === 'auth', 'status UNAUTHENTICATED');
    check((await outcome({stdout: JSON.stringify({status: 'QUOTA_UNAVAILABLE'})})).error?.kind === 'http', 'other status');
}

run(scenarios);
finish('antigravity.test.js');

import {ProviderError} from '../extension/lib/provider.js';
import {MAX_BACKOFF_SECONDS, backoffSeconds, newServiceState, recordResult, shouldFetch} from '../extension/lib/schedule.js';
import {check, finish} from './harness.js';

const now = 1_000_000_000;
const error = kind => ({error: new ProviderError(kind, kind)});

// shouldFetch
const fresh = newServiceState();
check(shouldFetch(fresh, {now}), 'a new service is fetched');
check(!shouldFetch({...fresh, inflight: true}, {now, force: true}), 'never twice at once, even when forced');
check(!shouldFetch({...fresh, fetchedAt: now - 60_000}, {now, minGapMs: 180_000}), 'minimum gap respected');
check(shouldFetch({...fresh, fetchedAt: now - 200_000}, {now, minGapMs: 180_000}), 'due after the gap');
check(!shouldFetch({...fresh, backoffUntil: now + 1}, {now}), 'backoff respected');
check(shouldFetch({...fresh, backoffUntil: now + 1, fetchedAt: now}, {now, force: true, minGapMs: 999_999}), 'force ignores gap and backoff');

// recordResult: a 429 doubles that service's interval, and only that one.
const claude = newServiceState();
const codex = newServiceState();
recordResult(claude, error('ratelimit'), {now, baseSeconds: 180});
check(claude.failures === 1 && claude.backoffUntil === now + 360_000, 'first 429 doubles the interval');
recordResult(claude, error('ratelimit'), {now, baseSeconds: 180});
check(claude.backoffUntil === now + 720_000, 'second 429 doubles it again');
check(codex.backoffUntil === 0 && shouldFetch(codex, {now}), 'another service is not slowed down');

for (let i = 0; i < 10; i++)
    recordResult(claude, error('server'), {now, baseSeconds: 180});
check(claude.backoffUntil === now + MAX_BACKOFF_SECONDS * 1000, '5xx backs off too, capped');
check(backoffSeconds(60, 6) === MAX_BACKOFF_SECONDS && backoffSeconds(60, 1) === 120, 'backoffSeconds');

// Errors that asking less often would not fix do not back off.
for (const kind of ['http', 'auth', 'file', 'network']) {
    const entry = newServiceState();
    recordResult(entry, error('ratelimit'), {now, baseSeconds: 60});
    recordResult(entry, error(kind), {now, baseSeconds: 60});
    check(entry.backoffUntil === 0 && entry.failures === 0 && entry.error.kind === kind, `${kind} clears the backoff`);
}

// A success keeps the numbers and clears the error.
const usage = {service: 'claude'};
recordResult(claude, {usage}, {now, baseSeconds: 180});
check(claude.usage === usage && claude.error === null && claude.failures === 0 && claude.backoffUntil === 0, 'success resets');
check(claude.succeededAt === now && claude.fetchedAt === now && !claude.inflight, 'success timestamps');
recordResult(claude, error('network'), {now: now + 1, baseSeconds: 180});
check(claude.usage === usage && claude.error.kind === 'network', 'last good numbers kept through an error');
check(claude.succeededAt === now && claude.fetchedAt === now + 1, 'an error counts as an attempt, not a success');

finish('schedule.test.js');

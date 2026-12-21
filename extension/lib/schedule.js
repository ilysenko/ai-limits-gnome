/**
 * When to ask each service, kept apart from the UI so it can be tested.
 *
 * Every service has its own state and its own backoff: Claude answering 429
 * must not slow Codex down, and a permanent error (HTTP 404, an unreadable
 * answer) is shown but does not stretch the interval, since asking less often
 * would not fix it.
 */

export const MAX_BACKOFF_SECONDS = 1800;
const MAX_DOUBLINGS = 6;

export function newServiceState() {
    return {
        usage: null,       // last good answer, kept through errors
        error: null,       // ProviderError of the last attempt, null after a success
        loggedError: null, // message already written to the journal
        fetchedAt: 0,      // last attempt, successful or not (ms)
        succeededAt: 0,    // last success (ms)
        failures: 0,       // consecutive backoff-worthy failures
        backoffUntil: 0,   // no automatic attempt before this (ms)
        inflight: false,
    };
}

/**
 * Whether to ask a service now.
 * force:   the user pressed "Refresh now" (ignores gap and backoff).
 * minGapMs: the service's own minimum gap between attempts.
 */
export function shouldFetch(entry, {now, force = false, minGapMs = 0}) {
    if (entry.inflight)
        return false;
    if (force)
        return true;
    if (entry.backoffUntil > now)
        return false;
    return now - entry.fetchedAt >= minGapMs;
}

/** Seconds to wait after `failures` consecutive backoff-worthy failures. */
export function backoffSeconds(baseSeconds, failures) {
    return Math.min(MAX_BACKOFF_SECONDS, baseSeconds * 2 ** failures);
}

/**
 * Store one attempt's outcome. `result` is {usage} or {error} (a ProviderError).
 * baseSeconds is the service's normal interval, which the backoff doubles.
 */
export function recordResult(entry, result, {now, baseSeconds}) {
    entry.fetchedAt = now;
    entry.inflight = false;

    if (result.usage) {
        entry.usage = result.usage;
        entry.error = null;
        entry.loggedError = null;
        entry.succeededAt = now;
        entry.failures = 0;
        entry.backoffUntil = 0;
        return;
    }

    entry.error = result.error;
    if (result.error.backsOff) {
        entry.failures = Math.min(entry.failures + 1, MAX_DOUBLINGS);
        entry.backoffUntil = now + backoffSeconds(baseSeconds, entry.failures) * 1000;
    } else {
        entry.failures = 0;
        entry.backoffUntil = 0;
    }
}

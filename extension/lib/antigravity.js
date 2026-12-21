import GLib from 'gi://GLib';

import {normalizeAntigravity} from './model.js';
import {ProviderError} from './provider.js';

const TIMEOUT_SECONDS = 45;

/**
 * What a signed-out CLI prints. Kept to whole phrases: a bare "auth" or
 * "login" also turns up in unrelated failures (an "author" field, a URL path),
 * and calling those "not signed in" sends the user to the wrong fix.
 */
const SIGNED_OUT = new RegExp([
    'not (?:signed|logged) in',
    'please (?:sign|log) ?in',
    '(?:sign|log)[ -]?in (?:is )?required',
    'unauthenticated',
    'unauthori[sz]ed',
    'authentication (?:is )?(?:required|failed|expired)',
    'invalid[_ ]grant',
    '(?:credentials?|token) (?:not found|missing|expired|revoked|invalid)',
    '(?:expired|invalid|missing) (?:credentials?|token)',
    'no (?:credentials?|account) (?:found|available)',
].join('|'), 'i');

/** True when the CLI's output says it is not signed in. */
export function looksSignedOut(text) {
    return SIGNED_OUT.test(text ?? '');
}

/**
 * The CLI's default install location, then PATH; '' when neither has it.
 * ~/.local/bin comes first because a GNOME session does not always have it on PATH.
 */
export function findAntigravityCli() {
    const local = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'agy']);
    if (GLib.file_test(local, GLib.FileTest.IS_EXECUTABLE))
        return local;
    return GLib.find_program_in_path('agy') ?? '';
}

/** Antigravity (Gemini) quota, read by running the Antigravity CLI. */
export class AntigravityProvider {
    constructor(subprocess, {findCli = findAntigravityCli} = {}) {
        this._subprocess = subprocess;
        this._findCli = findCli;
    }

    async fetch() {
        const agy = this._findCli();
        if (!agy)
            throw new ProviderError('The Antigravity CLI (agy) is not installed. Get it from antigravity.google.', 'file');

        // Print mode: no TTY, no conversation, no quota spent. The log file would
        // otherwise pile up one ~20 KB file per call.
        const argv = [agy, '-p', '/usage', '--output-format', 'json', '--log-file', '/dev/null'];
        let result;
        try {
            result = await this._subprocess.run(argv, {timeoutSeconds: TIMEOUT_SECONDS});
        } catch (error) {
            throw new ProviderError(`Cannot run the Antigravity CLI (${agy}).`, 'file');
        }

        if (result.timedOut)
            throw new ProviderError(`The Antigravity CLI did not answer within ${TIMEOUT_SECONDS}s.`, 'network');

        if (!result.ok)
            throw this._failure(result);

        let payload;
        try {
            payload = JSON.parse(result.stdout);
        } catch (error) {
            // Some versions print the sign-in prompt on stdout with exit status 0.
            if (looksSignedOut(result.stdout))
                throw this._signedOut();
            throw new ProviderError('The Antigravity CLI returned output this version cannot read.', 'http');
        }

        if (payload?.status && payload.status !== 'SUCCESS') {
            if (looksSignedOut(`${payload.status} ${payload.message ?? payload.error ?? ''}`))
                throw this._signedOut();
            throw new ProviderError(`The Antigravity CLI reported ${payload.status}.`, 'http');
        }

        return normalizeAntigravity(payload);
    }

    _signedOut() {
        return new ProviderError('The Antigravity CLI is not signed in. Run `agy` once and sign in.', 'auth');
    }

    /** The CLI reports a missing login on stderr rather than with its own exit code. */
    _failure(result) {
        if (looksSignedOut(`${result.stderr}\n${result.stdout}`))
            return this._signedOut();

        const detail = result.stderr.trim().split('\n')[0] || `exit status ${result.status}`;
        return new ProviderError(`The Antigravity CLI failed: ${detail}`, 'http');
    }
}

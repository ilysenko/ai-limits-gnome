import {AuthError, isExpired} from './auth.js';

/**
 * Error shown in the popup; `kind` drives the panel marker and the backoff.
 *
 *   file      the login file or CLI is missing or unreadable   (needs the user)
 *   auth      not signed in, token rejected or not refreshable (needs the user)
 *   ratelimit HTTP 429                                         (backs off)
 *   server    HTTP 5xx                                         (backs off)
 *   http      any other HTTP failure or an unreadable answer   (no backoff)
 *   network   no connection, timeout                           (retried next tick)
 */
export class ProviderError extends Error {
    constructor(message, kind) {
        super(message);
        this.name = 'ProviderError';
        this.kind = kind;
    }

    /** Errors only the user can fix: the panel shows `?` for these. */
    get needsUser() {
        return this.kind === 'auth' || this.kind === 'file';
    }

    /** Errors that mean "ask less often": only these slow a service down. */
    get backsOff() {
        return this.kind === 'ratelimit' || this.kind === 'server';
    }

    static throwIfFailed(response, service, loginCommand) {
        if (response.ok)
            return;
        const status = response.status;
        if (status === 401 || status === 403)
            throw new ProviderError(`${service} rejected the token (HTTP ${status}). Run \`${loginCommand}\` to sign in again.`, 'auth');
        if (status === 429)
            throw new ProviderError(`${service} is rate limiting usage requests (HTTP 429).`, 'ratelimit');
        if (status >= 500)
            throw new ProviderError(`${service} usage server is having trouble (HTTP ${status}).`, 'server');
        throw new ProviderError(`${service} usage request failed (HTTP ${status}).`, 'http');
    }

    /** The JSON body of a successful response; an unreadable one is an 'http' error, not a network one. */
    static readJson(response, service) {
        try {
            return response.json();
        } catch (error) {
            throw new ProviderError(`${service} returned an answer this version cannot read.`, 'http');
        }
    }

    static from(error) {
        if (error instanceof ProviderError)
            return error;
        if (error instanceof AuthError)
            return new ProviderError(error.message, 'auth');
        if (error?.name === 'FileError')
            return new ProviderError(error.message, 'file');
        return new ProviderError(error?.message ?? String(error), 'network');
    }
}

/**
 * Loads a login file, refreshes the access token when it has expired and
 * writes the rotated tokens back, the way the CLIs themselves do.
 *
 * Refresh tokens are single use, and the CLI may refresh the same file at the
 * same time, so:
 *  - the file is re-read right before a refresh (the CLI may have done it);
 *  - after a failed exchange it is read once more (the CLI may have won);
 *  - after a successful exchange it is read again and the new tokens are
 *    written onto what is there *now*, so nothing the CLI stored meanwhile is
 *    overwritten; if the CLI rotated the tokens itself in the meantime, its
 *    tokens are kept and ours are dropped.
 */
export class TokenRefresher {
    constructor({parse, refresh, apply, readJson, writeJson}) {
        this._parse = parse;
        this._refresh = refresh;
        this._apply = apply;
        this._readJson = readJson;
        this._writeJson = writeJson;
        this._inflight = null;
    }

    async load(path, {autoRefresh}) {
        const {data} = await this._readJson(path);
        const auth = this._parse(data);
        if (!isExpired(auth))
            return auth;
        if (!autoRefresh)
            throw new AuthError('Access token has expired. Enable token refresh in the settings or run the CLI once.');
        return this.forceRefresh(path);
    }

    /**
     * Refresh now. `rejectedToken` is an access token the server has just
     * refused (HTTP 401): it is exchanged even though it has not expired yet,
     * unless the file already holds a different, valid one.
     */
    forceRefresh(path, rejectedToken = null) {
        if (!this._inflight) {
            this._inflight = this._doRefresh(path, rejectedToken).finally(() => {
                this._inflight = null;
            });
        }
        return this._inflight;
    }

    async _doRefresh(path, rejectedToken) {
        const original = await this._readJson(path);
        const current = this._parse(original.data);
        if (!isExpired(current, 0) && current.accessToken !== rejectedToken)
            return current; // the CLI already refreshed it

        let tokens;
        try {
            tokens = await this._refresh(current);
        } catch (error) {
            const {auth} = await this._reread(path);
            if (auth && auth.accessToken !== current.accessToken && !isExpired(auth, 0))
                return auth;
            throw error;
        }

        // The old refresh token is spent now: from here on the new one must be
        // stored, so a file that cannot be read back falls back to the copy
        // read before the exchange.
        const latest = await this._reread(path);
        if (latest.auth && latest.auth.accessToken !== current.accessToken && !isExpired(latest.auth, 0))
            return latest.auth;

        const target = latest.auth ? latest : original;
        this._apply(target.data, tokens);
        await this._writeJson(path, target.data, target.pretty);
        return this._parse(target.data);
    }

    /** {data, pretty, auth} of the file as it is now; auth is null when it cannot be read. */
    async _reread(path) {
        try {
            const {data, pretty} = await this._readJson(path);
            return {data, pretty, auth: this._parse(data)};
        } catch (error) {
            return {data: null, pretty: false, auth: null};
        }
    }
}

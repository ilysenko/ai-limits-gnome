import {ProviderError} from './provider.js';
import {normalizeOpenRouter} from './model.js';

const URL = 'https://openrouter.ai/api/v1/analytics/query';

async function secretApi() {
    const {default: Secret} = await import('gi://Secret');
    const schema = Secret.Schema.new('org.gnome.shell.extensions.ai-limits', Secret.SchemaFlags.NONE,
        {service: Secret.SchemaAttributeType.STRING});
    return {Secret, schema};
}

export async function lookupOpenRouterKey() {
    const {Secret, schema} = await secretApi();
    return new Promise((resolve, reject) => {
        Secret.password_lookup(schema, {service: 'openrouter'}, null, (source, result) => {
            try {
                resolve(Secret.password_lookup_finish(result));
            } catch (error) {
                reject(error);
            }
        });
    });
}

export async function storeOpenRouterKey(key) {
    const {Secret, schema} = await secretApi();
    return new Promise((resolve, reject) => {
        const done = (_source, result) => {
            try {
                const ok = key ? Secret.password_store_finish(result) : Secret.password_clear_finish(result);
                if (!ok)
                    throw new Error('Keyring operation failed');
                resolve();
            } catch (error) {
                reject(error);
            }
        };
        if (key)
            Secret.password_store(schema, {service: 'openrouter'}, Secret.COLLECTION_DEFAULT,
                'AI Limits OpenRouter API key', key, null, done);
        else
            Secret.password_clear(schema, {service: 'openrouter'}, null, done);
    });
}

/** UTC calendar boundaries; the 90-day window includes today. */
export function openRouterRanges(now) {
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return {
        today,
        week: today - ((now.getUTCDay() + 6) % 7) * 86400000,
        month: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        days90: today - 89 * 86400000,
    };
}

export class OpenRouterProvider {
    constructor(http, lookupKey = lookupOpenRouterKey) {
        this._http = http;
        this._lookupKey = lookupKey;
        this.reset();
    }

    reset() {
        this._generation = (this._generation ?? 0) + 1;
        this._costs = {};
        this._attempts = {};
        this._boundaries = {};
        this._errors = {};
    }

    async fetch({force = false, todayInterval = 180, historyInterval = 3600, now = new Date()} = {}) {
        const ranges = openRouterRanges(now);
        const time = now.getTime();
        const groups = {
            today: ['today'],
            history: ['week', 'month', 'days90'],
        };
        const due = Object.entries(groups).filter(([group, periods]) => {
            const interval = group === 'today' ? todayInterval : historyInterval;
            const changed = periods.some(period => this._boundaries[period] !== ranges[period]);
            const retryInterval = this._errors[group] ? Math.min(interval, todayInterval) : interval;
            return force || changed || this._attempts[group] === undefined || time - this._attempts[group] >= retryInterval * 1000;
        });
        if (due.length === 0)
            return null;
        const generation = this._generation;
        for (const [group, periods] of due) {
            this._attempts[group] = time;
            for (const period of periods) {
                if (this._boundaries[period] !== undefined && this._boundaries[period] !== ranges[period])
                    delete this._costs[period];
                this._boundaries[period] = ranges[period];
            }
        }
        let key;
        try {
            key = await this._lookupKey();
        } catch (_error) {
            const error = new ProviderError('Cannot access GNOME Keyring. Check that libsecret is installed and the keyring is unlocked.', 'auth');
            if (generation !== this._generation)
                return null;
            for (const [group] of due)
                this._errors[group] = error;
            return this._result();
        }
        if (!key) {
            const error = new ProviderError('Add an OpenRouter management key in preferences.', 'auth');
            if (generation !== this._generation)
                return null;
            for (const [group] of due)
                this._errors[group] = error;
            return this._result();
        }
        const results = await Promise.allSettled(due.map(async ([, periods]) => {
            const entries = await Promise.all(periods.map(async period => {
                const start = ranges[period];
                const response = await this._http.request('POST', URL, {
                    headers: {'Authorization': `Bearer ${key}`, 'Accept': 'application/json'},
                    json: {metrics: ['total_usage'], time_range: {start: new Date(start).toISOString(), end: now.toISOString()}},
                });
                if (response.status === 401 || response.status === 403)
                    throw new ProviderError('OpenRouter rejected the management key or its analytics permission. Check preferences.', 'auth');
                ProviderError.throwIfFailed(response, 'OpenRouter', '');
                try {
                    return [period, normalizeOpenRouter(response.json())];
                } catch (_error) {
                    throw new ProviderError('OpenRouter returned invalid usage.', 'http');
                }
            }));
            return entries;
        }));
        if (generation !== this._generation)
            return null;
        for (let i = 0; i < results.length; i++) {
            const group = due[i][0];
            const result = results[i];
            if (result.status === 'fulfilled') {
                Object.assign(this._costs, Object.fromEntries(result.value));
                delete this._errors[group];
            } else {
                this._errors[group] = ProviderError.from(result.reason);
            }
        }
        return this._result();
    }

    _result() {
        return {
            usage: {service: 'openrouter', costs: {...this._costs}, session: null, weekly: null, extra: [], notes: []},
            error: Object.values(this._errors)[0] ?? null,
        };
    }
}

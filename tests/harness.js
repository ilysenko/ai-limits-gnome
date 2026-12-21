// Tiny test harness for plain gjs: check() records failures, run() drives
// async scenarios on a main loop, finish() prints the result and sets the exit status.

import GLib from 'gi://GLib';

let failures = 0;

export function check(condition, message) {
    if (!condition) {
        failures++;
        printerr(`FAIL: ${message}`);
    }
}

/** Run async scenarios one after another on a GLib main loop. */
export function run(...scenarios) {
    const loop = new GLib.MainLoop(null, false);
    (async () => {
        for (const scenario of scenarios) {
            try {
                await scenario();
            } catch (error) {
                failures++;
                printerr(`FAIL: ${scenario.name} threw ${error}\n${error.stack ?? ''}`);
            }
        }
    })().finally(() => loop.quit());
    loop.run();
}

export function finish(name) {
    if (failures > 0) {
        printerr(`${name}: ${failures} check(s) failed`);
        imports.system.exit(1);
    }
    print(`${name}: all checks passed`);
}

export function fixturePath(name) {
    const dir = GLib.path_get_dirname(import.meta.url.replace('file://', ''));
    return GLib.build_filenamev([dir, '..', 'fixtures', name]);
}

export function loadFixture(name) {
    const [, contents] = GLib.file_get_contents(fixturePath(name));
    return JSON.parse(new TextDecoder().decode(contents));
}

/** A fresh private directory for a test's files. */
export function tempDir() {
    return GLib.dir_make_tmp('ai-limits-test-XXXXXX');
}

export function writeText(path, text) {
    GLib.file_set_contents(path, text);
}

export function readText(path) {
    const [, contents] = GLib.file_get_contents(path);
    return new TextDecoder().decode(contents);
}

/** An unsigned JWT whose payload carries `exp`. */
export function fakeJwt(exp) {
    const encode = obj => GLib.base64_encode(new TextEncoder().encode(JSON.stringify(obj)))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    return `${encode({alg: 'none'})}.${encode({exp})}.sig`;
}

/** An Http stand-in: answers from a list of {status, body} and records the requests. */
export class FakeHttp {
    constructor(responses) {
        this.responses = [...responses];
        this.requests = [];
    }

    async request(method, url, options = {}) {
        this.requests.push({method, url, ...options});
        const next = this.responses.shift();
        if (!next)
            throw new Error(`unexpected request ${method} ${url}`);
        if (next.throws)
            throw next.throws;
        const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {});
        return {
            status: next.status,
            ok: next.status >= 200 && next.status < 300,
            text,
            json: () => JSON.parse(text),
        };
    }
}

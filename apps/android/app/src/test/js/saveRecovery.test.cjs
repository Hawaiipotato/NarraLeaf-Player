const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');

function launcher() {
    const requests = [];
    const channel = { postMessage: data => requests.push(JSON.parse(data)) };
    const window = {};
    runInNewContext(readFileSync(resolve(__dirname, '../../main/assets/bridge/launcher.js'), 'utf8'), {
        window, queueMicrotask, console, __nlLauncherBridge: channel,
    });
    return {
        api: window.launcher,
        requests,
        reply: (id, result) => channel.onmessage({ data: JSON.stringify({ id, result }) }),
    };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('startup recovery survives a delayed subscription and listener changes during delivery', async () => {
    const { api, requests, reply } = launcher();
    const messages = Array.from({ length: 15 }, (_, i) => `save ${i}`);
    const seen = [];
    assert.equal(requests.length, 0);
    const cancel = api.onToast(item => seen.push(item.message));
    assert.deepEqual(requests, [{ id: 1, method: 'getSaveRecoveryNotices', args: [] }]);
    cancel();
    reply(1, { ok: true, value: messages.map(message => ({ kind: 'info', message })) });
    await tick();
    assert.deepEqual(seen, []);
    const stop = api.onToast(item => {
        seen.push(item.message);
        stop();
    });
    await tick();
    assert.deepEqual(seen, [messages[0]]);
    const unsubscribe = api.onToast(item => seen.push(item.message));
    await tick();
    unsubscribe();
    api.onToast(item => seen.push(item.message));
    await tick();
    assert.deepEqual(seen, messages);
    assert.equal(requests.length, 1);
});

test('recovery details remain available separately from the save listing', async () => {
    const { api, requests, reply } = launcher();
    const result = api.listSaveRecovery('@mewbaka/game');
    assert.deepEqual(requests, [{ id: 1, method: 'listSaveRecovery', args: ['@mewbaka/game'] }]);
    reply(1, { ok: true, value: [{ purpose: 'BACKUP', phase: 'COMPLETE' }] });
    assert.equal((await result).value[0].phase, 'COMPLETE');
});

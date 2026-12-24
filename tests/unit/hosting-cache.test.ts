import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

type Rule = { source: string; headers: { key: string; value: string }[] };
const { hosting } = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8')) as { hosting: { headers?: Rule[] } };

// Hosting answers a missing old file in /assets with index.html. A browser that keeps that answer
// shows a blank page after the old version is put back, so no address may be kept without asking.
test('every address asks for the newest file, so an update or a way back shows at once', () => {
    assert.deepEqual(hosting.headers, [{ source: '**', headers: [{ key: 'Cache-Control', value: 'no-cache' }] }]);
});

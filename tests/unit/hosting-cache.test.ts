import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

type Rule = { source: string; headers: { key: string; value: string }[] };
const { hosting } = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8')) as { hosting: { headers?: Rule[] } };

// Hosting uses the last rule that matches the address the browser asked for, before any rewrite.
const cacheControl = (address: string) => (hosting.headers ?? [])
    .filter(({ source }) => source === '**' || (source === '/assets/**' && address.startsWith('/assets/')))
    .flatMap(({ headers }) => headers)
    .filter(({ key }) => key === 'Cache-Control')
    .at(-1)?.value;

test('every app address asks for the newest page, so an update shows without a reload', () => {
    for (const address of ['/', '/recipes', '/plan', '/grocery', '/index.html']) assert.equal(cacheControl(address), 'no-cache', address);
});

test('built files keep their normal one hour cache', () => {
    assert.equal(cacheControl('/assets/index-abc123.js'), 'max-age=3600');
});

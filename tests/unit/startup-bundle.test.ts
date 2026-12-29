import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build, type Rollup } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function buildProductionBundle() {
    const warnings: string[] = [];
    const env: Record<string, string> = {
        NODE_ENV: 'production',
        VITE_USE_FIREBASE_EMULATORS: 'false',
        VITE_AI_ENABLED: 'false',
        VITE_FIREBASE_API_KEY: 'test-api-key',
        VITE_FIREBASE_AUTH_DOMAIN: 'demo-viomacro.firebaseapp.com',
        VITE_FIREBASE_PROJECT_ID: 'demo-viomacro',
        VITE_FIREBASE_STORAGE_BUCKET: 'demo-viomacro.appspot.com',
        VITE_FIREBASE_MESSAGING_SENDER_ID: '123456789',
        VITE_FIREBASE_APP_ID: '1:123456789:web:test',
        VITE_RECAPTCHA_SITE_KEY: 'test-recaptcha-site-key',
    };
    const previous = new Map(
        [...Object.keys(env), 'VITE_USER_NODE_ENV'].map(key => [key, process.env[key]]),
    );

    try {
        Object.assign(process.env, env);
        const result = await build({
            root,
            mode: 'production',
            envDir: false,
            logLevel: 'silent',
            build: {
                write: false,
                emptyOutDir: false,
                rollupOptions: {
                    onwarn(warning) {
                        warnings.push(`${warning.code ?? 'WARN'}: ${warning.message}`);
                    },
                },
            },
        });
        const bundles = Array.isArray(result) ? result : [result];
        const outputs = bundles.flatMap(bundle => 'output' in bundle ? bundle.output : []);
        return { outputs, warnings };
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

function isChartChunk(chunk: Rollup.OutputChunk): boolean {
    return Object.keys(chunk.modules).some(id =>
        /[\\/]node_modules[\\/](recharts|d3-|victory-vendor)/.test(id),
    );
}

test('production startup graph excludes Recharts from index.html preloads and entry imports with no circular chunks', async () => {
    const { outputs, warnings } = await buildProductionBundle();

    const circularWarnings = warnings.filter(w => /circular chunk/i.test(w));
    assert.deepEqual(circularWarnings, [], `Build emitted circular chunk warnings:\n  ${circularWarnings.join('\n  ')}`);

    const chunks = outputs.filter((o): o is Rollup.OutputChunk => o.type === 'chunk');
    const chunkByFile = new Map(chunks.map(c => [c.fileName, c]));
    const chartFiles = new Set(chunks.filter(isChartChunk).map(c => c.fileName));
    assert.ok(chartFiles.size > 0, 'Expected Recharts to be emitted in a dedicated lazy chunk');

    const htmlAsset = outputs.find(o => o.type === 'asset' && o.fileName === 'index.html');
    assert.ok(htmlAsset?.type === 'asset', 'Vite must emit index.html');
    const html = typeof htmlAsset.source === 'string' ? htmlAsset.source : new TextDecoder().decode(htmlAsset.source);

    const preloadedFiles = [...html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']\/?([^"']+)["']/gi)]
        .map(m => m[1]);
    const preloadedCharts = preloadedFiles.filter(f => chartFiles.has(f));
    assert.deepEqual(
        preloadedCharts,
        [],
        `index.html must not modulepreload chart chunks on initial load: ${preloadedCharts.join(', ')}`,
    );

    // Walk every static import reachable from the entry chunk.
    const entry = chunks.find(c => c.isEntry);
    assert.ok(entry, 'Expected an entry JS chunk');
    const reachable = new Set<string>();
    const queue = [entry.fileName];
    while (queue.length > 0) {
        const current = queue.pop()!;
        if (reachable.has(current)) continue;
        reachable.add(current);
        const chunk = chunkByFile.get(current);
        if (!chunk) continue;
        for (const dep of chunk.imports) queue.push(dep);
    }

    const startupCharts = [...reachable].filter(f => chartFiles.has(f));
    assert.deepEqual(
        startupCharts,
        [],
        `Entry bundle statically imports chart chunks: ${startupCharts.join(', ')}`,
    );

    // Dashboard itself must also NOT statically import Recharts (directly or transitively).
    const dashboardChunk = chunks.find(c =>
        Object.keys(c.modules).some(id => id.replace(/\\/g, '/').endsWith('/src/features/dashboard/Dashboard.tsx')),
    );
    assert.ok(dashboardChunk, 'Expected a lazy Dashboard chunk');
    const dashboardReachable = new Set<string>();
    const dashQueue = [dashboardChunk.fileName];
    while (dashQueue.length > 0) {
        const current = dashQueue.pop()!;
        if (dashboardReachable.has(current)) continue;
        dashboardReachable.add(current);
        const chunk = chunkByFile.get(current);
        if (!chunk) continue;
        for (const dep of chunk.imports) dashQueue.push(dep);
    }
    const dashboardStaticCharts = [...dashboardReachable].filter(f => chartFiles.has(f));
    assert.deepEqual(
        dashboardStaticCharts,
        [],
        `Dashboard chunk must not statically import chart chunks: ${dashboardStaticCharts.join(', ')}`,
    );
});

test('route preloader excludes /settings, deduplicates /recipes routes, respects saveData, and clears failed preloads', async () => {
    const { createRoutePreloader } = await import('../../src/app/route-loaders.ts');

    const calls: string[] = [];
    let failPlan = true;
    const preloader = createRoutePreloader({
        '/': async () => { calls.push('/'); },
        '/plan': async () => {
            calls.push('/plan');
            if (failPlan) throw new Error('offline');
        },
        '/recipes': async () => { calls.push('/recipes'); },
        '/grocery': async () => { calls.push('/grocery'); },
    });

    // /settings is excluded so lazy-load error recovery tests can intercept the first real click.
    assert.equal(preloader.preload('/settings', { intent: 'hover' }), false);
    assert.equal(preloader.preload('/settings', { intent: 'active' }), false);

    // /recipes and /recipes/import normalize to the same loader and deduplicate.
    assert.equal(preloader.preload('/recipes', { intent: 'hover' }), true);
    assert.equal(preloader.preload('/recipes/import', { intent: 'hover' }), false);
    assert.deepEqual(calls, ['/recipes']);

    // saveData skips speculative hover preloads, but allows active-route preloads.
    assert.equal(preloader.preload('/grocery', { intent: 'hover', saveData: true }), false);
    assert.equal(preloader.preload('/grocery', { intent: 'active', saveData: true }), true);
    assert.deepEqual(calls, ['/recipes', '/grocery']);

    // A rejected preload clears its in-flight guard so a subsequent retry can run.
    assert.equal(preloader.preload('/plan', { intent: 'hover' }), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    failPlan = false;
    assert.equal(preloader.preload('/plan', { intent: 'hover' }), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(calls, ['/recipes', '/grocery', '/plan', '/plan']);
});

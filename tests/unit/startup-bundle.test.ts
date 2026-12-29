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

function isRechartsChunk(chunk: Rollup.OutputChunk): boolean {
    return Object.keys(chunk.modules).some(id =>
        /[\\/]node_modules[\\/]recharts[\\/]/.test(id),
    );
}

function isChartVendorChunk(chunk: Rollup.OutputChunk): boolean {
    return Object.keys(chunk.modules).some(id =>
        /[\\/]node_modules[\\/](recharts|d3-|victory-vendor)/.test(id),
    );
}

function normalizeAssetHref(href: string): string {
    const withoutQuery = href.split(/[?#]/, 1)[0].trim();
    return withoutQuery.replace(/^(?:\.\/|\/)+/, '');
}

function extractModulePreloadTargets(html: string): string[] {
    const targets: string[] = [];
    for (const tagMatch of html.matchAll(/<link\b([^>]*)\/?>/gi)) {
        const attrsText = tagMatch[1];
        const attrs = new Map<string, string>();
        for (const attrMatch of attrsText.matchAll(/([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
            attrs.set(attrMatch[1].toLowerCase(), attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '');
        }
        const relTokens = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const href = attrs.get('href');
        if (relTokens.includes('modulepreload') && href) {
            targets.push(normalizeAssetHref(href));
        }
    }
    return targets;
}

function walkStaticImports(startFile: string, chunkByFile: Map<string, Rollup.OutputChunk>): Set<string> {
    const reachable = new Set<string>();
    const queue = [startFile];
    while (queue.length > 0) {
        const current = queue.pop()!;
        if (reachable.has(current)) continue;
        reachable.add(current);
        const chunk = chunkByFile.get(current);
        if (!chunk) continue;
        for (const dep of chunk.imports) queue.push(dep);
    }
    return reachable;
}

test('HTML modulepreload parser handles attribute ordering, relative paths, and query strings', () => {
    const sample = `
        <link href="/assets/a.js" rel="modulepreload">
        <link rel="modulepreload" crossorigin href="./assets/b.js?v=1#hash">
        <link rel="stylesheet" href="/assets/c.css">
    `;
    assert.deepEqual(extractModulePreloadTargets(sample), ['assets/a.js', 'assets/b.js']);
});

test('production startup graph excludes Recharts from index.html, entry, and static Dashboard imports while dynamically linking WeightChart', async () => {
    const { outputs, warnings } = await buildProductionBundle();

    const circularWarnings = warnings.filter(w => /circular chunk/i.test(w));
    assert.deepEqual(circularWarnings, [], `Build emitted circular chunk warnings:\n  ${circularWarnings.join('\n  ')}`);

    const chunks = outputs.filter((o): o is Rollup.OutputChunk => o.type === 'chunk');
    const chunkByFile = new Map(chunks.map(c => [c.fileName, c]));
    const chartVendorFiles = new Set(chunks.filter(isChartVendorChunk).map(c => c.fileName));
    const rechartsFiles = new Set(chunks.filter(isRechartsChunk).map(c => c.fileName));
    assert.ok(rechartsFiles.size > 0, 'Expected actual node_modules/recharts to be emitted in a dedicated lazy chunk');

    const htmlAsset = outputs.find(o => o.type === 'asset' && o.fileName === 'index.html');
    assert.ok(htmlAsset?.type === 'asset', 'Vite must emit index.html');
    const html = typeof htmlAsset.source === 'string' ? htmlAsset.source : new TextDecoder().decode(htmlAsset.source);

    const preloadedFiles = extractModulePreloadTargets(html);
    const preloadedCharts = preloadedFiles.filter(f => chartVendorFiles.has(f));
    assert.deepEqual(
        preloadedCharts,
        [],
        `index.html must not modulepreload chart chunks on initial load: ${preloadedCharts.join(', ')}`,
    );

    const entry = chunks.find(c => c.isEntry);
    assert.ok(entry, 'Expected an entry JS chunk');
    const entryReachable = walkStaticImports(entry.fileName, chunkByFile);
    const startupCharts = [...entryReachable].filter(f => chartVendorFiles.has(f));
    assert.deepEqual(
        startupCharts,
        [],
        `Entry bundle statically imports chart chunks: ${startupCharts.join(', ')}`,
    );

    // Dashboard itself must be lazy (not statically imported by entry), must NOT statically
    // import Recharts, and MUST dynamically reach WeightChart + node_modules/recharts.
    const dashboardChunk = chunks.find(c =>
        Object.keys(c.modules).some(id => id.replace(/\\/g, '/').endsWith('/src/features/dashboard/Dashboard.tsx')),
    );
    assert.ok(dashboardChunk, 'Expected a lazy Dashboard chunk');
    assert.equal(entryReachable.has(dashboardChunk.fileName), false, 'Dashboard must not be statically bundled into entry');

    const dashboardStaticReachable = walkStaticImports(dashboardChunk.fileName, chunkByFile);
    const dashboardStaticCharts = [...dashboardStaticReachable].filter(f => chartVendorFiles.has(f));
    assert.deepEqual(
        dashboardStaticCharts,
        [],
        `Dashboard chunk must not statically import chart chunks: ${dashboardStaticCharts.join(', ')}`,
    );

    const weightChartChunk = chunks.find(c =>
        Object.keys(c.modules).some(id => id.replace(/\\/g, '/').endsWith('/src/features/dashboard/components/WeightChart.tsx')),
    );
    assert.ok(weightChartChunk, 'Expected a lazy WeightChart chunk');
    const dashboardDynamicTargets = new Set(
        [...dashboardStaticReachable].flatMap(file => chunkByFile.get(file)?.dynamicImports ?? []),
    );
    assert.ok(
        dashboardDynamicTargets.has(weightChartChunk.fileName),
        `Dashboard must dynamically import WeightChart (${weightChartChunk.fileName})`,
    );

    const weightChartReachable = walkStaticImports(weightChartChunk.fileName, chunkByFile);
    assert.ok(
        [...weightChartReachable].some(f => rechartsFiles.has(f)),
        'WeightChart chunk graph must include actual node_modules/recharts modules',
    );
});

test('route preloader excludes /settings even when registered, handles aliases/case/slashes, detects saveData/offline, and retries failures', async () => {
    const { createRoutePreloader, preloadRoute } = await import('../../src/app/route-loaders.ts');

    const calls: string[] = [];
    let failPlan = true;
    const makePreloader = () => createRoutePreloader({
        '/': async () => { calls.push('/'); },
        '/plan': async () => {
            calls.push('/plan');
            if (failPlan) throw new Error('offline');
        },
        '/recipes': async () => { calls.push('/recipes'); },
        '/grocery': async () => { calls.push('/grocery'); },
        '/settings': async () => { calls.push('/settings'); },
    });

    // 1. Registered /settings spy MUST NEVER be called (hover, active, trailing slash, uppercase).
    const p1 = makePreloader();
    assert.equal(p1.preload('/settings', { intent: 'hover' }), false);
    assert.equal(p1.preload('/settings/', { intent: 'active' }), false);
    assert.equal(p1.preload('/SETTINGS', { intent: 'hover' }), false);
    assert.equal(preloadRoute('/settings', { intent: 'active' }), false);
    assert.deepEqual(calls, []);

    // 2. Alias-first order: /recipes/import first on a fresh preloader loads /recipes and deduplicates /recipes.
    const p2 = makePreloader();
    assert.equal(p2.preload('/recipes/import/', { intent: 'hover' }), true);
    assert.equal(p2.preload('/recipes', { intent: 'hover' }), false);
    assert.equal(p2.preload('/recipes/import?x=1', { intent: 'hover' }), false);
    assert.deepEqual(calls, ['/recipes']);

    // 3. Reverse order + repeated identical call + trailing slash / uppercase normalization.
    calls.length = 0;
    const p3 = makePreloader();
    assert.equal(p3.preload('/recipes/', { intent: 'hover' }), true);
    assert.equal(p3.preload('/recipes', { intent: 'hover' }), false);
    assert.equal(p3.preload('/recipes/import', { intent: 'hover' }), false);
    assert.equal(p3.preload('/GROCERY/', { intent: 'hover' }), true);
    assert.deepEqual(calls, ['/recipes', '/grocery']);

    // 4. Automatic navigator.connection.saveData and navigator.onLine detection.
    calls.length = 0;
    const p4 = makePreloader();
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: { onLine: false, connection: { saveData: false } },
        });
        assert.equal(p4.preload('/grocery', { intent: 'hover' }), false, 'Offline hover must not preload');
        assert.equal(p4.preload('/grocery', { intent: 'active' }), true, 'Active route still preloads when online flag is false');

        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: { onLine: true, connection: { saveData: true } },
        });
        assert.equal(p4.preload('/recipes', { intent: 'hover' }), false, 'Automatic saveData must skip hover preload');
        assert.equal(p4.preload('/recipes', { intent: 'active' }), true, 'Automatic saveData still allows active preload');
    } finally {
        if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    }
    assert.deepEqual(calls, ['/grocery', '/recipes']);

    // 5. Rejected preload clears itself so a subsequent retry runs.
    calls.length = 0;
    const p5 = makePreloader();
    assert.equal(p5.preload('/PLAN/', { intent: 'hover' }), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    failPlan = false;
    assert.equal(p5.preload('/plan', { intent: 'hover' }), true);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(calls, ['/plan', '/plan']);
});

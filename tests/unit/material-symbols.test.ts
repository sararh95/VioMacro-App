import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const SRC = join(ROOT, 'src');
const FONTS_DIR = join(SRC, 'assets', 'fonts');
const MANIFEST_PATH = join(FONTS_DIR, 'material-symbols-manifest.json');
const ICON_FONT_PATH = join(FONTS_DIR, 'material-symbols-outlined.woff2');
const INTER_LATIN_PATH = join(FONTS_DIR, 'inter-latin.woff2');
const INTER_LATIN_EXT_PATH = join(FONTS_DIR, 'inter-latin-ext.woff2');
const LICENSES_PATH = join(FONTS_DIR, 'LICENSES.txt');

const ICON_NAME_RE = /^[a-z][a-z0-9_]*$/;

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...walk(full));
        else if (/\.(ts|tsx)$/.test(full)) out.push(full);
    }
    return out;
}

function stripComments(src: string): string {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
}

function extractMaterialIconNames(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const add = (name: string, where: string) => {
        if (!ICON_NAME_RE.test(name)) return;
        const list = found.get(name) ?? [];
        if (!list.includes(where)) list.push(where);
        found.set(name, list);
    };

    for (const file of walk(SRC)) {
        const rel = relative(SRC, file).split(sep).join('/');
        const text = stripComments(readFileSync(file, 'utf8'));

        // 1. Direct <span ... material-symbols-outlined ...>content</span>
        const spanRe = /<span\b[^>]*material-symbols-outlined[^>]*>([\s\S]*?)<\/span>/g;
        for (const match of text.matchAll(spanRe)) {
            const inner = match[1].trim();
            if (ICON_NAME_RE.test(inner)) {
                add(inner, rel);
                continue;
            }
            // Dynamic expression inside span: pull single/double-quoted icon names
            // (ignore empty strings and non-icon tokens like 'text-primary' handled by ICON_NAME_RE)
            for (const q of inner.matchAll(/['"]([a-z][a-z0-9_]*)['"]/g)) {
                const candidate = q[1];
                // Skip obvious non-icon English words that appear in comparisons
                if (['breakfast', 'lunch', 'dinner', 'snack', 'smoothie', 'tea', 'success', 'error', 'info'].includes(candidate)) {
                    // Only include 'error' if it is after `?` or `:` (a branch value, not `=== 'error'`)
                    const idx = q.index ?? 0;
                    const before = inner.slice(Math.max(0, idx - 8), idx);
                    if (/===?\s*$|!==?\s*$/.test(before)) continue;
                }
                const idx = q.index ?? 0;
                const before = inner.slice(Math.max(0, idx - 8), idx);
                if (/===?\s*$|!==?\s*$/.test(before)) continue;
                add(candidate, rel);
            }
        }

        // 2. Object literals or JSX props passing Material icon names (icon: '...' or icon="...")
        // Only check files that actually render material-symbols-outlined or define recipeFolders.
        if (text.includes('material-symbols-outlined') || rel === 'dev/mock/mock-data.ts') {
            for (const m of text.matchAll(/\bicon:\s*['"]([a-z][a-z0-9_]*)['"]/g)) {
                add(m[1], rel);
            }
            for (const m of text.matchAll(/\bicon=["']([a-z][a-z0-9_]*)["']/g)) {
                add(m[1], rel);
            }
        }
    }

    return found;
}

test('self-hosted Inter and Material Symbols font assets and licenses exist within size budgets', () => {
    assert.ok(existsSync(INTER_LATIN_PATH), 'inter-latin.woff2 must exist');
    assert.ok(existsSync(INTER_LATIN_EXT_PATH), 'inter-latin-ext.woff2 must exist');
    assert.ok(existsSync(ICON_FONT_PATH), 'material-symbols-outlined.woff2 must exist');
    assert.ok(existsSync(LICENSES_PATH), 'LICENSES.txt must document font licenses');

    const iconBytes = statSync(ICON_FONT_PATH).size;
    assert.ok(iconBytes > 1000, `icon font looks unexpectedly tiny (${iconBytes} B)`);
    assert.ok(iconBytes < 50 * 1024, `icon font must stay subsetted under 50 KB (got ${iconBytes} B)`);
});

test('every Material Symbols icon used in src/ is listed in the checked manifest', () => {
    assert.ok(existsSync(MANIFEST_PATH), 'material-symbols-manifest.json must exist');
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as { icons: string[] };
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'manifest.icons must be non-empty');

    const sortedUnique = [...new Set(manifest.icons)].sort();
    assert.deepEqual(manifest.icons, sortedUnique, 'manifest.icons must be unique and sorted alphabetically');

    const used = extractMaterialIconNames();
    const manifestSet = new Set(manifest.icons);
    const missing = [...used.entries()]
        .filter(([name]) => !manifestSet.has(name))
        .map(([name, files]) => `${name} (${files.join(', ')})`);

    assert.deepEqual(
        missing,
        [],
        'Found Material Symbols icons in src/ missing from material-symbols-manifest.json:\n  ' + missing.join('\n  '),
    );
});

test('index.html loads no external Google Fonts stylesheets and pins font-src to self', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    assert.ok(!html.includes('fonts.googleapis.com'), 'index.html must not reference fonts.googleapis.com');
    assert.ok(!html.includes('fonts.gstatic.com'), 'index.html must not reference fonts.gstatic.com');

    const fontSrc = html.match(/(?:^|[;\r\n])\s*font-src\s+([^;]+);/)?.[1]?.trim();
    assert.equal(fontSrc, "'self'", 'CSP font-src should allow only self-hosted fonts');
});

test('src/index.css defines self-hosted @font-face and unlayered .material-symbols-outlined metrics', () => {
    const css = readFileSync(join(ROOT, 'src', 'index.css'), 'utf8');
    assert.match(css, /@font-face[\s\S]*font-family:\s*['"]Inter['"][\s\S]*font-display:\s*swap/);
    assert.match(css, /@font-face[\s\S]*font-family:\s*['"]Material Symbols Outlined['"][\s\S]*font-display:\s*block/);
    assert.match(css, /\.material-symbols-outlined\s*\{[\s\S]*font-size:\s*24px[\s\S]*line-height:\s*1/);
    assert.ok(!/@layer\s+[^{]+\{[\s\S]*\.material-symbols-outlined/.test(css),
        '.material-symbols-outlined must stay outside @layer so its 24px default matches Google Fonts specificity');
});

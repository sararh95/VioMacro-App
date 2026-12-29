import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import ts from 'typescript';

const ROOT = process.cwd();
const SRC = join(ROOT, 'src');
const FONTS_DIR = join(SRC, 'assets', 'fonts');
const MANIFEST_PATH = join(FONTS_DIR, 'material-symbols-manifest.json');
const ICON_FONT_PATH = join(FONTS_DIR, 'material-symbols-outlined.woff2');
const INTER_LATIN_PATH = join(FONTS_DIR, 'inter-latin.woff2');
const INTER_LATIN_EXT_PATH = join(FONTS_DIR, 'inter-latin-ext.woff2');
const PUBLIC_LICENSES_PATH = join(ROOT, 'public', 'FONT-LICENSES.txt');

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

// ------------------------------------------------ P2-1: TypeScript AST icon extractor

function collectStringLiteralsFromExpr(
    expr: ts.Expression,
    localBindings: Map<string, ts.Expression[]>,
    seen = new Set<string>(),
): string[] {
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isNonNullExpression(expr)) {
        return collectStringLiteralsFromExpr(expr.expression, localBindings, seen);
    }
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        const val = expr.text.trim();
        return val ? [val] : [];
    }
    if (ts.isConditionalExpression(expr)) {
        return [
            ...collectStringLiteralsFromExpr(expr.whenTrue, localBindings, seen),
            ...collectStringLiteralsFromExpr(expr.whenFalse, localBindings, seen),
        ];
    }
    if (ts.isBinaryExpression(expr)) {
        if (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
            return [
                ...collectStringLiteralsFromExpr(expr.left, localBindings, seen),
                ...collectStringLiteralsFromExpr(expr.right, localBindings, seen),
            ];
        }
        if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
            return collectStringLiteralsFromExpr(expr.right, localBindings, seen);
        }
        return [];
    }
    if (ts.isElementAccessExpression(expr) || ts.isPropertyAccessExpression(expr)) {
        return collectStringLiteralsFromExpr(expr.expression, localBindings, seen);
    }
    if (ts.isObjectLiteralExpression(expr)) {
        const out: string[] = [];
        for (const prop of expr.properties) {
            if (ts.isPropertyAssignment(prop)) {
                out.push(...collectStringLiteralsFromExpr(prop.initializer, localBindings, seen));
            }
        }
        return out;
    }
    if (ts.isIdentifier(expr)) {
        const name = expr.text;
        if (seen.has(name)) return [];
        seen.add(name);
        const inits = localBindings.get(name);
        if (!inits) return [];
        return inits.flatMap(init => collectStringLiteralsFromExpr(init, localBindings, seen));
    }
    return [];
}

function getClassNameText(attrs: ts.JsxAttributes): string {
    for (const prop of attrs.properties) {
        if (!ts.isJsxAttribute(prop) || prop.name.getText() !== 'className' || !prop.initializer) continue;
        return prop.initializer.getText();
    }
    return '';
}

function extractMaterialIconNames(sourceFiles: Array<{ rel: string; text: string }>): {
    found: Map<string, string[]>;
    unresolved: string[];
} {
    const found = new Map<string, string[]>();
    const unresolved: string[] = [];
    const add = (name: string, where: string) => {
        if (!ICON_NAME_RE.test(name)) return;
        const list = found.get(name) ?? [];
        if (!list.includes(where)) list.push(where);
        found.set(name, list);
    };

    for (const { rel, text } of sourceFiles) {
        const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
        const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);

        // Collect all variable initializers and property `icon` values in this file.
        const localBindings = new Map<string, ts.Expression[]>();
        const propIconValues: string[] = [];
        const hasMaterialSpans = text.includes('material-symbols-outlined');

        const collectBindings = (node: ts.Node) => {
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
                const list = localBindings.get(node.name.text) ?? [];
                list.push(node.initializer);
                localBindings.set(node.name.text, list);
            }
            if (hasMaterialSpans || rel === 'dev/mock/mock-data.ts') {
                if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'icon') {
                    for (const val of collectStringLiteralsFromExpr(node.initializer, localBindings)) {
                        propIconValues.push(val);
                    }
                }
                if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'icon' && node.initializer) {
                    if (ts.isStringLiteral(node.initializer)) {
                        propIconValues.push(node.initializer.text.trim());
                    } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
                        for (const val of collectStringLiteralsFromExpr(node.initializer.expression, localBindings)) {
                            propIconValues.push(val);
                        }
                    }
                }
            }
            ts.forEachChild(node, collectBindings);
        };
        collectBindings(sf);
        for (const val of propIconValues) add(val, rel);

        if (!hasMaterialSpans) continue;

        const visit = (node: ts.Node) => {
            if (ts.isJsxElement(node)) {
                const tag = node.openingElement.tagName.getText(sf);
                const cls = getClassNameText(node.openingElement.attributes);
                if (tag === 'span' && cls.includes('material-symbols-outlined')) {
                    const resolvedInSpan: string[] = [];
                    let sawDynamicProp = false;
                    for (const child of node.children) {
                        if (ts.isJsxText(child)) {
                            const trimmed = child.text.trim();
                            if (trimmed) resolvedInSpan.push(trimmed);
                        } else if (ts.isJsxExpression(child) && child.expression) {
                            const expr = child.expression;
                            // Local bindings named `icon` must still be resolved; only skip
                            // unbound props (`{icon}`, `{item.icon}`) collected via `icon:` / `icon=`.
                            if (
                                (ts.isIdentifier(expr) && expr.text === 'icon' && !localBindings.has('icon')) ||
                                (ts.isPropertyAccessExpression(expr) && expr.name.text === 'icon')
                            ) {
                                sawDynamicProp = true;
                                continue;
                            }
                            const vals = collectStringLiteralsFromExpr(expr, localBindings);
                            resolvedInSpan.push(...vals);
                        }
                    }
                    if (resolvedInSpan.length === 0 && !sawDynamicProp) {
                        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                        unresolved.push(`${rel}:${line} -> ${node.getText(sf).slice(0, 100)}`);
                    }
                    for (const val of resolvedInSpan) add(val, rel);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sf);
    }

    return { found, unresolved };
}

// ------------------------------------------------ P2-2: WOFF2 + OpenType GSUB ligature verifier

const WOFF2_KNOWN_TAGS = [
    'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
    'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
    'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
    'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
    'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
    'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
    'Gloc', 'Feat', 'Sill',
];

function readUIntBase128(buf: Buffer, offset: number): { value: number; next: number } {
    let accum = 0;
    let pos = offset;
    for (let i = 0; i < 5; i++) {
        const byte = buf[pos++];
        accum = (accum << 7) | (byte & 0x7f);
        if ((byte & 0x80) === 0) return { value: accum >>> 0, next: pos };
    }
    throw new Error('Invalid WOFF2 UIntBase128');
}

function readWoff2Tables(woff2: Buffer): Map<string, Buffer> {
    assert.equal(woff2.subarray(0, 4).toString('ascii'), 'wOF2', 'Expected wOF2 signature');
    const numTables = woff2.readUInt16BE(12);
    const totalCompressedSize = woff2.readUInt32BE(20);
    let pos = 48;
    const entries: Array<{ tag: string; origLength: number; transformLength: number | null }> = [];
    for (let i = 0; i < numTables; i++) {
        const flags = woff2[pos++];
        const tagIndex = flags & 0x3f;
        const transformVersion = (flags >> 6) & 0x03;
        let tag: string;
        if (tagIndex === 63) {
            tag = woff2.subarray(pos, pos + 4).toString('ascii');
            pos += 4;
        } else {
            tag = WOFF2_KNOWN_TAGS[tagIndex];
        }
        const orig = readUIntBase128(woff2, pos);
        pos = orig.next;
        const isGlyfOrLoca = tag === 'glyf' || tag === 'loca';
        const hasTransformLength = isGlyfOrLoca ? transformVersion === 0 : transformVersion !== 0;
        let transformLength: number | null = null;
        if (hasTransformLength) {
            const tr = readUIntBase128(woff2, pos);
            transformLength = tr.value;
            pos = tr.next;
        }
        entries.push({ tag, origLength: orig.value, transformLength });
    }

    const compressed = woff2.subarray(pos, pos + totalCompressedSize);
    const raw = brotliDecompressSync(compressed);
    const tables = new Map<string, Buffer>();
    let rawPos = 0;
    for (const entry of entries) {
        const len = entry.transformLength ?? entry.origLength;
        tables.set(entry.tag, raw.subarray(rawPos, rawPos + len));
        rawPos += len;
    }
    return tables;
}

function parseCmapAscii(cmap: Buffer): Map<number, number> {
    const numRecords = cmap.readUInt16BE(2);
    const map = new Map<number, number>();
    for (let i = 0; i < numRecords; i++) {
        const subOffset = cmap.readUInt32BE(4 + i * 8 + 4);
        const format = cmap.readUInt16BE(subOffset);
        if (format === 4) {
            const segCount = cmap.readUInt16BE(subOffset + 6) / 2;
            const endCodeOff = subOffset + 14;
            const startCodeOff = endCodeOff + segCount * 2 + 2;
            const idDeltaOff = startCodeOff + segCount * 2;
            const idRangeOff = idDeltaOff + segCount * 2;
            for (let s = 0; s < segCount; s++) {
                const end = cmap.readUInt16BE(endCodeOff + s * 2);
                const start = cmap.readUInt16BE(startCodeOff + s * 2);
                const delta = cmap.readInt16BE(idDeltaOff + s * 2);
                const range = cmap.readUInt16BE(idRangeOff + s * 2);
                if (start > 127) continue;
                for (let cp = start; cp <= Math.min(end, 127); cp++) {
                    let gid = 0;
                    if (range === 0) {
                        gid = (cp + delta) & 0xffff;
                    } else {
                        const ptr = idRangeOff + s * 2 + range + (cp - start) * 2;
                        const rawGid = cmap.readUInt16BE(ptr);
                        gid = rawGid === 0 ? 0 : (rawGid + delta) & 0xffff;
                    }
                    if (gid !== 0) map.set(cp, gid);
                }
            }
        } else if (format === 12) {
            const numGroups = cmap.readUInt32BE(subOffset + 12);
            for (let g = 0; g < numGroups; g++) {
                const gOff = subOffset + 16 + g * 12;
                const start = cmap.readUInt32BE(gOff);
                const end = cmap.readUInt32BE(gOff + 4);
                const startGid = cmap.readUInt32BE(gOff + 8);
                if (start > 127) continue;
                for (let cp = start; cp <= Math.min(end, 127); cp++) {
                    map.set(cp, startGid + (cp - start));
                }
            }
        }
    }
    return map;
}

function parseCoverage(buf: Buffer, offset: number): number[] {
    const format = buf.readUInt16BE(offset);
    const glyphs: number[] = [];
    if (format === 1) {
        const count = buf.readUInt16BE(offset + 2);
        for (let i = 0; i < count; i++) glyphs.push(buf.readUInt16BE(offset + 4 + i * 2));
    } else if (format === 2) {
        const count = buf.readUInt16BE(offset + 2);
        for (let i = 0; i < count; i++) {
            const rOff = offset + 4 + i * 6;
            const start = buf.readUInt16BE(rOff);
            const end = buf.readUInt16BE(rOff + 2);
            for (let g = start; g <= end; g++) glyphs.push(g);
        }
    }
    return glyphs;
}

function parseGsubLigatures(gsub: Buffer): Map<string, number> {
    const ligatures = new Map<string, number>();
    const lookupListOff = gsub.readUInt16BE(8);
    const lookupCount = gsub.readUInt16BE(lookupListOff);
    for (let i = 0; i < lookupCount; i++) {
        const lookupOff = lookupListOff + gsub.readUInt16BE(lookupListOff + 2 + i * 2);
        const lookupType = gsub.readUInt16BE(lookupOff);
        const subtableCount = gsub.readUInt16BE(lookupOff + 4);
        for (let s = 0; s < subtableCount; s++) {
            let subOff = lookupOff + gsub.readUInt16BE(lookupOff + 6 + s * 2);
            let effectiveType = lookupType;
            if (lookupType === 7) {
                // Extension Substitution
                effectiveType = gsub.readUInt16BE(subOff + 2);
                subOff = subOff + gsub.readUInt32BE(subOff + 4);
            }
            if (effectiveType !== 4) continue; // LigatureSubstFormat1
            const covOff = subOff + gsub.readUInt16BE(subOff + 2);
            const firstGlyphs = parseCoverage(gsub, covOff);
            const ligSetCount = gsub.readUInt16BE(subOff + 4);
            for (let ls = 0; ls < ligSetCount; ls++) {
                const ligSetOff = subOff + gsub.readUInt16BE(subOff + 6 + ls * 2);
                const ligCount = gsub.readUInt16BE(ligSetOff);
                const firstGid = firstGlyphs[ls];
                for (let l = 0; l < ligCount; l++) {
                    const ligOff = ligSetOff + gsub.readUInt16BE(ligSetOff + 2 + l * 2);
                    const ligGlyph = gsub.readUInt16BE(ligOff);
                    const compCount = gsub.readUInt16BE(ligOff + 2);
                    const seq = [firstGid];
                    for (let c = 0; c < compCount - 1; c++) {
                        seq.push(gsub.readUInt16BE(ligOff + 4 + c * 2));
                    }
                    ligatures.set(seq.join(','), ligGlyph);
                }
            }
        }
    }
    return ligatures;
}

function resolveLigatureGlyph(name: string, cmap: Map<number, number>, ligatures: Map<string, number>): number | null {
    const seq: number[] = [];
    for (const ch of name) {
        const gid = cmap.get(ch.charCodeAt(0));
        if (!gid) return null;
        seq.push(gid);
    }
    return ligatures.get(seq.join(',')) ?? null;
}

// ------------------------------------------------ P2-3: Structural CSS block parser

function stripCssComments(css: string): string {
    let out = '';
    let inString: '"' | "'" | null = null;
    for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (inString) {
            out += ch;
            if (ch === '\\' && i + 1 < css.length) { out += css[++i]; continue; }
            if (ch === inString) inString = null;
            continue;
        }
        if (ch === '"' || ch === "'") { inString = ch; out += ch; continue; }
        if (ch === '/' && css[i + 1] === '*') {
            i += 2;
            while (i < css.length && !(css[i] === '*' && css[i + 1] === '/')) i++;
            i++;
            out += ' ';
            continue;
        }
        out += ch;
    }
    return out;
}

type CssBlock = { prelude: string; body: string; depth: number; inLayer: boolean };

function parseCssBlocks(css: string): CssBlock[] {
    const clean = stripCssComments(css);
    const blocks: CssBlock[] = [];
    const stack: Array<{ prelude: string; start: number; inLayer: boolean }> = [];
    let preludeStart = 0;
    let inString: '"' | "'" | null = null;

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (inString) {
            if (ch === '\\') { i++; continue; }
            if (ch === inString) inString = null;
            continue;
        }
        if (ch === '"' || ch === "'") { inString = ch; continue; }
        if (ch === ';') {
            if (stack.length === 0) preludeStart = i + 1;
            continue;
        }
        if (ch === '{') {
            const prelude = clean.slice(preludeStart, i).trim();
            const parentInLayer = stack.length > 0 && stack[stack.length - 1].inLayer;
            const isLayer = /^@layer\b/i.test(prelude);
            stack.push({ prelude, start: i + 1, inLayer: parentInLayer || isLayer });
            preludeStart = i + 1;
            continue;
        }
        if (ch === '}') {
            const frame = stack.pop();
            if (!frame) continue;
            const body = clean.slice(frame.start, i).trim();
            const parentInLayer = stack.length > 0 && stack[stack.length - 1].inLayer;
            blocks.push({ prelude: frame.prelude, body, depth: stack.length, inLayer: parentInLayer });
            preludeStart = i + 1;
        }
    }
    return blocks;
}

function parseDeclarations(body: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const part of body.split(';')) {
        const idx = part.indexOf(':');
        if (idx === -1) continue;
        const prop = part.slice(0, idx).trim().toLowerCase();
        const val = part.slice(idx + 1).trim();
        if (prop) map.set(prop, val);
    }
    return map;
}

// ------------------------------------------------ Tests

test('self-hosted Inter and Material Symbols font assets and full licenses exist within size budgets', () => {
    assert.ok(existsSync(INTER_LATIN_PATH), 'inter-latin.woff2 must exist');
    assert.ok(existsSync(INTER_LATIN_EXT_PATH), 'inter-latin-ext.woff2 must exist');
    assert.ok(existsSync(ICON_FONT_PATH), 'material-symbols-outlined.woff2 must exist');
    assert.ok(existsSync(PUBLIC_LICENSES_PATH), 'public/FONT-LICENSES.txt must exist for distribution');

    const iconBytes = statSync(ICON_FONT_PATH).size;
    assert.ok(iconBytes > 1000, `icon font looks unexpectedly tiny (${iconBytes} B)`);
    assert.ok(iconBytes < 50 * 1024, `icon font must stay subsetted under 50 KB (got ${iconBytes} B)`);

    const licenseText = readFileSync(PUBLIC_LICENSES_PATH, 'utf8');
    assert.ok(licenseText.includes('SIL OPEN FONT LICENSE Version 1.1'), 'Complete OFL-1.1 text must be included');
    assert.ok(licenseText.includes('PERMISSION AND CONDITIONS'), 'Complete OFL-1.1 conditions must be included');
    assert.ok(licenseText.includes('The Inter Project Authors'), 'Inter copyright notice must be preserved');
    assert.ok(licenseText.includes('Apache License') && licenseText.includes('Version 2.0, January 2004'), 'Complete Apache 2.0 text must be included');
    assert.ok(licenseText.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION'), 'Complete Apache 2.0 terms must be included');
    assert.ok(licenseText.includes('Google LLC'), 'Material Symbols attribution must be preserved');
});

test('AST icon extractor covers all 94 icons in src/ (including dynamic maps and JSX after accept="image/*")', () => {
    assert.ok(existsSync(MANIFEST_PATH), 'material-symbols-manifest.json must exist');
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as { icons: string[] };
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'manifest.icons must be non-empty');

    const sortedUnique = [...new Set(manifest.icons)].sort();
    assert.deepEqual(manifest.icons, sortedUnique, 'manifest.icons must be unique and sorted alphabetically');

    const sourceFiles = walk(SRC).map(file => ({
        rel: relative(SRC, file).split(sep).join('/'),
        text: readFileSync(file, 'utf8'),
    }));
    const { found, unresolved } = extractMaterialIconNames(sourceFiles);
    assert.deepEqual(unresolved, [], `Unresolved dynamic Material Symbols spans:\n  ${unresolved.join('\n  ')}`);

    // Regression assertions for P2-1 cases that regex extraction missed.
    assert.ok(found.has('error'), 'Extractor must detect dynamic lookup icon `error` in MealPlanner.tsx');
    assert.ok(found.has('image'), 'Extractor must detect `image` after accept="image/*" in RecipeForm.tsx');
    assert.ok(found.has('picture_as_pdf'), 'Extractor must detect `picture_as_pdf` after accept="image/*" in RecipeForm.tsx');
    assert.equal(found.size, 94, `Expected all 94 icons in src/ to be extracted (got ${found.size})`);

    const manifestSet = new Set(manifest.icons);
    const missing = [...found.entries()]
        .filter(([name]) => !manifestSet.has(name))
        .map(([name, files]) => `${name} (${files.join(', ')})`);

    assert.deepEqual(
        missing,
        [],
        'Found Material Symbols icons in src/ missing from material-symbols-manifest.json:\n  ' + missing.join('\n  '),
    );

    // Negative check: a synthetic unknown icon in a lookup map (including a local
    // variable literally named `icon`) or prop expression must be extracted.
    const synth = extractMaterialIconNames([{
        rel: 'synthetic.tsx',
        text: `
            const map = { a: 'alarm' };
            const other = { b: 'bolt_alt' };
            const icon = map.a;
            const x = <input accept="image/*" />;
            export const C = () => (
                <>
                    <span className="material-symbols-outlined">{icon}</span>
                    <span className="material-symbols-outlined">{other.b}</span>
                    <Icon icon={'rocket_launch'} />
                </>
            );
        `,
    }]);
    assert.ok(synth.found.has('alarm'), 'AST extractor must resolve local variables named `icon`');
    assert.ok(synth.found.has('bolt_alt'), 'AST extractor must catch dynamic lookup map icons');
    assert.ok(synth.found.has('rocket_launch'), 'AST extractor must catch JSX expression icon props');
});

test('actual WOFF2 binary contains a valid OpenType GSUB ligature glyph for every manifest icon', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as { icons: string[] };
    const tables = readWoff2Tables(readFileSync(ICON_FONT_PATH));
    const cmapBuf = tables.get('cmap');
    const gsubBuf = tables.get('GSUB');
    assert.ok(cmapBuf, 'material-symbols-outlined.woff2 must contain a cmap table');
    assert.ok(gsubBuf, 'material-symbols-outlined.woff2 must contain a GSUB table');

    const cmap = parseCmapAscii(cmapBuf);
    const ligatures = parseGsubLigatures(gsubBuf);

    const missingInBinary = manifest.icons.filter(icon => {
        const gid = resolveLigatureGlyph(icon, cmap, ligatures);
        return gid === null || gid === 0;
    });
    assert.deepEqual(
        missingInBinary,
        [],
        'These manifest icons do NOT resolve to a ligature glyph inside material-symbols-outlined.woff2:\n  ' +
        missingInBinary.join(', '),
    );

    // Negative check: an icon outside the subset must fail ligature resolution.
    assert.equal(
        resolveLigatureGlyph('alarm', cmap, ligatures),
        null,
        'Negative control failed: unsubsetted icon `alarm` should not resolve to a ligature glyph',
    );
});

function extractHtmlHosts(html: string): Set<string> {
    return new Set(
        [...html.matchAll(/(?:https?:)?\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase()),
    );
}

test('index.html loads no external Google Fonts stylesheets and pins font-src and style-src', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    const htmlHosts = extractHtmlHosts(html);
    assert.ok(!htmlHosts.has('fonts.googleapis.com'), 'index.html must not reference fonts.googleapis.com');
    assert.ok(!htmlHosts.has('fonts.gstatic.com'), 'index.html must not reference fonts.gstatic.com');

    // Negative check: protocol-relative Google Fonts URLs are also caught.
    const protoRel = extractHtmlHosts('<link href="//fonts.googleapis.com/css2" /><link href="//fonts.gstatic.com/x" />');
    assert.ok(protoRel.has('fonts.googleapis.com'));
    assert.ok(protoRel.has('fonts.gstatic.com'));

    const fontSrc = html.match(/(?:^|[;\r\n])\s*font-src\s+([^;]+);/)?.[1]?.trim().split(/\s+/);
    assert.deepEqual(fontSrc, ["'self'"], 'CSP font-src must allow only self-hosted fonts');

    const styleSrc = html.match(/(?:^|[;\r\n])\s*style-src\s+([^;]+);/)?.[1]?.trim().split(/\s+/);
    assert.deepEqual(styleSrc, ["'self'", "'unsafe-inline'"], 'CSP style-src must allow only self and unsafe-inline');
});

test('src/index.css structurally defines all 3 self-hosted @font-face rules and unlayered .material-symbols-outlined', () => {
    const css = readFileSync(join(ROOT, 'src', 'index.css'), 'utf8');
    const blocks = parseCssBlocks(css);

    const fontFaces = blocks
        .filter(b => b.prelude === '@font-face')
        .map(b => parseDeclarations(b.body));

    const interFaces = fontFaces.filter(d => d.get('font-family') === "'Inter'");
    assert.equal(interFaces.length, 2, 'Expected exactly 2 Inter @font-face rules (latin-ext and latin)');

    const interExt = interFaces.find(d => d.get('src')?.includes('./assets/fonts/inter-latin-ext.woff2'));
    assert.ok(interExt, 'Inter latin-ext @font-face must reference ./assets/fonts/inter-latin-ext.woff2');
    assert.equal(interExt.get('font-weight'), '400 800');
    assert.equal(interExt.get('font-display'), 'swap');
    assert.ok(interExt.get('unicode-range')?.includes('U+0100-02BA'));

    const interLatin = interFaces.find(d => d.get('src')?.includes('./assets/fonts/inter-latin.woff2'));
    assert.ok(interLatin, 'Inter latin @font-face must reference ./assets/fonts/inter-latin.woff2');
    assert.equal(interLatin.get('font-weight'), '400 800');
    assert.equal(interLatin.get('font-display'), 'swap');
    assert.ok(interLatin.get('unicode-range')?.includes('U+0000-00FF'));

    const symbolFace = fontFaces.find(d => d.get('font-family') === "'Material Symbols Outlined'");
    assert.ok(symbolFace, 'Material Symbols Outlined @font-face must exist');
    assert.ok(symbolFace.get('src')?.includes('./assets/fonts/material-symbols-outlined.woff2'));
    assert.equal(symbolFace.get('font-weight'), '400');
    assert.equal(symbolFace.get('font-display'), 'block');

    const symbolRules = blocks.filter(b => b.prelude === '.material-symbols-outlined');
    assert.equal(symbolRules.length, 1, 'Expected one .material-symbols-outlined rule');
    assert.equal(symbolRules[0].depth, 0, '.material-symbols-outlined must be at root depth 0');
    assert.equal(symbolRules[0].inLayer, false, '.material-symbols-outlined must stay outside any @layer (named or anonymous)');

    const decls = parseDeclarations(symbolRules[0].body);
    assert.equal(decls.get('font-family'), "'Material Symbols Outlined'");
    assert.equal(decls.get('font-size'), '24px');
    assert.equal(decls.get('line-height'), '1');
    assert.equal(decls.get('display'), 'inline-block');
    assert.equal(decls.get('white-space'), 'nowrap');
    assert.equal(decls.get('font-feature-settings'), "'liga'");

    // Negative check: putting .material-symbols-outlined inside an anonymous @layer {} must be caught.
    const layered = parseCssBlocks('@layer { .material-symbols-outlined { font-size: 24px; } }')
        .find(b => b.prelude === '.material-symbols-outlined');
    assert.equal(layered?.inLayer, true, 'Structural CSS parser must detect anonymous @layer wrapping');
});

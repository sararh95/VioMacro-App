import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck.ts';
import type { Ingredient, Recipe, RecipeCard } from '../../src/features/recipes/recipeService.ts';

const require = createRequire(import.meta.url);
function sourceModule(path: string): string {
    const absolute = resolve(path);
    const code = ts.transpileModule(readFileSync(absolute, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_all, _quote, specifier: string) => {
        if (!specifier.startsWith('.')) return 'from ' + JSON.stringify(pathToFileURL(require.resolve(specifier)).href);
        const target = resolve(dirname(absolute), specifier);
        const file = ['', '.ts', '.tsx'].map(ext => target + ext).find(existsSync);
        assert.ok(file, 'missing source import ' + target);
        return 'from ' + JSON.stringify(sourceModule(file));
    });
    return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}

const { default: Detail } = await import(sourceModule('src/features/recipes/components/RecipeDetail.tsx'));
const { default: Guided } = await import(sourceModule('src/features/recipes/components/GuidedCooking.tsx'));

function savedCard(id: string) {
    const path = new URL('../fixtures/recipe-cards/' + id + '.card.json', import.meta.url);
    const card = JSON.parse(readFileSync(path, 'utf8')) as ImportCard & Required<Pick<ImportCard, 'instructions'>>;
    const { title, description, mealType, tags, servings, ingredients, instructions } = card;
    const { calories, protein, carbs, fat } = card.nutritionPerServing;
    return {
        card, title, description, mealType, tags, servings, ingredients, instructions,
        cookTime: card.times.cookMinutes, calories, protein, carbs, fat,
        source: 'imported', folders: [], imageUrl: '',
    } satisfies Recipe;
}

const legacy: Recipe = {
    title: 'Old test bowl', mealType: 'dinner', folders: [], tags: [], imageUrl: '', servings: 2,
    cookTime: 0, calories: 200, protein: 10, carbs: 20, fat: 5,
    ingredients: [{ item: 'test oats', quantity: '1/2', unit: 'cup' }],
    instructions: [{ step: 'Toast the test oats for 3 minutes.' }],
};

function renderDetail(recipe: Recipe, plannedMeals?: number) {
    const html = renderToStaticMarkup(createElement(Detail, { recipe, plannedMeals, onClose() {}, onStartCooking() {} }));
    assert.match(html, /aria-label="Close recipe details"/, 'Recipe detail did not render');
    return html;
}

function renderGuided(recipe: Recipe, servings: number) {
    const html = renderToStaticMarkup(createElement(Guided, { recipe, servings, onExit() {} }));
    assert.match(html, /Cooking Progress/, 'Guided cooking did not render a step');
    return html;
}

const htmlEntities: Record<string, string> = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>' };
function text(html: string) {
    const content = Array.from(html.matchAll(/<[^<>]*>|([^<]+)/g), ([, value]) => value ?? '').join('');
    return content.replace(/&(#\d+|amp|apos|quot|lt|gt);/g, (_, entity: string) => (
        entity.startsWith('#') ? String.fromCodePoint(Number(entity.slice(1))) : htmlEntities[entity]
    ));
}

// The lines of a step have a circle to tick as well, so the ingredient rows end where the steps begin.
function ingredientRows(html: string, guided = false) {
    const rows = guided ? /<li\b[^>]*>(.*?)<\/li>/gs : /<label\b[^>]*>(.*?)<\/label>/gs;
    return Array.from(html.split('>Preparation</h3>')[0].matchAll(rows), ([, row]) => row);
}

function ingredientLines(html: string, guided = false) {
    return ingredientRows(html, guided).map(text);
}

type ExpectedLine = readonly [item: string, amount: string, note: string, alternate?: number, altUnit?: string];
const starbeansAtFive: ExpectedLine[] = [
    ['fresh green starbeans', 'about 2 7/8 lb. (1,296 g without shells)', 'shelled and rinsed before cooking', 1296, 'g without shells'],
    ['pearl barley', 'about 3/8 cup (68 g)', 'rinsed well in cold water', 68, 'g'],
    ['cold-pressed walnut oil', '64 g (card: about 1/3 cup plus 1 Tbsp. for 7)', 'whisked in slowly', 64, 'g'],
    ['chopped meadow parsley', 'about 3/4 cup (32 g)', 'lightly packed', 32, 'g'],
    ['smoked sea salt', '', 'to taste at the table'],
];

function assertLines(html: string, expected: readonly ExpectedLine[], guided = false) {
    const rows = ingredientLines(html, guided);
    assert.equal(rows.length, expected.length, 'Ingredient list has the wrong number of lines');
    for (const [item, amount, note, alternate, altUnit] of expected) {
        const matches = rows.filter(line => line.includes(item));
        assert.deepEqual(matches, [[amount, item].filter(Boolean).join(' ') + (note ? ' – ' + note : '')], item + ' amount');
        if (alternate !== undefined) {
            const alternateMatch = matches[0].split(' ' + item)[0].match(/(?:^|\()([\d,]+(?:\.\d+)?) (g|ml)\b/);
            assert.ok(alternateMatch && altUnit, item + ' alternate amount and unit');
            assert.equal(Number(alternateMatch[1].replaceAll(',', '')), alternate, item + ' numeric alternate amount');
            assert.equal(alternateMatch[2], altUnit.split(' ')[0], item + ' alternate unit');
        }
    }
}

function steps(html: string) {
    return Array.from(html.matchAll(/<h([14])\b[^>]*>Step (\d+)<\/h\1>((?:(?!<h[14]\b).)*?)<div data-testid="step-lines"[^>]*>(.*?)<\/div>/gs),
        ([, , number, beforeLines, body]) => ({
            number: Number(number),
            body: text(body.replace(/<span\b[^>]*group-hover\/tooltip:opacity-100[^>]*>[^<]*<\/span>/g, '')),
            marker: beforeLines.match(/<p\b[^>]*>(This step is written for \d+ portions)<\/p>/)?.[1],
        }));
}

function headingMarker(html: string, group: string) {
    const headings = Array.from(html.matchAll(/<h4\b[^>]*>(.*?)<\/h4>(?:<p\b[^>]*>(This heading is written for \d+ portions)<\/p>)?/gs));
    const matches = headings.filter(([, heading]) => text(heading) === group);
    assert.equal(matches.length, 1, 'Missing or duplicate group heading ' + group);
    return matches[0][2];
}

const stepMarker = (size: number) => 'This step is written for ' + size + ' portions';

test('W3 U1 scales each MOCK-A ingredient with its own amount and grams', () => {
    const recipe = savedCard('MOCK-A');
    assertLines(renderDetail(recipe, 5), starbeansAtFive);

    const ingredients = [
        { item: 'citrus splash', quantity: 'up to 2', unit: 'Tbsp.', altQuantity: '10', altUnit: 'ml' },
        { item: 'crisp crumbs', quantity: '2 to 3', unit: 'tsp.' },
        { item: 'citrus zest', quantity: 'scant 2 1/8', unit: 'tsp.', altQuantity: '7', altUnit: 'g' },
        { item: 'toasted flakes', quantity: 'heaping 7', unit: 'tsp.', altQuantity: '4.2', altUnit: 'g' },
    ];
    const custom = { ...recipe, ingredients, card: { ...recipe.card, ingredients } };
    assertLines(renderDetail(custom, 5), [
        ['citrus splash', '7.1 ml (card: up to 2 Tbsp. for 7)', ''],
        ['crisp crumbs', '2 to 3 tsp. for 7', ''],
        ['citrus zest', 'about 1 1/2 tsp. (5 g)', ''],
        ['toasted flakes', 'heaping 5 tsp. (3 g)', ''],
    ]);
});

test('W3 U2 preserves every fixture step and marks only the off-size amounts and headings', () => {
    const reference = [
        { id: 'MOCK-A', fixed: false, amounts: [1, 4] },
        { id: 'MOCK-B', fixed: true, amounts: [4] },
        { id: 'MOCK-C', fixed: false, amounts: [2] },
        { id: 'MOCK-E', fixed: true, amounts: [1] },
        { id: 'MOCK-F', fixed: true, amounts: [1] },
    ];
    const problems: string[] = [];
    for (const { id, fixed, amounts } of reference) {
        const recipe = savedCard(id);
        const cardSize = recipe.card.servings;
        const groups = [...new Set(recipe.card.ingredients.flatMap(({ group }) => group ? [group] : []))];
        const cases = Array.from({ length: 7 }, (_, index) => ({ planned: index + 1, saved: cardSize }));
        if (fixed) cases.push({ planned: 3, saved: cardSize - 1 });
        for (const { planned, saved } of cases) {
            const html = renderDetail({ ...recipe, servings: saved }, planned);
            const label = id + ' planned ' + planned + ', saved ' + saved;
            const offSize = saved !== cardSize || (!fixed && planned !== cardSize);
            const actual = steps(html);
            const expectedText = recipe.card.instructions.map(({ step }, index) => ({ number: index + 1, body: step }));
            assert.deepEqual(actual.map(({ number, body }) => ({ number, body })), expectedText, label + ' exact step text');
            const expectedMarked = offSize ? amounts : [];
            const marked = actual.filter(({ marker }) => marker === stepMarker(cardSize)).map(next => next.number);
            if (String(marked) !== String(expectedMarked)) problems.push(label + ' step markers ' + marked + ' expected ' + expectedMarked);
            assert.equal((html.match(/This step is written for \d+ portions/g) ?? []).length, marked.length, label + ' misplaced step markers');
            const markedGroups = groups.filter(group => headingMarker(html, group) === 'This heading is written for ' + cardSize + ' portions');
            const expectedGroups = offSize ? groups.filter(group => /\d/.test(group)) : [];
            if (String(markedGroups) !== String(expectedGroups)) problems.push(label + ' group markers ' + markedGroups + ' expected ' + expectedGroups);
            assert.equal((html.match(/This heading is written for \d+ portions/g) ?? []).length, markedGroups.length, label + ' misplaced group markers');
        }
    }
    assert.deepEqual(problems, [], 'Off-size step and group markers differ from the fixture reference');
});

test('W3 U3 keeps card-size and legacy wording', () => {
    const recipe = savedCard('MOCK-A');
    const cardSize = renderDetail(recipe, 7);
    assert.equal(cardSize, renderDetail(recipe));
    assert.doesNotMatch(cardSize, /written for \d+ portions|card:|Amounts scale from/i);

    const legacyAtFive = renderDetail(legacy, 5);
    assert.equal(legacyAtFive, renderDetail(legacy, 7));
    assert.equal(legacyAtFive, renderDetail(legacy));
    assert.deepEqual(ingredientLines(legacyAtFive), ['1/2 cup test oats']);
    assert.match(legacyAtFive, />2 Servings<\/span>/);
    assert.match(legacyAtFive, /group\/tooltip[^>]*>test oats<span\b[^>]*>1\/2 cup test oats<\/span>/);
});

function servingButton(html: string, direction: 'Increase' | 'Decrease') {
    return Array.from(html.matchAll(/<button\b[^>]*>/g), ([tag]) => tag)
        .filter(tag => tag.includes('aria-label="' + direction + ' servings"'));
}

test('W3 U4 bounds scalable cards and keeps fixed, base and inferred-fixed card sizes', () => {
    const recipe = savedCard('MOCK-A');
    for (const [size, disabled, enabled] of [[7, 'Increase', 'Decrease'], [1, 'Decrease', 'Increase']] as const) {
        const html = renderDetail(recipe, size);
        assert.match(html, new RegExp(size === 1 ? '>1 serving</span>' : '>' + size + ' servings</span>'));
        const boundary = servingButton(html, disabled);
        assert.equal(boundary.length, 1, 'Scalable card must show one ' + disabled + ' servings button');
        assert.match(boundary[0], /\bdisabled(?:=""|(?=[ >]))/);
        const other = servingButton(html, enabled);
        assert.equal(other.length, 1);
        assert.doesNotMatch(other[0], /\bdisabled(?:=""|(?=[ >]))/);
    }

    for (const id of ['MOCK-E', 'MOCK-F', 'MOCK-B']) {
        const fixed = savedCard(id);
        for (const servings of [fixed.servings, 2]) {
            const html = renderDetail({ ...fixed, servings }, 3);
            assert.deepEqual(servingButton(html, 'Increase'), [], id);
            assert.deepEqual(servingButton(html, 'Decrease'), [], id);
            assert.match(html, new RegExp('>' + servings + ' servings</span>'), id);
            assert.deepEqual(ingredientLines(html), ingredientLines(renderDetail(fixed)), id + ' ingredient amounts');
        }
    }
    const overflow = renderDetail(recipe, 9);
    assert.match(overflow, />7 servings<\/span>/);
    assert.match(overflow, /9 meals of this recipe are planned this week\. The page shows 7 portions at most\./);
    assert.match(renderDetail({ ...recipe, servings: 0 }), />7 servings<\/span>/);
    assertLines(renderDetail({ ...recipe, servings: 0 }, 5), starbeansAtFive);
    assert.equal(servingButton(renderDetail(legacy), 'Increase').length, 1);
    assert.equal(servingButton(renderDetail(legacy), 'Decrease').length, 1);
});

test('W3 U5 scales batch lines while preserving portion and none lines', () => {
    assertLines(renderDetail(savedCard('MOCK-C'), 3), [
        ['frozen cloudberries', '2 1/4 cups (315 g)', 'straight from the freezer', 315, 'g'],
        ['unsweetened oat drink', '2 1/4 cups (540 ml)', 'well chilled', 540, 'ml'],
        ['plain soy yogurt spoonful', '2 Tbsp. (30 g)', 'swirled into each glass', 30, 'g'],
        ['ground green cardamom', '1/4 tsp. (1 g)', 'keep constant regardless of batch size', 1, 'g'],
    ]);
});

test('W3 U6 uses the saved servings as the ingredient base and flags original card wording', () => {
    const recipe = savedCard('MOCK-A');
    const edited = { ...recipe, servings: 5 };
    const html = renderDetail(edited, 5);
    assert.deepEqual(ingredientLines(html), ingredientLines(renderDetail(recipe)), 'Amounts at the saved yield must stay verbatim');
    assert.match(text(html), /Amounts scale from the 5 servings saved in the app\./);
    assert.match(text(html), /Changed in the app\. The card says 7 servings\./);
    assert.equal((text(html).match(/The headnote, serving note, times and notes are written for 7 portions\./g) ?? []).length, 1);
    assert.deepEqual(steps(html).map(({ marker }) => marker), [stepMarker(7), undefined, undefined, stepMarker(7)]);
    const changedSize = renderDetail(edited, 7);
    assert.match(text(changedSize), /Changed in the app\. The card says 7 servings\./);
    assert.equal(steps(changedSize)[0].marker, stepMarker(7));
});

test('W3 U7 guided cooking uses page amounts and marks card steps without tips', () => {
    const recipe = savedCard('MOCK-A');
    const guided = renderGuided(recipe, 5);
    assertLines(guided, starbeansAtFive, true);
    assert.doesNotMatch(guided, /\bgroup\/tooltip\b|\brole="tooltip"/);
    assert.deepEqual(steps(guided), [{ number: 1, body: recipe.card.instructions[0].step, marker: stepMarker(7) }]);
    const original = renderGuided(recipe, 7);
    assert.deepEqual(ingredientLines(original, true), ingredientLines(renderDetail(recipe)));
    assert.deepEqual(steps(original), [{ number: 1, body: recipe.card.instructions[0].step, marker: undefined }]);
});

test('W3 U8 leaves step numbers intact and labels amount wording in both views', () => {
    const cases = [
        ['Stir in the pearl barley (scant 1/2 cup, 95 g).', true],
        ['Pour into 4 cups of water.', true],
        ['Save this for days 1 to 3.', true],
        ['Use 2 rimmed pans.', true],
        ['Use one third of the batch.', true],
        ['Reserve half.', true],
        ['Set two bowls out for seven diners.', true],
        ['Set aside (1 portion).', true],
        ['Divide the dough (about 2 oz., 55 g each).', true],
        ['Simmer for 20 to 25 minutes.', false],
        ['Bake at 350°F (177°C).', false],
        ['Heat the oven to 175 C.', false],
        ['Set the 45-minute timer from step 3.', false],
        ['Use a 23 x 33 cm dish.', false],
        ['Repeat steps 2 and 3 with a 2-inch tray.', false],
        ['Cover two bowls and bake for 25 minutes.', true],
    ] as const;
    const recipe = savedCard('MOCK-A');
    const markers: { view: string; step: string; expected: boolean; marker: string | undefined }[] = [];
    for (const [step, expected] of cases) {
        const instructions = [{ step }];
        const copy = { ...recipe, instructions, card: { ...recipe.card, instructions } };
        for (const [view, html] of [['detail', renderDetail(copy, 5)], ['guided cooking', renderGuided(copy, 5)]]) {
            const actual = steps(html);
            const label = view + ' must preserve the exact step text: ' + step;
            assert.equal(actual.length, 1, label);
            assert.equal(actual[0].body, step, label);
            const { marker } = actual[0];
            if (marker !== (expected ? stepMarker(7) : undefined)) markers.push({ view, step, expected, marker });
        }
    }
    assert.deepEqual(markers, [], 'Step markers must distinguish amounts from complete time, temperature, step and dimension expressions');
});

function withIngredients(ingredients: Ingredient[]) {
    const recipe = savedCard('MOCK-A');
    return { ...recipe, ingredients, card: { ...recipe.card, ingredients } };
}

const nameMarker = 'This name is written for 7 portions';
const noteMarker = 'This note is written for 7 portions';
const summaryNotice = 'The headnote, serving note, times and notes are written for 7 portions.';

test('W3 R1 U1 marks saved names and notes at other sizes in both views', () => {
    const cases = [
        { item: 'honey crisps', note: 'Reserve 2 tsp. for serving', scale: 'batch', name: false, notes: true },
        { item: 'chilled melon (about 3 slices)', note: 'Arrange in a layer', scale: 'portion', name: true, notes: false },
        { item: 'golden stems (9 to 11 spears)', note: 'Serve with one spoonful of sauce', scale: 'none', name: true, notes: true },
        { item: '2% oat drink', note: 'The glaze is 35 % syrup', scale: 'batch', name: false, notes: false },
    ] as const;
    const recipe = withIngredients(cases.map(({ item, note, scale }) => ({
        item, note, scale, quantity: '1', unit: 'cup',
    })));
    for (const size of [5, 7]) {
        for (const [view, rows] of [
            ['detail', ingredientRows(renderDetail(recipe, size))],
            ['guided', ingredientRows(renderGuided(recipe, size), true)],
        ] as const) {
            assert.equal(rows.length, cases.length);
            for (const { item, note, name, notes } of cases) {
                const matches = rows.filter(row => text(row).includes(item));
                assert.equal(matches.length, 1, view + ' line for ' + item);
                const row = matches[0];
                const expected = [size === 5 && name && nameMarker, size === 5 && notes && noteMarker].filter(Boolean);
                const marked = Array.from(row.matchAll(/<(span|p)\b[^>]*>(This (?:name|note) is written for \d+ portions)<\/\1>/gs), ([, , marker]) => marker);
                assert.deepEqual(marked, expected, view + ' name and note markers for ' + item);
                const wording = text(row);
                assert.ok(wording.includes(item) && wording.includes(note), view + ' must preserve the name and note');
                if (expected.includes(nameMarker)) {
                    assert.ok(wording.indexOf(item) < wording.indexOf(nameMarker) && wording.indexOf(nameMarker) < wording.indexOf(note));
                }
                if (expected.includes(noteMarker)) assert.ok(wording.indexOf(note) < wording.indexOf(noteMarker));
            }
        }
    }
});

test('W3 R1 U2 uses alternate amounts for quantities with compound units', () => {
    const recipe = withIngredients([
        { item: 'pressed plum syrup', quantity: '1', unit: 'cup plus 2 tsp.', altQuantity: '246', altUnit: 'ml' },
        { item: 'apple syrup', quantity: '1', unit: 'cup plus 2 tsp.' },
        { item: 'crushed oat flake', quantity: '2', unit: 'tsp. + pinch' },
        { item: 'golden yam', quantity: '3', unit: 'cups minus a pinch' },
        { item: 'sliced quince', quantity: '2', unit: 'cups less a dash' },
        { item: 'toasted sprout', quantity: '2', unit: 'cups and a pinch' },
        { item: 'pear cubes', quantity: '1', unit: 'cup or a handful' },
        { item: 'blueberry paste', quantity: '1', unit: 'cup to taste' },
        { item: 'frosted berry', quantity: '1', unit: 'cup pinch 2' },
    ]);
    const expected: ExpectedLine[] = [
        ['pressed plum syrup', '176 ml (card: 1 cup plus 2 tsp. for 7)', '', 176, 'ml'],
        ['apple syrup', '1 cup plus 2 tsp. for 7', ''],
        ['crushed oat flake', '2 tsp. + pinch for 7', ''],
        ['golden yam', '3 cups minus a pinch for 7', ''],
        ['sliced quince', '2 cups less a dash for 7', ''],
        ['toasted sprout', '2 cups and a pinch for 7', ''],
        ['pear cubes', '1 cup or a handful for 7', ''],
        ['blueberry paste', '1 cup to taste for 7', ''],
        ['frosted berry', '1 cup pinch 2 for 7', ''],
    ];
    assertLines(renderDetail(recipe, 5), expected);
    assertLines(renderGuided(recipe, 5), expected, true);
});

test('W3 R1 U3 scales numeric alternates on blank quantities and labels alternate ranges', () => {
    const recipe = withIngredients([
        { item: 'acorn oil', quantity: '', unit: '', altQuantity: '40', altUnit: 'g' },
        { item: 'green fig oil', quantity: '', unit: '', altQuantity: '10 to 12', altUnit: 'g' },
        { item: 'sour plum oil', quantity: '', unit: '', altQuantity: '40', altUnit: 'g', scale: 'portion' },
        { item: 'tart quince oil', quantity: '', unit: '', altQuantity: '40', altUnit: 'g', scale: 'none' },
        { item: 'cracked salt', quantity: '', unit: '' },
    ]);
    const expected: ExpectedLine[] = [
        ['acorn oil', '(29 g)', '', 29, 'g'],
        ['green fig oil', '(10 to 12 g for 7)', ''],
        ['sour plum oil', '(40 g)', '', 40, 'g'],
        ['tart quince oil', '(40 g)', '', 40, 'g'],
        ['cracked salt', '', ''],
    ];
    assertLines(renderDetail(recipe, 5), expected);
    assertLines(renderGuided(recipe, 5), expected, true);
    assertLines(renderDetail(recipe, 7), [
        ['acorn oil', '(40 g)', ''],
        ['green fig oil', '(10 to 12 g)', ''],
        ['sour plum oil', '(40 g)', ''],
        ['tart quince oil', '(40 g)', ''],
        ['cracked salt', '', ''],
    ]);
});

test('W3 R1 U4 uses the saved yield and wording for edited servings or ingredients', () => {
    const recipe = savedCard('MOCK-A');
    const item = 'cold-pressed walnut oil';
    const editedIngredients = recipe.ingredients.map(ingredient => ingredient.item === item
        ? { ...ingredient, quantity: 'up to 2', unit: 'Tbsp.' } : ingredient);
    const cases = [
        [{ ...recipe, servings: 5 }, '54 g (saved: about 1/3 cup plus 1 Tbsp. for 5) ' + item],
        [{ ...recipe, servings: 5, ingredients: editedIngredients }, 'up to 2 Tbsp. for 5 ' + item],
        [{ ...recipe, ingredients: editedIngredients }, 'up to 2 Tbsp. for 7 ' + item],
    ] as const;
    for (const [edited, wording] of cases) {
        const expected = [wording + ' – whisked in slowly'];
        assert.deepEqual(ingredientLines(renderDetail(edited, 3)).filter(line => line.includes(item)), expected);
        assert.deepEqual(ingredientLines(renderGuided(edited, 3), true).filter(line => line.includes(item)), expected);
    }
});

test('W3 R1 U5 keeps positive scaled amounts visible below the rounding threshold', () => {
    const recipe = withIngredients([
        { item: 'pinpoint flake', quantity: '1/10000000000', unit: 'tsp.' },
        { item: 'crushed petals', quantity: '1', unit: 'cup', altQuantity: '0.056', altUnit: 'g' },
    ]);
    const expected: ExpectedLine[] = [
        ['pinpoint flake', '1/10000000000 tsp. for 7', ''],
        ['crushed petals', 'about 3/4 cup (less than 0.1 g)', ''],
    ];
    assertLines(renderDetail(recipe, 5), expected);
    assertLines(renderGuided(recipe, 5), expected, true);
});

test('W3 R1 U6 rounds a half gram after removing floating-point noise', () => {
    const recipe = {
        ...withIngredients([{ item: 'dried violet buds', quantity: 'up to 1', unit: 'cup', altQuantity: '22.5', altUnit: 'g' }]),
        servings: 5,
    };
    const expected = '32 g (saved: up to 1 cup for 5) dried violet buds';
    const amount = /^(\d+) g/;
    for (const lines of [ingredientLines(renderDetail(recipe, 7)), ingredientLines(renderGuided(recipe, 7), true)]) {
        const buds = lines.filter(line => line.includes('dried violet buds'));
        assert.equal(buds.length, 1);
        assert.equal(Number(buds[0].match(amount)?.[1]), 32, '22.5 grams times seven-fifths must round to 32 grams');
        assert.deepEqual(buds, [expected]);
    }
});

test('W3 R1 U7 marks repeat counts, Unicode numbers and additional number words', () => {
    const recipe = savedCard('MOCK-A');
    const cases = [
        ['Stir the mixture from the previous step 3 times.', true],
        ['Add ½ cup milk.', true],
        ['Use ٢ bowls.', true],
        ['Reserve a twelfth.', true],
        ['Cut into sixteenths.', true],
        ['Set out a couple of trays.', true],
        ['Use pairs of ramekins.', true],
        ['Use a pair of tongs.', true],
        ['Return to step 3 for 5 minutes.', false],
        ['Warm the 2% milk to 175 C.', false],
        ['Glaze with the syrup at 35 %.', false],
    ] as const;
    const missing: string[] = [];
    for (const [step, marked] of cases) {
        const instructions = [{ step }];
        const copy = { ...recipe, instructions, card: { ...recipe.card, instructions } };
        for (const rendered of [renderDetail(copy, 5), renderGuided(copy, 5)]) {
            const [actual] = steps(rendered);
            assert.equal(actual?.body, step);
            if (actual.marker !== (marked ? stepMarker(7) : undefined)) missing.push(step);
        }
    }
    assert.deepEqual(missing, [], 'Repeat counts, Unicode numbers and number words must get the right step marker');
});

test('W3 R1 U8 marks numbered headings with the heading-specific wording', () => {
    const recipe = withIngredients([
        { item: 'chopped berries', group: 'Sauce for four', quantity: '2', unit: 'cups' },
        { item: 'toasted petals', group: 'Crunch for 7', quantity: '2', unit: 'cups' },
        { item: 'oat drink', group: 'Foam with 2% oat drink', quantity: '2', unit: 'cups' },
    ]);
    const html = renderDetail(recipe, 5);
    const marker = 'This heading is written for 7 portions';
    assert.equal(headingMarker(html, 'Sauce for four'), marker);
    assert.equal(headingMarker(html, 'Crunch for 7'), marker);
    assert.equal(headingMarker(html, 'Foam with 2% oat drink'), undefined);
    assert.equal((html.match(/This heading is written for 7 portions/g) ?? []).length, 2);
    assert.equal(headingMarker(renderDetail(recipe, 7), 'Sauce for four'), undefined);
});

test('W3 R1 U9 shows one summary notice for each source of numbered card wording', () => {
    const recipe = savedCard('MOCK-A');
    const plain: RecipeCard = {
        ...recipe.card, description: undefined, headnote: undefined, servingNote: undefined, times: undefined,
        doAhead: undefined, notes: undefined, nutritionPerServing: undefined,
    };
    const cases: [source: string, patch: Partial<RecipeCard>][] = [
        ['headnote', { headnote: 'For six diners.' }],
        ['description', { description: 'Part ② of a menu.' }],
        ['serving note', { servingNote: 'One bowl per guest.' }],
        ['do ahead', { doAhead: ['Make it 2 days ahead.'] }],
        ['tips', { notes: { tips: ['Use a pair of tins.'] } }],
        ['why it works', { notes: { whyItWorks: ['Half goes into the bowl.'] } }],
        ['storage', { notes: { storage: ['Refrigerate for 3 days.'] } }],
        ['safety', { notes: { safety: ['Chill leftovers within 2 hours.'] } }],
        ['nutrition note', { notes: { nutrition: 'Includes ½ cup per bowl.' } }],
        ['nutrition sureness', { nutritionPerServing: { sureness: 'Measured on two bowls.' } }],
        ['numeric times', { times: { cookMinutes: 0 } }],
        ['times summary', { times: { summary: 'Quick rest' } }],
        ['times note', { times: { note: 'Allow to cool' } }],
    ];
    const noticeCount = (html: string) => text(html).split(summaryNotice).length - 1;
    const expected = cases.map(([source]) => ({ source, resized: 1, atCardSize: 0 }));
    const actual = cases.map(([source, patch]) => {
        const copy = { ...recipe, description: patch.description, card: { ...plain, ...patch } };
        return { source, resized: noticeCount(renderDetail(copy, 5)), atCardSize: noticeCount(renderDetail(copy, 7)) };
    });
    assert.deepEqual(actual, expected, 'Numbered card wording and any saved times need a single portion notice');
    assert.equal(noticeCount(renderDetail({ ...recipe, description: undefined, card: plain }, 5)), 0);
});

test('W3 U10 note edits keep paired grams and duplicate marks in both recipe views', () => {
    const oil = { item: 'walnut oil', quantity: '', unit: '', altQuantity: '40', altUnit: 'g' };
    const recipe = withIngredients([{ ...oil, note: 'Original note' }]);
    const edited = { ...recipe, ingredients: [{ ...oil, note: 'Edited note' }] };
    const duplicates = withIngredients([
        { ...oil, note: 'Original batch note', scale: 'batch' },
        { ...oil, note: 'Original portion note', scale: 'portion' },
    ]);
    const editedDuplicates = {
        ...duplicates,
        ingredients: [{ ...oil, note: 'Edited batch note' }, { ...oil, note: 'Edited portion note' }],
    };

    for (const [render, guided] of [[renderDetail, false], [renderGuided, true]] as const) {
        assert.deepEqual(ingredientLines(render(edited, 5), guided), ['(29 g) walnut oil – Edited note']);
        assert.deepEqual(ingredientLines(render(edited, 7), guided), ['(40 g) walnut oil – Edited note']);
        for (const change of [{ quantity: '2' }, { unit: 'cup' }]) {
            const changed = { ...edited, ingredients: [{ ...edited.ingredients[0], ...change }] };
            assert.doesNotMatch(ingredientLines(render(changed, 7), guided)[0], /\(40 g\)/);
        }
        assert.deepEqual(ingredientLines(render(editedDuplicates, 5), guided), [
            '(29 g) walnut oil – Edited batch note',
            '(40 g) walnut oil – Edited portion note',
        ]);
    }
});

test('W3 U11 a missing ingredient name renders at both sizes in both views', () => {
    const missingName = { quantity: '7', unit: 'cups' } as Ingredient;
    const recipe = withIngredients([
        missingName,
        { item: 'oat drink', quantity: '7', unit: 'cups', note: 'Stir gently' },
    ]);

    for (const [render, guided] of [[renderDetail, false], [renderGuided, true]] as const) {
        for (const size of [5, 7]) {
            let rows: string[] = [];
            assert.doesNotThrow(() => { rows = ingredientLines(render(recipe, size), guided); });
            assert.deepEqual(rows, [`${size} cups`, `${size} cups oat drink – Stir gently`]);
        }
    }
});

test('W3 U2 plain water still scales on the recipe page and in guided cooking', () => {
    const items = ['water', 'Cold water', 'water, for rinsing', 'fresh hot water, for loosening',
        'coconut water', 'sparkling water', 'spring water', 'water chestnuts'];
    const recipe = withIngredients([
        ...items.map(item => ({ item, quantity: '7', unit: 'cups' })),
        { item: 'kosher salt, for the simmering water', quantity: '', unit: '', altQuantity: '18', altUnit: 'g' },
    ]);
    const expected = [...items.map(item => `5 cups ${item}`), '(13 g) kosher salt, for the simmering water'];
    assert.deepEqual(ingredientLines(renderDetail(recipe, 5)), expected);
    assert.deepEqual(ingredientLines(renderGuided(recipe, 5), true), expected);
});

const stepBodies = (html: string) => Array.from(html.matchAll(/<div data-testid="step-lines"[^>]*>(.*?)<\/div>/gs), ([, body]) => body);

function lineTexts(html: string) {
    return stepBodies(html).map(body => (
        Array.from(body.matchAll(/<label\b[^>]*><input type="checkbox"[^>]*>(.*?)<\/label>/gs), ([, line]) => text(line))
    ));
}

const highlighted = (html: string) => Array.from(
    html.matchAll(/<span class="font-bold (text-(?:violet|amber|orange)-700)[^"]*">((?:<span\b[^>]*>(?:<svg\b.*?<\/svg>)?[^<]*<\/span>|[^<])*)<\/span>/gs),
    ([, color, content]) => [color, text(content)],
);

test('each sentence of a step is its own line to tick, on the page and in guided cooking', () => {
    const recipe = savedCard('MOCK-A');
    const step = 'Heat the pan to 400\u00b0F (204\u00b0C). Add the oats (about 2 Tbsp. plus 1 tsp., 30 g) and stir. Toast 3 to 4 minutes.';
    const instructions = [{ step }, { step: 'Serve.' }];
    const long = { ...recipe, instructions, card: { ...recipe.card, instructions } };
    const expected = ['Heat the pan to 400\u00b0F (204\u00b0C).', 'Add the oats (about 2 Tbsp. plus 1 tsp., 30 g) and stir.', 'Toast 3 to 4 minutes.'];

    const page = renderDetail(long);
    assert.deepEqual(lineTexts(page), [expected, ['Serve.']]);
    assert.deepEqual(page.match(/\d+ short parts/g), ['3 short parts'], 'a step with one line needs no count');
    const cooking = renderGuided(long, long.card.servings);
    assert.deepEqual(lineTexts(cooking), [expected]);
    for (const html of [page, cooking]) {
        assert.deepEqual(highlighted(stepBodies(html)[0]), [
            ['text-orange-700', '400\u00b0F (204\u00b0C)'], ['text-violet-700', 'about 2 Tbsp. plus 1 tsp.'], ['text-amber-700', '3 to 4 minutes'],
        ]);
    }
});

test('amounts inside a step lose their highlight when the portions change', () => {
    const recipe = savedCard('MOCK-A');
    const instructions = [{ step: 'Add the oats (2 cups, 180 g). Cook 5 minutes.' }];
    const card = { ...recipe, instructions, card: { ...recipe.card, instructions } };
    const typedByHand = { ...card, card: undefined, servings: 4 } as unknown as Recipe;
    const amounts = (html: string) => highlighted(stepBodies(html).join('')).filter(([color]) => color === 'text-violet-700').length;

    assert.equal(amounts(renderGuided(card, card.card.servings)), 1);
    assert.equal(amounts(renderGuided(card, 3)), 0);
    assert.equal(amounts(renderDetail(card, 3)), 0);
    assert.equal(amounts(renderDetail(card)), 1);
    assert.equal(amounts(renderGuided(typedByHand, 4)), 1);
    assert.equal(amounts(renderGuided(typedByHand, 2)), 0);

    const noCardSize = { ...card, servings: 4, card: { ...card.card, servings: undefined, batchKind: 'scales' } } as unknown as Recipe;
    assert.equal(amounts(renderDetail(noCardSize, 4)), 1);
    assert.equal(amounts(renderDetail(noCardSize, 2)), 0);
    assert.equal(amounts(renderGuided(noCardSize, 4)), 1);
    assert.equal(amounts(renderGuided(noCardSize, 2)), 0);
});

test('an old recipe with an empty or missing step text still opens', () => {
    const recipe = savedCard('MOCK-A');
    const old = { ...recipe, card: undefined, servings: 2, instructions: [{}, { step: '' }, { step: 'Serve.' }] } as unknown as Recipe;
    assert.deepEqual(lineTexts(renderDetail(old)), [[], [], ['Serve.']]);
    assert.deepEqual(lineTexts(renderGuided(old, 2)), []);

    const oldCard = { ...recipe, instructions: [{}], card: { ...recipe.card, instructions: [{}] } } as unknown as Recipe;
    assert.deepEqual(lineTexts(renderDetail(oldCard, 3)), [[]], 'a card with other portions');
    assert.deepEqual(lineTexts(renderGuided(oldCard, 3)), []);

    const noName = { ...old, ingredients: [{ quantity: '1', unit: 'cup' }, { item: 'salt', quantity: '1', unit: 'tsp' }], instructions: [{ step: 'Add the salt.' }] } as unknown as Recipe;
    // The hint of a named ingredient is part of the line, so only its start is read.
    assert.match(lineTexts(renderDetail(noName))[0][0], /^Add the salt/, 'an ingredient without a name');
    assert.match(lineTexts(renderGuided(noName, 2))[0][0], /^Add the salt/);
});

test('a no-break space between two sentences leaves no empty row', () => {
    const recipe = savedCard('MOCK-A');
    const instructions = [{ step: 'Heat the pan.\u00a0Add the oats.' }];
    const html = renderDetail({ ...recipe, instructions, card: { ...recipe.card, instructions } });
    assert.deepEqual(lineTexts(html), [['Heat the pan.', 'Add the oats.']]);
    assert.doesNotMatch(stepBodies(html)[0], /\u00a0/);
});

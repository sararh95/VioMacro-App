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
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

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

function ingredientLines(html: string, guided = false) {
    const rows = guided ? /<li\b[^>]*>(.*?)<\/li>/gs : /<label\b[^>]*>(.*?)<\/label>/gs;
    return Array.from(html.matchAll(rows), ([, row]) => text(row));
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
    return Array.from(html.matchAll(/<h([14])\b[^>]*>Step (\d+)<\/h\1><div\b[^>]*>(.*?)<\/div>(?:<p\b[^>]*>(This step is written for \d+ portions)<\/p>)?/gs),
        ([, , number, body, marker]) => ({
            number: Number(number),
            body: text(body.replace(/<span\b[^>]*group-hover\/tooltip:opacity-100[^>]*>[^<]*<\/span>/g, '')),
            marker,
        }));
}

function headingMarker(html: string, group: string) {
    const headings = Array.from(html.matchAll(/<h4\b[^>]*>(.*?)<\/h4>(?:<p\b[^>]*>(Written for \d+ portions)<\/p>)?/gs));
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
            const markedGroups = groups.filter(group => headingMarker(html, group) === 'Written for ' + cardSize + ' portions');
            const expectedGroups = offSize ? groups.filter(group => /\d/.test(group)) : [];
            if (String(markedGroups) !== String(expectedGroups)) problems.push(label + ' group markers ' + markedGroups + ' expected ' + expectedGroups);
            assert.equal((html.match(/Written for \d+ portions/g) ?? []).length, markedGroups.length, label + ' misplaced group markers');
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
        assert.match(html, new RegExp('>' + size + ' servings</span>'));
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
    assert.equal((text(html).match(/The headnote, serving note and notes are written for 7 portions\./g) ?? []).length, 1);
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
